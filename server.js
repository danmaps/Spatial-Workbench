const { assertNodeRuntime, REQUIRED_NODE } = require('./scripts/check-node-runtime');
assertNodeRuntime();
const express = require('express');
const cors = require('cors');
const fetch = globalThis.fetch
  ? globalThis.fetch.bind(globalThis)
  : (...args) => import('node-fetch').then(({ default: nodeFetch }) => nodeFetch(...args));
const path = require('path');
const {
  AI_PROVIDERS,
  DEFAULT_PROVIDER,
  DEFAULT_OLLAMA_MODEL,
  DEFAULT_OLLAMA_URL,
  KNOWN_OLLAMA_MODELS,
  SYSTEM_PROMPT,
} = require('./js/ai-providers');
const { requestStructuredData } = require('./js/ai/requestStructuredData');
const { requestProviderResponse, ProviderRequestError } = require('./js/ai/providerClient');
const { recordUsageTelemetry } = require('./js/ai/usageTelemetry');
const { getHeadlessToolCatalog, runHeadlessTool } = require('./js/headless-runtime');
const { runToolHeadlessly } = require('./js/runtime/headlessRunner');
const { runToolInWorker, getActiveWorkerCount } = require('./js/runtime/workerExecutor');
const { createSpatialSession, normalizeSpatialRequest, SPATIAL_METADATA } = require('./js/spatial');
const { createInMemoryDatasetStore, formatDatasetRef, parseDatasetRef } = require('./js/runtime/datasetStore');
const { getInputLayerIds } = require('./js/runtime/executionSpec');
const {
  DEFAULT_MAX_BYTES: DEFAULT_MAX_EXPRESSION_BYTES,
  DEFAULT_MAX_STEPS: DEFAULT_MAX_EXPRESSION_STEPS,
  runExpression,
  validateExpression,
} = require('./js/runtime/spatialExpression');
const { CONTRACT_VERSION } = require('./js/components/contracts');
const { OPENUI_COMPONENT_CATALOG, OPENUI_ROOT_LAYOUTS, generateOpenUISystemPrompt } = require('./js/components/adapters/openui');
const { PROTOTYPE_OPENUI_EXPRESSIONS, PROTOTYPE_STUDY_SITES_FIXTURE } = require('./js/components/prototype');
const MAX_AI_TOKENS = 4096;
const DEFAULT_AI_TIMEOUT_MS = 30000;
const DEFAULT_AI_MAX_RETRIES = 2;
const DEFAULT_DATASET_TTL_MS = 15 * 60 * 1000;

// ---------------------------------------------------------------------------
// Workload guardrail defaults — all overridable via environment variables
// ---------------------------------------------------------------------------
const DEFAULT_MAX_REQUEST_BYTES = 5 * 1024 * 1024; // 5 MB
const DEFAULT_MAX_LAYERS = 20;
const DEFAULT_MAX_FEATURES = 50000;
const DEFAULT_MAX_VERTICES = 2000000;
const DEFAULT_TOOL_TIMEOUT_MS = 30000; // 30 s
const DEFAULT_MAX_CONCURRENT_RUNS = 10;
const DEFAULT_API_RUN_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const DEFAULT_API_RUN_RATE_LIMIT_MAX = 60;
// Tool-specific parameter bounds
const DEFAULT_MAX_RANDOM_POINTS = 10000;
const DEFAULT_MAX_BUFFER_DISTANCE = 500; // in the requested units

function getEnvInt(name, defaultValue) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return defaultValue;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && Number.isInteger(parsed) && parsed >= 0 ? parsed : defaultValue;
}

function getAiRequestOptions() {
  return {
    timeoutMs: getEnvInt('AI_REQUEST_TIMEOUT_MS', DEFAULT_AI_TIMEOUT_MS),
    maxRetries: getEnvInt('AI_MAX_RETRIES', DEFAULT_AI_MAX_RETRIES),
  };
}

function getProviderApiKey(providerId, requestKey) {
  if (requestKey) return requestKey;
  if (providerId === 'openrouter') return process.env.OPENROUTER_API_KEY || '';
  return process.env.OPENAI_API_KEY || '';
}

function getOpenRouterFallbackModels() {
  return String(process.env.OPENROUTER_FALLBACK_MODELS || '')
    .split(',')
    .map((modelId) => modelId.trim())
    .filter(Boolean);
}

function recordProviderUsage({ normalized, error, provider, model, startedAt }) {
  return recordUsageTelemetry({
    provider: normalized?.provider ?? provider,
    model: normalized?.model ?? model,
    inputTokens: normalized?.inputTokens,
    outputTokens: normalized?.outputTokens,
    reportedCost: normalized?.reportedCost,
    reportedCostUnit: normalized?.reportedCostUnit,
    latencyMs: normalized?.latencyMs ?? error?.latencyMs ?? (startedAt ? Date.now() - startedAt : null),
    success: !error,
    errorCategory: error?.category,
    requestId: normalized?.requestId ?? error?.requestId,
  });
}

let rateLimit;
try {
  rateLimit = require('express-rate-limit');
} catch (_error) {
  rateLimit = () => (_req, _res, next) => next();
}

const app = express();
require('dotenv').config();
const datasetStore = createInMemoryDatasetStore({
  defaultTtlMs: Number(process.env.DATASET_TTL_MS) > 0 ? Number(process.env.DATASET_TTL_MS) : DEFAULT_DATASET_TTL_MS,
});

const maxRequestBytes = getEnvInt('MAX_REQUEST_BYTES', DEFAULT_MAX_REQUEST_BYTES);

// Rate-limit the spatial run endpoint. Mounted before the body parser so that
// throttled callers are rejected before the payload is parsed or executed.
const apiRunLimiter = rateLimit
  ? rateLimit({
    windowMs: getEnvInt('API_RUN_RATE_LIMIT_WINDOW_MS', DEFAULT_API_RUN_RATE_LIMIT_WINDOW_MS),
    max: getEnvInt('API_RUN_RATE_LIMIT_MAX', DEFAULT_API_RUN_RATE_LIMIT_MAX),
    standardHeaders: true,
    legacyHeaders: false,
    message: { ok: false, error: 'Too many spatial requests — try again shortly.', code: 'RATE_LIMIT' },
  })
  : (req, res, next) => next();

