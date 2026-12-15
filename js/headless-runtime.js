const turf = require('@turf/turf');
const { BufferTool } = require('./tools/BufferTool');
const { ExportTool } = require('./tools/ExportTool');
const { GroupTool } = require('./tools/GroupTool');
const { RandomPointsTool } = require('./tools/RandomPointsTool');
const { AddAIGeneratedFieldTool } = require('./tools/AddAIGeneratedFieldTool');
const { ConvertTextToNumericTool } = require('./tools/ConvertTextToNumericTool');
const { SelectByAttributeTool } = require('./tools/SelectByAttributeTool');
const { ClipTool } = require('./tools/ClipTool');
const { EraseTool } = require('./tools/EraseTool');
const { CompareTool } = require('./tools/CompareTool');
const { SpatialJoinTool } = require('./tools/SpatialJoinTool');
const { DissolveTool } = require('./tools/DissolveTool');
const { VoronoiTool } = require('./tools/VoronoiTool');
const { ensureFeatureId } = require('./spatial');
const { validateExecutionSpec } = require('./runtime/executionSpec');
const { normalizeToolResult } = require('./runtime/toolResult');
const { buildTargetMetadata, buildToolHistory, normalizeTargetScope, resolveTargetLayerData } = require('./tools/targeting');

function ensureHeadlessGlobals() {
  if (!globalThis.turf) {
    globalThis.turf = turf;
  }

  if (!globalThis.L) {
    globalThis.L = {};
  }

  if (typeof globalThis.L.Polygon !== 'function') {
    globalThis.L.Polygon = function Polygon() {};
  }
}

ensureHeadlessGlobals();

function deepClone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function createBoundsFromBbox(bbox) {
  if (!Array.isArray(bbox) || bbox.length !== 4) return null;
  const [west, south, east, north] = bbox.map(Number);
  if ([west, south, east, north].some((n) => Number.isNaN(n))) return null;

  return {
    bbox: [west, south, east, north],
    getSouthWest() {
      return { lng: west, lat: south };
    },
    getNorthEast() {
      return { lng: east, lat: north };
    },
  };
}

function createLayerRecord(rawLayer, fallbackIndex = 0) {
  const id = rawLayer?.id || `layer-${fallbackIndex + 1}`;
  const geojson = deepClone(rawLayer?.geojson ?? rawLayer?.data ?? rawLayer);
  if (!geojson || typeof geojson !== 'object') {
    throw new Error(`Layer ${id} is missing GeoJSON data`);
  }

  if (geojson.type === 'FeatureCollection' && Array.isArray(geojson.features)) {
    geojson.features.forEach((feature, index) => ensureFeatureId(feature, `${id}-${index + 1}`));
  } else if (geojson.type === 'Feature') {
    ensureFeatureId(geojson, `${id}-1`);
  }

  const geometryType = geojson?.geometry?.type
    || (geojson?.type === 'FeatureCollection' ? (geojson.features?.[0]?.geometry?.type || 'FeatureCollection') : geojson?.type)
    || 'Layer';

  const layer = {
    __id: id,
    feature: {
      type: 'Feature',
      properties: {
        __id: id,
        ...(rawLayer?.name ? { name: rawLayer.name, layerName: rawLayer.name, displayName: rawLayer.name } : {}),
      },
    },
    toGeoJSON() {
      return deepClone(geojson);
    },
  };
  if (geojson.toolMetadata) {
    layer.feature.toolMetadata = deepClone(geojson.toolMetadata);
    layer.feature.properties.toolMetadata = deepClone(geojson.toolMetadata);
  }
  if (Array.isArray(geojson.toolHistory)) {
    layer.feature.toolHistory = deepClone(geojson.toolHistory);
    layer.feature.properties.toolHistory = deepClone(geojson.toolHistory);
  }

  if ((geometryType === 'Polygon' || geometryType === 'MultiPolygon') && globalThis.L?.Polygon?.prototype) {
    Object.setPrototypeOf(layer, globalThis.L.Polygon.prototype);
  }

  return {
    id,
    name: rawLayer?.name || id,
    geometryType,
    geojson,
    layer,
  };
}