app.use('/api/run', (req, res, next) => (
  req.method === 'POST' ? apiRunLimiter(req, res, next) : next()
));
app.use('/api/expressions/run', (req, res, next) => (
  req.method === 'POST' ? apiRunLimiter(req, res, next) : next()
));

app.use(express.json({ limit: maxRequestBytes }));

function countGeojsonFeatures(geojson) {
  if (!geojson || typeof geojson !== 'object') return 0;
  if (geojson.type === 'FeatureCollection') {
    return Array.isArray(geojson.features) ? geojson.features.length : 0;
  }
  if (geojson.type === 'Feature') return 1;
  if (typeof geojson.type === 'string') return 1;
  return 0;
}

function getLayerFeatureCount(state, layerId) {
  const layer = Array.isArray(state?.layers) ? state.layers.find((entry) => entry.id === layerId) : null;
  return countGeojsonFeatures(layer?.geojson);
}

function countGeojsonVertices(geojson) {
  if (!geojson || typeof geojson !== 'object') return 0;
  let total = 0;

  function countCoords(coords) {
    if (!Array.isArray(coords)) return;
    if (typeof coords[0] === 'number') {
      total += 1;
    } else {
      coords.forEach(countCoords);
    }
  }

  function countGeometry(geometry) {
    if (!geometry) return;
    if (geometry.type === 'GeometryCollection') {
      (geometry.geometries || []).forEach(countGeometry);
    } else if (geometry.coordinates) {
      countCoords(geometry.coordinates);
    }
  }

  if (geojson.type === 'FeatureCollection') {
    (geojson.features || []).forEach((f) => countGeometry(f?.geometry));
  } else if (geojson.type === 'Feature') {
    countGeometry(geojson.geometry);
  } else {
    countGeometry(geojson);
  }

  return total;
}

function countLayersVertices(layers) {
  return (layers || []).reduce((sum, layer) => sum + countGeojsonVertices(layer?.geojson), 0);
}

function parseStrictNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function invalidParameterResponse(res, param, received, message, limit) {
  return res.status(422).json({
    ok: false,
    error: message,
    code: 'PARAM_INVALID',
    param,
    ...(limit !== undefined ? { limit } : {}),
    received,
  });
}


function deepClone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function getDatasetOwnerId(req) {
  const ownerId = req.get('x-workbench-owner');
  return typeof ownerId === 'string' && ownerId.trim() ? ownerId.trim() : 'anonymous';
}

function getDatasetTtlMs(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '') return undefined;
  const ttlMs = Number(rawValue);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return null;
  return ttlMs;
}

function resolveDatasetStateReferences(rawState, ownerId) {
  const state = deepClone(rawState || {});
  const resolvedInputs = [];
  if (!Array.isArray(state.layers)) {
    return { state, resolvedInputs };
  }

  state.layers = state.layers.map((layer, index) => {
    if (!layer || typeof layer !== 'object' || typeof layer.datasetRef !== 'string') return layer;

    const resolved = datasetStore.resolveDatasetReference({
      datasetRef: layer.datasetRef,
      ownerId,
    });
    const layerId = layer.id || `layer-${index + 1}`;
    resolvedInputs.push({ layerId, datasetRef: resolved.datasetRef });
    return {
      ...layer,
      geojson: resolved.geojson,
      id: layerId,
    };
  });

  return { state, resolvedInputs };
}

function buildReferenceResponseState({ requestState, responseState, ownerId, datasetTtlMs }) {
  const requestLayers = Array.isArray(requestState?.layers) ? requestState.layers : [];
  const responseLayers = Array.isArray(responseState?.layers) ? responseState.layers : [];
  const referenceMode = requestLayers.some((layer) => typeof layer?.datasetRef === 'string');
  if (!referenceMode) {
    return {
      state: responseState,
      producedOutputs: [],
    };
  }

  const inputRefsByLayerId = requestLayers.reduce((acc, layer) => {
    if (!layer || typeof layer !== 'object' || typeof layer.id !== 'string' || typeof layer.datasetRef !== 'string') return acc;
    const datasetId = parseDatasetRef(layer.datasetRef);
    if (datasetId) {
      acc[layer.id] = formatDatasetRef(datasetId);
    }
    return acc;
  }, {});

  const addedLayerIds = new Set(Array.isArray(responseState?.added) ? responseState.added.map((layer) => layer.id).filter(Boolean) : []);
  const producedOutputs = [];
  const refsByLayerId = {};
  const nextLayers = responseLayers.map((layer) => {
    if (!layer || typeof layer !== 'object') return layer;

    const existingRef = inputRefsByLayerId[layer.id];
    const shouldReuseExistingRef = existingRef && !addedLayerIds.has(layer.id);
    const datasetRef = shouldReuseExistingRef
      ? existingRef
      : datasetStore.registerDataset({
          ownerId,
          geojson: layer.geojson,
          ttlMs: datasetTtlMs,
          name: layer.name,
        }).datasetRef;

    refsByLayerId[layer.id] = datasetRef;
    if (addedLayerIds.has(layer.id)) {
      producedOutputs.push({ layerId: layer.id, datasetRef });
    }

    return {
      id: layer.id,
      name: layer.name,
      geometryType: layer.geometryType,
      datasetRef,
    };
  });

  const nextAdded = Array.isArray(responseState?.added)
    ? responseState.added.map((layer) => ({
        id: layer.id,
        name: layer.name,
        datasetRef: refsByLayerId[layer.id],
      }))
    : [];

  return {
    state: {
      ...responseState,
      layers: nextLayers,
      added: nextAdded,
    },
    producedOutputs,
  };
}

function buildExecutionReceipt({
  toolSpec,
  params,
  requestState,
  result,
  startedAt,
  finishedAt,
  datasetHandles = { read: [], produced: [], expired: [] },
}) {
  const executionSpec = toolSpec?.execution || {};
  const inputs = Array.isArray(executionSpec.inputs) ? executionSpec.inputs : [];
  const outputs = Array.isArray(executionSpec.outputs) ? executionSpec.outputs : [];
  const inputLayerIds = getInputLayerIds(toolSpec, params);
  const outputLayerIds = outputs.some((output) => output.kind === 'layer' && output.operation === 'add')
    ? (Array.isArray(result?.state?.added) ? result.state.added.map((layer) => layer.id).filter(Boolean) : [])
    : [];
  const readsFeatureCollection = inputs.some((input) => input.kind === 'featureCollection');
  const updatesFeatureCollection = outputs.some((output) => output.kind === 'featureCollection' && output.operation === 'update');
  const producesArtifact = outputs.some((output) => output.kind === 'artifact');

  let inputFeatureCount = inputLayerIds.reduce((sum, layerId) => sum + getLayerFeatureCount(requestState, layerId), 0);
  if (readsFeatureCollection && requestState?.featureCollection) {
    inputFeatureCount = countGeojsonFeatures(requestState.featureCollection);
  }

  let outputFeatureCount = outputLayerIds.reduce((sum, layerId) => sum + getLayerFeatureCount(result?.state, layerId), 0);
  if (updatesFeatureCollection && result?.state?.featureCollection) {
    outputFeatureCount = countGeojsonFeatures(result.state.featureCollection);
  }
  if (producesArtifact && result?.output?.download?.data) {
    try {
      outputFeatureCount = countGeojsonFeatures(JSON.parse(result.output.download.data));
    } catch (_error) {
      outputFeatureCount = 0;
    }
  }

  return {
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    inputLayerIds,
    outputLayerIds,
    featureCounts: { input: inputFeatureCount, output: outputFeatureCount },
    ...(result?.target ? { target: result.target } : {}),
    datasetHandles: {
      read: Array.isArray(datasetHandles.read) ? datasetHandles.read : [],
      produced: Array.isArray(datasetHandles.produced) ? datasetHandles.produced : [],
      expired: Array.isArray(datasetHandles.expired) ? datasetHandles.expired : [],
    },
  };
}

function normalizeOllamaUrl(value) {
  const base = (value || DEFAULT_OLLAMA_URL).trim() || DEFAULT_OLLAMA_URL;
  return base.replace(/\/+$/, '');
}

function getConfiguredOllamaUrl() {
  return normalizeOllamaUrl(process.env.OLLAMA_BASE_URL || AI_PROVIDERS.ollama.defaultUrl || DEFAULT_OLLAMA_URL);
}

async function getOllamaModels(baseUrl = getConfiguredOllamaUrl()) {
  const normalizedUrl = normalizeOllamaUrl(baseUrl);
  const fallbackIds = [];
  const seenFallback = new Set();
  [DEFAULT_OLLAMA_MODEL, ...(AI_PROVIDERS.ollama.fallbackModels || KNOWN_OLLAMA_MODELS)].forEach((modelId) => {
    if (!modelId || seenFallback.has(modelId)) return;
    seenFallback.add(modelId);
    fallbackIds.push(modelId);
  });

  try {
    const response = await fetch(`${normalizedUrl}/api/tags`);
    if (!response.ok) {
      throw new Error(`Ollama tags request failed (${response.status})`);
    }

    const payload = await response.json();
    const runtimeModels = Array.isArray(payload?.models)
      ? payload.models
          .map((model) => model?.name || model?.model)
          .filter(Boolean)
      : [];

    const orderedIds = [];
    const seen = new Set();
    [DEFAULT_OLLAMA_MODEL, ...runtimeModels, ...fallbackIds].forEach((modelId) => {
      if (!modelId || seen.has(modelId)) return;
      seen.add(modelId);
      orderedIds.push(modelId);
    });

    return {
      ok: true,
      source: 'runtime',
      defaultModel: orderedIds.includes(DEFAULT_OLLAMA_MODEL) ? DEFAULT_OLLAMA_MODEL : (orderedIds[0] || DEFAULT_OLLAMA_MODEL),
      models: orderedIds.map((modelId) => ({ id: modelId, label: modelId })),
    };
  } catch (error) {
    return {
      ok: false,
      source: 'fallback',
      defaultModel: DEFAULT_OLLAMA_MODEL,
      models: fallbackIds.map((modelId) => ({ id: modelId, label: modelId })),
      error: error.message,
    };
  }
}

function parseModelJson(content) {
  if (content == null) {
    throw new Error('Model response was empty');
  }

  const text = String(content).trim();
  if (!text) {
    throw new Error('Model response was empty');
  }

  const directAttempt = [text];
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced?.[1]) {
    directAttempt.unshift(fenced[1].trim());
  }

  for (const candidate of directAttempt) {
    try {
      return JSON.parse(candidate);
    } catch (_error) {
      // keep trying other extraction strategies
    }
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    const objectSlice = text.slice(firstBrace, lastBrace + 1);
    try {
      return JSON.parse(objectSlice);
    } catch (_error) {
      // continue to array extraction
    }
  }

  const firstBracket = text.indexOf('[');
  const lastBracket = text.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket !== -1 && lastBracket > firstBracket) {
    const arraySlice = text.slice(firstBracket, lastBracket + 1);
    return JSON.parse(arraySlice);
  }

  throw new Error('Model response did not contain valid JSON');
}

// CORS — restrict to known origins in production
const allowedOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

if (allowedOrigins.length > 0) {
  app.use(
    cors({
      origin: allowedOrigins,
      methods: ['GET', 'POST'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    })
  );
} else {
  // Open CORS for local development
  app.use(cors());
}

app.get('/', (_req, res) => {
  res.sendFile('landing.html', { root: __dirname });
});

app.get(['/workbench-gis', '/workbench-gis/'], (_req, res) => {
  res.sendFile('index.html', { root: __dirname });
});

app.get('/api/runtime-config', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ cartoBasemapKey: process.env.CARTO_BASEMAP_KEY || '' });
});

app.get('/headless-demo', (_req, res) => {
  res.sendFile('headless-demo.html', { root: __dirname });
});

app.get(['/agent-ui-demo', '/agent-ui-demo/'], (_req, res) => {
  res.sendFile('agent-ui-demo.html', { root: __dirname });
});

app.get(['/tool-docs', '/tool-docs/'], (_req, res) => {
  res.sendFile('tool-docs/index.html', { root: __dirname });
});