function createUniqueLayerId(registry, preferredId) {
  if (preferredId && !registry.has(preferredId)) {
    return preferredId;
  }

  if (preferredId) {
    let suffix = 2;
    let candidate = `${preferredId}-${suffix}`;
    while (registry.has(candidate)) {
      suffix += 1;
      candidate = `${preferredId}-${suffix}`;
    }
    return candidate;
  }

  let index = 1;
  let candidate = `result-${index}`;
  while (registry.has(candidate)) {
    index += 1;
    candidate = `result-${index}`;
  }
  return candidate;
}

function createHeadlessRuntime(input = {}) {
  const initialLayers = Array.isArray(input.layers) ? input.layers : [];
  const layerRecords = initialLayers.map((layer, index) => createLayerRecord(layer, index));
  const registry = new Map(layerRecords.map((record) => [record.id, record]));
  const added = [];
  const removed = [];
  const bounds = createBoundsFromBbox(input.bbox || input.bounds || null);
  const inputSelection = input.selection || {};
  const targetScope = normalizeTargetScope(inputSelection.targetScope);
  const selection = {
    activeLayerId: typeof inputSelection.activeLayerId === 'string' ? inputSelection.activeLayerId : null,
    selectedLayerIds: Array.isArray(inputSelection.selectedLayerIds) ? [...new Set(inputSelection.selectedLayerIds.filter((id) => registry.has(id)))] : [],
    selectedFeaturesByLayerId: Object.entries(inputSelection.selectedFeaturesByLayerId || {}).reduce((acc, [layerId, featureIds]) => {
      if (!registry.has(layerId) || !Array.isArray(featureIds)) return acc;
      acc[layerId] = [...new Set(featureIds.filter(Boolean))];
      return acc;
    }, {}),
    ...(targetScope ? { targetScope } : {}),
  };

  function getLayer(id) {
    return registry.get(id)?.layer || null;
  }

  function listLayers() {
    return Array.from(registry.values()).map((record) => ({
      id: record.id,
      label: record.name,
      displayName: record.name,
      geometryType: record.geometryType,
      featureCount: record.geojson?.type === 'FeatureCollection' ? (record.geojson.features || []).length : 1,
      source: { kind: 'headless-input', label: 'Headless Input' },
      ui: { visible: true, selectable: true, removable: true, editable: false },
    }));
  }

  function setSelectedFeatureIds(layerId, featureIds) {
    if (!registry.has(layerId)) return [];
    const ids = Array.isArray(featureIds) ? [...new Set(featureIds.filter(Boolean))] : [];
    if (ids.length) selection.selectedFeaturesByLayerId[layerId] = ids;
    else delete selection.selectedFeaturesByLayerId[layerId];
    selection.activeLayerId = selection.activeLayerId || layerId;
    if (!selection.selectedLayerIds.includes(layerId)) selection.selectedLayerIds.push(layerId);
    return ids;
  }

  function applyResult(toolResult) {
    const result = { ok: true, added: [], removed: [], errors: [] };
    if (!toolResult || typeof toolResult !== 'object') return result;

    const toRemove = Array.isArray(toolResult.removeLayerIds) ? toolResult.removeLayerIds : [];
    toRemove.forEach((id) => {
      if (registry.delete(id)) {
        removed.push(id);
        result.removed.push(id);
      }
    });

    const additions = Array.isArray(toolResult.addGeojson)
      ? toolResult.addGeojson
      : (toolResult.addGeojson ? [toolResult.addGeojson] : []);

    additions.forEach((geojson, index) => {
      const parentRecord = geojson?.toolMetadata?.parentLayerId
        ? registry.get(geojson.toolMetadata.parentLayerId)
        : null;
      if (geojson?.toolMetadata) {
        geojson.toolHistory = buildToolHistory({
          layer: parentRecord?.layer || null,
          sourceGeoJSON: parentRecord?.geojson || null,
        }, geojson.toolMetadata);
      }
      const preferredId = geojson?.feature?.properties?.__id
        || geojson?.properties?.__id
        || geojson?.toolMetadata?.layerId
        || null;
      const nextId = createUniqueLayerId(registry, preferredId);
      const name = geojson?.properties?.name || geojson?.toolMetadata?.name || nextId;
      const record = createLayerRecord({ id: nextId, name, geojson }, added.length + index);
      registry.set(record.id, record);
      added.push({ id: record.id, name: record.name, geojson: deepClone(geojson) });
      result.added.push(record.id);
    });

    return result;
  }

  return {
    bounds,
    getLayer,
    listLayers,
    setSelectedFeatureIds,
    applyResult,
    getState() {
      return {
        layerCount: registry.size,
        layers: listLayers(),
        bounds,
        selection: deepClone(selection),
      };
    },
    getResponseState() {
      return {
        layers: Array.from(registry.values()).map((record) => ({
          id: record.id,
          name: record.name,
          geometryType: record.geometryType,
          geojson: deepClone(record.geojson),
        })),
        added: deepClone(added),
        removed: [...removed],
        bbox: bounds?.bbox || null,
        selection: deepClone(selection),
      };
    },
  };
}