app.get('/api/agent-ui/catalog', (_req, res) => {
  res.json({
    ok: true,
    contractVersion: CONTRACT_VERSION,
    components: OPENUI_COMPONENT_CATALOG,
    rootLayouts: OPENUI_ROOT_LAYOUTS,
    systemPrompt: generateOpenUISystemPrompt(),
    sampleExpressions: PROTOTYPE_OPENUI_EXPRESSIONS,
    fixture: PROTOTYPE_STUDY_SITES_FIXTURE,
  });
});

// Serve only the front-end directories and HTML shells the UI actually loads.
const STATIC_HTML_SHELLS = new Set([
  '/landing.html',
  '/index.html',
  '/headless-demo.html',
  '/agent-ui-demo.html',
]);
const staticFileOptions = { index: false, dotfiles: 'deny' };

app.use((req, res, next) => {
  const reqPath = (req.path || '').toLowerCase();
  if (reqPath.startsWith('/.') || reqPath.endsWith('.test.js')) {
    return res.status(404).end();
  }
  return next();
});

app.get([...STATIC_HTML_SHELLS], (req, res) => {
  res.sendFile(req.path.slice(1), { root: __dirname });
});

app.use('/public', express.static(path.join(__dirname, 'public'), staticFileOptions));
app.use('/js', express.static(path.join(__dirname, 'js'), staticFileOptions));
app.use('/tool-docs', express.static(path.join(__dirname, 'tool-docs'), staticFileOptions));
app.use('/docs/assets', express.static(path.join(__dirname, 'docs', 'assets'), staticFileOptions));

const toolSpecs = require('./js/tools/specs.json');

app.get('/api/tools', (_req, res) => {
  res.json({ ok: true, tools: toolSpecs });
});

app.get('/api/state', (_req, res) => {
  const catalog = getHeadlessToolCatalog();
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    runtime: { node: process.versions.node, openssl: process.versions.openssl, requiredNode: REQUIRED_NODE },
    sessionModel: 'request-scoped',
    headless: {
      supportedToolCount: catalog.length,
      supportedToolKeys: catalog.map((t) => t.key),
    },
    spatial: {
      ...SPATIAL_METADATA,
      warnings: [],
    },
    uptime: process.uptime(),
    rateLimiting: rateLimit !== null && typeof rateLimit === 'function',
    timestamp: new Date().toISOString(),
    workloadLimits: {
      maxRequestBytes,
      maxLayers: getEnvInt('MAX_LAYERS', DEFAULT_MAX_LAYERS),
      maxFeatures: getEnvInt('MAX_FEATURES', DEFAULT_MAX_FEATURES),
      maxVertices: getEnvInt('MAX_VERTICES', DEFAULT_MAX_VERTICES),
      toolTimeoutMs: getEnvInt('TOOL_TIMEOUT_MS', DEFAULT_TOOL_TIMEOUT_MS),
      maxConcurrentRuns: getEnvInt('MAX_CONCURRENT_RUNS', DEFAULT_MAX_CONCURRENT_RUNS),
      maxRandomPoints: getEnvInt('MAX_RANDOM_POINTS', DEFAULT_MAX_RANDOM_POINTS),
      maxBufferDistance: getEnvInt('MAX_BUFFER_DISTANCE', DEFAULT_MAX_BUFFER_DISTANCE),
    },
    limitConfiguration: {
      // Read per request, so changes take effect without a restart.
      dynamic: [
        'MAX_LAYERS',
        'MAX_FEATURES',
        'MAX_VERTICES',
        'TOOL_TIMEOUT_MS',
        'MAX_CONCURRENT_RUNS',
        'MAX_RANDOM_POINTS',
        'MAX_BUFFER_DISTANCE',
      ],
      // Bound to middleware constructed at startup; a restart is required.
      startupOnly: [
        'MAX_REQUEST_BYTES',
        'API_RUN_RATE_LIMIT_MAX',
        'API_RUN_RATE_LIMIT_WINDOW_MS',
      ],
    },
    execution: {
      isolation: 'worker-thread',
      activeRuns: getActiveWorkerCount(),
    },
    notes: [
      'Execution is request-scoped. No server-side session state is persisted between calls.',
      'Pass state into POST /api/run and receive the updated state back in the response.',
      'Use /api/datasets to register large GeoJSON payloads and reference them by handle across calls.',
      'POST /api/run executes in a worker thread that is terminated when TOOL_TIMEOUT_MS elapses.',
      'workloadLimits values listed in limitConfiguration.dynamic are re-read per request; startupOnly values require a restart.',
    ],
  });
});

app.post('/api/datasets', (req, res) => {
  try {
    const ownerId = getDatasetOwnerId(req);
    const body = req.body || {};
    const normalized = normalizeSpatialRequest({
      toolKey: 'DatasetRegister',
      state: {
        layers: [{ id: body.id || 'dataset', name: body.name || 'Dataset', geojson: body.geojson }],
      },
    });

    if (!normalized.ok) {
      return res.status(400).json({
        ok: false,
        error: 'Invalid dataset GeoJSON.',
        validation: normalized.validation,
      });
    }

    const ttlMs = getDatasetTtlMs(body.ttlMs);
    if (body.ttlMs !== undefined && ttlMs === null) {
      return res.status(400).json({
        ok: false,
        error: 'ttlMs must be a positive number.',
      });
    }

    const dataset = datasetStore.registerDataset({
      ownerId,
      geojson: normalized.state.layers[0].geojson,
      ttlMs,
      name: body.name || null,
    });

    return res.status(201).json({
      ok: true,
      dataset,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      ok: false,
      error: error.message || 'Failed to register dataset.',
      ...(error.details ? { details: error.details } : {}),
    });
  }
});

app.post('/api/datasets/cleanup', (req, res) => {
  const expectedToken = process.env.DATASET_CLEANUP_TOKEN;
  if (expectedToken) {
    const token = req.get('x-dataset-cleanup-token');
    if (token !== expectedToken) {
      return res.status(403).json({
        ok: false,
        error: 'Invalid cleanup token.',
      });
    }
  }
  const expired = datasetStore.cleanupExpiredDatasets();
  res.json({
    ok: true,
    expired,
    removedCount: expired.length,
  });
});