const HEADLESS_TOOLS = {
  BufferTool,
  ExportTool,
  GroupTool,
  RandomPointsTool,
  SelectByAttributeTool,
  ClipTool,
  EraseTool,
  CompareTool,
  SpatialJoinTool,
  DissolveTool,
  VoronoiTool,
};

const FEATURE_COLLECTION_TOOLS = {
  AddAIGeneratedFieldTool,
  ConvertTextToNumericTool,
};

function getHeadlessToolCatalog() {
  const layerStateTools = Object.entries(HEADLESS_TOOLS).map(([key, ToolClass]) => {
    const instance = new ToolClass();
    const spec = instance.getSpec();
    return {
      key,
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      headless: spec.headlessSupported,
      stateMode: spec.execution.stateMode,
      execution: spec.execution,
    };
  });

  const featureCollectionTools = Object.entries(FEATURE_COLLECTION_TOOLS)
    .map(([_key, ToolClass]) => {
      const tool = new ToolClass();
      const spec = tool.getSpec();
      return {
        key: spec.key,
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        headless: spec.headlessSupported,
        stateMode: spec.execution.stateMode,
        execution: spec.execution,
      };
    });

  return [...layerStateTools, ...featureCollectionTools];
}

async function runHeadlessTool({ tool: toolKey, params = {}, state = {}, spatial = null }) {
  const ToolClass = HEADLESS_TOOLS[toolKey];
  if (!ToolClass) {
    const supported = Object.keys(HEADLESS_TOOLS);
    const error = new Error(`Unsupported headless tool: ${toolKey}`);
    error.statusCode = 400;
    error.details = { supportedTools: supported };
    throw error;
  }

  const runtime = createHeadlessRuntime(state);
  const tool = new ToolClass();
  const spec = tool.getSpec();
  const targetScope = normalizeTargetScope(params?.targetScope ?? state?.selection?.targetScope ?? null);
  const context = {
    headless: true,
    map: state.map || null,
    state: runtime.getState(),
    tool,
    getLayer: runtime.getLayer,
    listLayers: runtime.listLayers,
    applyResult: runtime.applyResult,
    setSelectedFeatureIds: runtime.setSelectedFeatureIds,
    spatial,
    ...(targetScope ? { targetScope } : {}),
  };

  const selectionAwareInput = (spec.execution?.inputs || []).find((input) => input.kind === 'layer' && input.selectionAware && input.parameter);
  const resolvedTarget = selectionAwareInput
    ? resolveTargetLayerData(params?.[selectionAwareInput.parameter], context, { targetScope })
    : null;
  const targetSummary = resolvedTarget
    ? {
        layerId: resolvedTarget.layerId || null,
        ...buildTargetMetadata(resolvedTarget),
      }
    : null;

  const executionValidation = validateExecutionSpec(spec, params, state);
  const toolValidation = await tool.validate(params, context);
  const validation = { ok: executionValidation.ok && toolValidation.ok, errors: [...executionValidation.errors, ...toolValidation.errors] };
  if (!validation.ok) {
    const message = validation.errors[0] || 'Invalid tool parameters.';
    tool.setStatus(2, message);
    return {
      ...normalizeToolResult(null, tool.getStatus(), { validation, state: runtime.getResponseState() }),
      tool: toolKey,
      output: null,
      ...(targetSummary ? { target: targetSummary } : {}),
    };
  }

  const output = await tool.run(params, context);

  return {
    ...(output || normalizeToolResult(null, tool.getStatus())),
    ok: tool.getStatus().code === 0,
    tool: toolKey,
    status: tool.getStatus(),
    output: output || null,
    state: runtime.getResponseState(),
    ...(targetSummary ? { target: targetSummary } : {}),
  };
}

module.exports = {
  HEADLESS_TOOLS,
  createHeadlessRuntime,
  getHeadlessToolCatalog,
  runHeadlessTool,
};