app.get('/api/datasets/:id', (req, res) => {
  try {
    const ownerId = getDatasetOwnerId(req);
    const includeData = String(req.query.includeData || '').toLowerCase() === 'true';
    const dataset = datasetStore.getDataset({
      datasetRef: formatDatasetRef(req.params.id),
      ownerId,
      includeData,
    });

    return res.json({
      ok: true,
      dataset,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      ok: false,
      error: error.message || 'Failed to load dataset.',
      ...(error.details ? { details: error.details } : {}),
    });
  }
});

app.delete('/api/datasets/:id', (req, res) => {
  try {
    const ownerId = getDatasetOwnerId(req);
    const deleted = datasetStore.deleteDataset({
      datasetRef: formatDatasetRef(req.params.id),
      ownerId,
    });

    return res.json({
      ok: true,
      deleted,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      ok: false,
      error: error.message || 'Failed to delete dataset.',
      ...(error.details ? { details: error.details } : {}),
    });
  }
});

app.get('/api/run', (_req, res) => {
  res.json({
    ok: true,
    method: 'POST',
    supportedTools: getHeadlessToolCatalog(),
    spatial: {
      ...SPATIAL_METADATA,
      warnings: [],
    },
    notes: [
      'First pass: headless execution is currently limited to tools that are safe without the browser UI.',
      'Send request state.layers with stable ids and GeoJSON so params can reference them.',
      'Optional dataset references are supported via state.layers[].datasetRef handles created by /api/datasets.',
      'Layer-state tools use state.layers; featureCollection tools use state.featureCollection.',
      'Tool validation failures return HTTP 200 with ok: false; unsupported tools and malformed API requests return 4xx.',
      'GeoJSON coordinates are interpreted as EPSG:4326 longitude/latitude values and are suitable for lightweight web/runtime analysis, not survey-grade measurement.',
    ],
    requestShape: {
      tool: 'BufferTool',
      params: {
        'Input Layer': 'source-layer',
        Distance: 5,
        Units: 'miles',
      },
      state: {
        layers: [
          {
            id: 'source-layer',
            name: 'Source Layer',
            geojson: { type: 'FeatureCollection', features: [] },
          },
          {
            id: 'source-layer-ref',
            datasetRef: 'dataset://abc123',
          },
        ],
        bbox: [-118.5, 33.5, -117.5, 34.5],
      },
    },
  });
});

function getWorkloadLimits() {
  return {
    maxLayers: getEnvInt('MAX_LAYERS', DEFAULT_MAX_LAYERS),
    maxFeatures: getEnvInt('MAX_FEATURES', DEFAULT_MAX_FEATURES),
    maxVertices: getEnvInt('MAX_VERTICES', DEFAULT_MAX_VERTICES),
    toolTimeoutMs: getEnvInt('TOOL_TIMEOUT_MS', DEFAULT_TOOL_TIMEOUT_MS),
    maxConcurrentRuns: getEnvInt('MAX_CONCURRENT_RUNS', DEFAULT_MAX_CONCURRENT_RUNS),
    maxRandomPoints: getEnvInt('MAX_RANDOM_POINTS', DEFAULT_MAX_RANDOM_POINTS),
    maxBufferDistance: getEnvInt('MAX_BUFFER_DISTANCE', DEFAULT_MAX_BUFFER_DISTANCE),
    maxExpressionSteps: getEnvInt('MAX_EXPRESSION_STEPS', DEFAULT_MAX_EXPRESSION_STEPS),
    maxExpressionBytes: getEnvInt('MAX_EXPRESSION_BYTES', DEFAULT_MAX_EXPRESSION_BYTES),
  };
}

function createApiError(statusCode, payload) {
  const err = new Error(payload?.error || 'Request failed');
  err.statusCode = statusCode;
  err.payload = payload;
  if (payload?.code) err.code = payload.code;
  if (payload?.limit !== undefined) err.limit = payload.limit;
  if (payload?.details) err.details = payload.details;
  return err;
}

async function executeGuardedToolRequest({
  toolKey,
  params,
  rawState,
  ownerId,
  datasetTtlMs,
  limits = getWorkloadLimits(),
}) {
  if (getActiveWorkerCount() >= limits.maxConcurrentRuns) {
    throw createApiError(503, {
      ok: false,
      error: 'Server capacity reached. Too many concurrent spatial requests — try again shortly.',
      code: 'CONCURRENCY_LIMIT',
      limit: limits.maxConcurrentRuns,
    });
  }

  const requestLayers = Array.isArray(rawState?.layers) ? rawState.layers : [];
  if (requestLayers.length > limits.maxLayers) {
    throw createApiError(422, {
      ok: false,
      error: `Request exceeds the maximum allowed layer count of ${limits.maxLayers}.`,
      code: 'LAYER_LIMIT',
      limit: limits.maxLayers,
      received: requestLayers.length,
    });
  }

  // Tool-specific parameter bounds — checked before any expensive work.
  if (toolKey === 'RandomPointsTool') {
    const rawCount = params?.['Points Count'];
    const requestedCount = parseStrictNumber(rawCount);
    if (rawCount !== undefined && (requestedCount === null || !Number.isInteger(requestedCount) || requestedCount <= 0)) {
      throw createApiError(422, {
        ok: false,
        error: 'RandomPointsTool: "Points Count" must be a finite positive integer.',
        code: 'PARAM_INVALID',
        param: 'Points Count',
        limit: limits.maxRandomPoints,
        received: rawCount,
      });
    }
    if (requestedCount > limits.maxRandomPoints) {
      throw createApiError(422, {
        ok: false,
        error: `RandomPointsTool: "Points Count" (${requestedCount}) exceeds the maximum of ${limits.maxRandomPoints}.`,
        code: 'PARAM_LIMIT',
        param: 'Points Count',
        limit: limits.maxRandomPoints,
        received: requestedCount,
      });
    }
  }
  if (toolKey === 'BufferTool') {
    const rawDistance = params?.['Distance'];
    const requestedDistance = parseStrictNumber(rawDistance);
    if (rawDistance !== undefined && requestedDistance === null) {
      throw createApiError(422, {
        ok: false,
        error: 'BufferTool: "Distance" must be a finite number.',
        code: 'PARAM_INVALID',
        param: 'Distance',
        limit: limits.maxBufferDistance,
        received: rawDistance,
      });
    }
    if (Math.abs(requestedDistance) > limits.maxBufferDistance) {
      throw createApiError(422, {
        ok: false,
        error: `BufferTool: "Distance" (${requestedDistance}) exceeds the maximum absolute value of ${limits.maxBufferDistance}.`,
        code: 'PARAM_LIMIT',
        param: 'Distance',
        limit: limits.maxBufferDistance,
        received: requestedDistance,
      });
    }
  }

  let resolvedState;
  let resolvedDatasetInputs = [];
  try {
    const resolved = resolveDatasetStateReferences(rawState, ownerId);
    resolvedState = resolved.state;
    resolvedDatasetInputs = resolved.resolvedInputs;
  } catch (error) {
    throw createApiError(error.statusCode || 500, {
      ok: false,
      error: error.message || 'Failed to resolve dataset references.',
      ...(error.details ? { details: error.details } : {}),
    });
  }

  const spatialRequest = normalizeSpatialRequest({
    toolKey,
    state: resolvedState,
  });
  const spatial = createSpatialSession(spatialRequest.warnings);

  if (!spatialRequest.ok) {
    throw createApiError(400, {
      ok: false,
      error: 'Invalid spatial input.',
      validation: spatialRequest.validation,
      spatial: spatial.toJSON(),
    });
  }

  const executionState = spatialRequest.state;
  const resolvedLayers = Array.isArray(executionState?.layers) ? executionState.layers : [];
  const totalFeatures = executionState?.featureCollection
    ? countGeojsonFeatures(executionState.featureCollection)
    : resolvedLayers.reduce((sum, l) => sum + countGeojsonFeatures(l?.geojson), 0);
  if (totalFeatures > limits.maxFeatures) {
    throw createApiError(422, {
      ok: false,
      error: `Request exceeds the maximum allowed feature count of ${limits.maxFeatures}.`,
      code: 'FEATURE_LIMIT',
      limit: limits.maxFeatures,
      received: totalFeatures,
    });
  }

  const totalVertices = executionState?.featureCollection
    ? countGeojsonVertices(executionState.featureCollection)
    : countLayersVertices(resolvedLayers);
  if (totalVertices > limits.maxVertices) {
    throw createApiError(422, {
      ok: false,
      error: `Request exceeds the maximum allowed vertex/coordinate count of ${limits.maxVertices}.`,
      code: 'VERTEX_LIMIT',
      limit: limits.maxVertices,
      received: totalVertices,
    });
  }

  const startedAt = new Date();
  const execution = await runToolInWorker({
    toolKey,
    params,
    state: spatialRequest.state,
    spatialWarnings: spatial.getWarnings(),
    timeoutMs: limits.toolTimeoutMs,
    maxConcurrentRuns: limits.maxConcurrentRuns,
  });
  const rawResult = execution.result;
  spatial.addWarnings(execution.spatialWarnings);
  const finishedAt = new Date();
  const referenceResponse = buildReferenceResponseState({
    requestState: rawState,
    responseState: rawResult.state,
    ownerId,
    datasetTtlMs,
  });
  const result = {
    ...rawResult,
    state: referenceResponse.state,
  };
  const toolSpec = getHeadlessToolCatalog().find((tool) => tool.key === toolKey);
  const toolInputLayerIds = new Set(getInputLayerIds(toolSpec, params));
  const readDatasetHandles = resolvedDatasetInputs
    .filter((entry) => toolInputLayerIds.size === 0 || toolInputLayerIds.has(entry.layerId))
    .map((entry) => entry.datasetRef)
    .filter(Boolean);

  return {
    ...result,
    spatial: spatial.toJSON(),
    execution: buildExecutionReceipt({
      toolSpec,
      params,
      requestState: spatialRequest.state,
      result: rawResult,
      startedAt,
      finishedAt,
      datasetHandles: {
        read: [...new Set(readDatasetHandles)],
        produced: referenceResponse.producedOutputs,
        expired: [],
      },
    }),
  };
}

app.post('/api/run', async (req, res) => {
  try {
    const body = req.body || {};
    const ownerId = getDatasetOwnerId(req);
    const datasetTtlMs = getDatasetTtlMs(body.datasetTtlMs);
    if (body.datasetTtlMs !== undefined && datasetTtlMs === null) {
      return res.status(400).json({
        ok: false,
        error: 'datasetTtlMs must be a positive number.',
      });
    }

    const responsePayload = await executeGuardedToolRequest({
      toolKey: body.tool,
      params: body.params,
      rawState: body.state,
      ownerId,
      datasetTtlMs,
    });
    res.json(responsePayload);
  } catch (error) {
    if (error.payload) {
      return res.status(error.statusCode || 500).json(error.payload);
    }
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      ok: false,
      error: error.message || 'Failed to run tool',
      ...(error.code ? { code: error.code } : {}),
      ...(error.limit !== undefined ? { limit: error.limit } : {}),
      ...(error.details ? { details: error.details } : {}),
    });
  }
});

app.get('/api/expressions/run', (_req, res) => {
  const limits = getWorkloadLimits();
  res.json({
    ok: true,
    method: 'POST',
    schema: 'swb.spatial-expression.v1',
    limits: {
      maxSteps: limits.maxExpressionSteps,
      maxBytes: limits.maxExpressionBytes,
      maxLayers: limits.maxLayers,
      maxFeatures: limits.maxFeatures,
      maxVertices: limits.maxVertices,
      toolTimeoutMs: limits.toolTimeoutMs,
    },
    requestShape: {
      schema: 'swb.spatial-expression.v1',
      version: 1,
      state: {
        layers: [
          { id: 'source-layer', datasetRef: 'dataset://abc123' },
        ],
      },
      steps: [
        {
          id: 'step_1',
          tool: 'BufferTool',
          params: { 'Input Layer': 'source-layer', Distance: 0.5, Units: 'kilometers' },
        },
        {
          id: 'step_2',
          tool: 'ExportTool',
          params: { Layer: { $ref: 'step_1.state.added[0].id' }, Format: 'GeoJSON' },
        },
      ],
    },
  });
});

app.post('/api/expressions/run', async (req, res) => {
  try {
    const body = req.body || {};
    const limits = getWorkloadLimits();
    const ownerId = getDatasetOwnerId(req);
    const datasetTtlMs = getDatasetTtlMs(body.datasetTtlMs);
    if (body.datasetTtlMs !== undefined && datasetTtlMs === null) {
      return res.status(400).json({
        ok: false,
        error: 'datasetTtlMs must be a positive number.',
      });
    }

    const expression = (body.expression && typeof body.expression === 'object' && !Array.isArray(body.expression))
      ? body.expression
      : {
          ...(body.schema ? { schema: body.schema } : {}),
          version: body.version,
          state: body.state,
          steps: body.steps,
        };

    try {
      validateExpression(expression, {
        maxSteps: limits.maxExpressionSteps,
        maxBytes: limits.maxExpressionBytes,
      });
    } catch (error) {
      return res.status(400).json({
        ok: false,
        error: error.message || 'Invalid spatial expression.',
        code: error.code || 'INVALID_EXPRESSION',
      });
    }

    const startedAt = new Date();
    let stepFailureError = null;
    const expressionResult = await runExpression(
      expression,
      async ({ tool, params, state }) => {
        try {
          return await executeGuardedToolRequest({
            toolKey: tool,
            params,
            rawState: state,
            ownerId,
            datasetTtlMs,
            limits,
          });
        } catch (error) {
          stepFailureError = error;
          const payload = error.payload || {
            ok: false,
            error: error.message || 'Failed to run tool',
            ...(error.code ? { code: error.code } : {}),
            ...(error.limit !== undefined ? { limit: error.limit } : {}),
            ...(error.details ? { details: error.details } : {}),
          };
          return {
            ...payload,
            ok: false,
            state,
          };
        }
      },
      {
        maxSteps: limits.maxExpressionSteps,
        maxBytes: limits.maxExpressionBytes,
      },
    );
    const finishedAt = new Date();

    const responseBody = {
      ok: expressionResult.ok,
      schema: expression.schema || 'swb.spatial-expression.v1',
      version: expressionResult.version,
      steps: expressionResult.steps,
      receipts: expressionResult.receipts,
      state: expressionResult.state,
      ...(expressionResult.failedStep ? { failedStep: expressionResult.failedStep } : {}),
      ...(stepFailureError ? {
        error: stepFailureError.payload?.error || stepFailureError.message,
        ...(stepFailureError.code ? { code: stepFailureError.code } : {}),
        ...(stepFailureError.limit !== undefined ? { limit: stepFailureError.limit } : {}),
      } : {}),
      execution: {
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        stepCount: expressionResult.steps.length,
      },
    };

    const statusCode = stepFailureError ? (stepFailureError.statusCode || 500) : 200;
    return res.status(statusCode).json(responseBody);
  } catch (error) {
    const statusCode = error.code === 'INVALID_EXPRESSION' ? 400 : (error.statusCode || 500);
    return res.status(statusCode).json({
      ok: false,
      error: error.message || 'Failed to run spatial expression.',
      ...(error.code ? { code: error.code } : {}),
      ...(error.reference ? { reference: error.reference } : {}),
    });
  }
});

// Rate-limit the AI endpoints
const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  message: { error: 'Too many requests — try again in a minute.' },
});

app.post('/api/ai_structured', aiLimiter, async (req, res) => {
  const {
    systemPrompt,
    userPrompt,
    model: requestedModel,
    provider: requestedProvider,
    temperature = 0.2,
    maxTokens = 1200,
  } = req.body || {};

  if (typeof systemPrompt !== 'string' || !systemPrompt.trim()) {
    return res.status(400).json({ ok: false, error: 'systemPrompt is required.' });
  }
  if (typeof userPrompt !== 'string' || !userPrompt.trim()) {
    return res.status(400).json({ ok: false, error: 'userPrompt is required.' });
  }
  if (requestedModel !== undefined && (typeof requestedModel !== 'string' || !requestedModel.trim())) {
    return res.status(400).json({ ok: false, error: 'model must be a non-empty string.' });
  }

  const parsedTemperature = Number(temperature);
  if (!Number.isFinite(parsedTemperature) || parsedTemperature < 0 || parsedTemperature > 2) {
    return res.status(400).json({ ok: false, error: 'temperature must be a number between 0 and 2.' });
  }

  const parsedMaxTokens = Number(maxTokens);
  const isInteger = Number.isFinite(parsedMaxTokens) && Math.floor(parsedMaxTokens) === parsedMaxTokens;
  if (!isInteger || parsedMaxTokens < 1 || parsedMaxTokens > MAX_AI_TOKENS) {
    return res.status(400).json({ ok: false, error: `maxTokens must be an integer between 1 and ${MAX_AI_TOKENS}.` });
  }

  const providerId = requestedProvider || DEFAULT_PROVIDER;
  const provider = AI_PROVIDERS[providerId];
  if (!provider) {
    return res.status(400).json({ ok: false, error: `Unknown provider: ${providerId}` });
  }

  const authHeader = req.get('Authorization');
  const userKey = authHeader ? authHeader.replace('Bearer ', '').trim() : null;
  const apiKey = getProviderApiKey(providerId, userKey);

  if (provider.requiresKey && !apiKey) {
    return res.status(400).json({ ok: false, error: `No API key provided for ${provider.name}.` });
  }

  let endpoint = provider.endpoint;
  if (providerId === 'ollama') {
    endpoint = `${normalizeOllamaUrl(getConfiguredOllamaUrl())}/v1/chat/completions`;
  }

  const resolvedModel = requestedModel ? requestedModel.trim() : provider.defaultModel;

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const startedAt = Date.now();

  try {
    const normalized = await requestProviderResponse({
      fetchImpl: fetch,
      endpoint,
      headers,
      body: {
        model: resolvedModel,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        max_tokens: parsedMaxTokens,
        temperature: parsedTemperature,
        response_format: { type: 'json_object' },
        ...(providerId === 'openrouter' && getOpenRouterFallbackModels().length > 0
          ? { models: getOpenRouterFallbackModels(), route: 'fallback' }
          : {}),
      },
      provider: provider.name,
      model: resolvedModel,
      ...getAiRequestOptions(),
    });
    const parsed = parseModelJson(normalized.content);
    recordProviderUsage({ normalized, provider: provider.name, model: resolvedModel, startedAt });
    return res.status(200).json(parsed);
  } catch (error) {
    console.error('Error fetching structured AI data:', error);
    recordProviderUsage({
      error,
      provider: provider?.name,
      model: resolvedModel || provider?.defaultModel,
      startedAt,
    });
    const statusCode = error instanceof ProviderRequestError && error.status >= 400 && error.status < 500 ? error.status : 502;
    return res.status(statusCode).json({
      ok: false,
      error: error?.message || 'Failed to connect to AI provider',
      ...(error?.category ? { category: error.category } : {}),
      ...(error?.provider ? { provider: error.provider } : {}),
      ...(error?.model ? { model: error.model } : {}),
    });
  }
});

// Expose available providers so the frontend can build its settings UI.
app.get('/api/providers', async (_req, res) => {
  const ollamaModels = await getOllamaModels();
  const providers = Object.values(AI_PROVIDERS).map((provider) => {
    if (provider.id === 'ollama') {
      return {
        id: provider.id,
        name: provider.name,
        defaultModel: ollamaModels.defaultModel,
        requiresKey: provider.requiresKey,
        description: provider.description,
        defaultUrl: getConfiguredOllamaUrl(),
        models: ollamaModels.models,
        modelSource: ollamaModels.source,
      };
    }

    return {
      id: provider.id,
      name: provider.name,
      defaultModel: provider.defaultModel,
      requiresKey: provider.requiresKey,
      description: provider.description,
      models: [],
    };
  });

  res.json({ ok: true, providers, default: DEFAULT_PROVIDER });
});

app.post('/api/ai_geojson', aiLimiter, async (req, res) => {
  const { prompt, provider: requestedProvider, model: requestedModel } = req.body || {};

  if (typeof prompt !== 'string' || !prompt.trim()) {
    return res.status(400).json({ error: 'prompt is required.' });
  }
  if (requestedModel !== undefined && (typeof requestedModel !== 'string' || !requestedModel.trim())) {
    return res.status(400).json({ error: 'model must be a non-empty string.' });
  }

  // Resolve provider
  const providerId = requestedProvider || DEFAULT_PROVIDER;
  const provider = AI_PROVIDERS[providerId];
  if (!provider) {
    return res.status(400).json({ error: `Unknown provider: ${providerId}` });
  }

  // Resolve API key: prefer per-request key, fall back to env var
  const authHeader = req.get('Authorization');
  const userKey = authHeader ? authHeader.replace('Bearer ', '').trim() : null;
  const apiKey = getProviderApiKey(providerId, userKey);

  if (provider.requiresKey && !apiKey) {
    return res.status(400).json({
      error: 'No API key provided. Add one in AI Settings or set OPENAI_API_KEY on the server.',
    });
  }

  // Resolve endpoint — use configured server Ollama URL only (prevent SSRF)
  let endpoint = provider.endpoint;
  if (providerId === 'ollama') {
    endpoint = `${normalizeOllamaUrl(getConfiguredOllamaUrl())}/v1/chat/completions`;
  }

  const model = requestedModel || provider.defaultModel;

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const body = {
    model,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: prompt },
    ],
    max_tokens: 1024,
    temperature: 0.5,
  };

  // Request structured JSON output from providers that support OpenAI-style response_format.
  if (providerId === 'openai' || providerId === 'ollama') {
    body.response_format = { type: 'json_object' };
  }
  if (providerId === 'openrouter') {
    body.response_format = { type: 'json_object' };
    const fallbackModels = getOpenRouterFallbackModels();
    if (fallbackModels.length > 0) {
      body.models = fallbackModels;
      body.route = 'fallback';
    }
  }

  const startedAt = Date.now();
  try {
    const normalized = await requestProviderResponse({
      fetchImpl: fetch,
      endpoint,
      headers,
      body,
      provider: provider.name,
      model,
      ...getAiRequestOptions(),
    });
    const geoJSON = parseModelJson(normalized.content);
    recordProviderUsage({ normalized, provider: provider.name, model, startedAt });
    return res.status(200).json(geoJSON);
  } catch (error) {
    console.error(`Error fetching from ${provider.name}:`, error);
    recordProviderUsage({ error, provider: provider.name, model, startedAt });
    const statusCode = error instanceof ProviderRequestError && error.status >= 400 && error.status < 500 ? error.status : 502;
    return res.status(statusCode).json({
      error: error.message || `Failed to connect to ${provider.name}`,
      ...(error.category ? { category: error.category } : {}),
      ...(error.provider ? { provider: error.provider } : {}),
      ...(error.model ? { model: error.model } : {}),
    });
  }
});

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';

// Handle payload-too-large errors from express.json with a structured response
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large' || err.status === 413) {
    return res.status(413).json({
      ok: false,
      error: `Request payload exceeds the maximum allowed size of ${getEnvInt('MAX_REQUEST_BYTES', DEFAULT_MAX_REQUEST_BYTES)} bytes.`,
      code: 'PAYLOAD_TOO_LARGE',
      limit: getEnvInt('MAX_REQUEST_BYTES', DEFAULT_MAX_REQUEST_BYTES),
    });
  }
  next(err);
});

if (require.main === module) {
  app.listen(PORT, HOST, () => {
    console.log(`Server running on http://${HOST}:${PORT}`);
  });
}

module.exports = {
  app,
  getConfiguredOllamaUrl,
  getOllamaModels,
  normalizeOllamaUrl,
  parseModelJson,
  DEFAULT_MAX_REQUEST_BYTES,
  DEFAULT_MAX_LAYERS,
  DEFAULT_MAX_FEATURES,
  DEFAULT_MAX_VERTICES,
  DEFAULT_TOOL_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENT_RUNS,
  DEFAULT_MAX_RANDOM_POINTS,
  DEFAULT_MAX_BUFFER_DISTANCE,
  DEFAULT_AI_TIMEOUT_MS,
  DEFAULT_AI_MAX_RETRIES,
};
