#!/usr/bin/env node

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const z = require('zod/v4');
const { createHeadlessApiRuntimeManager, requestJson } = require('../js/headless-api-client');

const runtimeManager = createHeadlessApiRuntimeManager();

function formatJson(value) {
  return JSON.stringify(value, null, 2);
}

async function getDiscoveryPayload() {
  const runtime = await runtimeManager.getRuntime();
  const response = await requestJson(runtime.baseUrl, '/api/run');
  const payload = {
    apiUrl: runtime.baseUrl,
    status: response.status,
    ...response.data,
  };

  if (!response.ok) {
    const error = new Error(payload.error || `Discovery request failed with HTTP ${response.status}.`);
    error.payload = payload;
    throw error;
  }

  return payload;
}

async function getRuntimeInfoPayload() {
  const runtime = await runtimeManager.getRuntime();
  const response = await requestJson(runtime.baseUrl, '/api/state');
  const payload = {
    apiUrl: runtime.baseUrl,
    status: response.status,
    ...response.data,
  };

  if (!response.ok) {
    const error = new Error(payload.error || `Runtime inspection failed with HTTP ${response.status}.`);
    error.payload = payload;
    throw error;
  }

  return payload;
}

function inspectState(state = {}) {
  const layers = Array.isArray(state.layers) ? state.layers : [];
  const selection = state.selection && typeof state.selection === 'object' ? state.selection : {};
  const selectedFeatureIds = Array.isArray(selection.featureIds) ? selection.featureIds : [];

  return {
    state,
    summary: {
      layerCount: layers.length,
      layers: layers.map((layer) => ({
        id: layer.id,
        name: layer.name,
        featureCount: Array.isArray(layer.geojson?.features) ? layer.geojson.features.length : null,
      })),
      selection: {
        featureIds: selectedFeatureIds,
        featureCount: selectedFeatureIds.length,
      },
    },
  };
}

async function runToolPayload(args) {
  const runtime = await runtimeManager.getRuntime();
  const response = await requestJson(runtime.baseUrl, '/api/run', {
    method: 'POST',
    body: {
      tool: args.tool,
      params: args.params || {},
      state: args.state || {},
    },
  });

  return {
    apiUrl: runtime.baseUrl,
    statusCode: response.status,
    ...(response.data || {}),
  };
}

async function runSpatialExpressionPayload(args) {
  const runtime = await runtimeManager.getRuntime();
  const expression = args.expression || {
    schema: 'swb.spatial-expression.v1',
    version: args.version ?? 1,
    state: args.state || {},
    steps: args.steps || [],
  };
  const response = await requestJson(runtime.baseUrl, '/api/expressions/run', {
    method: 'POST',
    body: {
      expression,
      ...(args.datasetTtlMs !== undefined ? { datasetTtlMs: args.datasetTtlMs } : {}),
    },
  });

  return {
    apiUrl: runtime.baseUrl,
    statusCode: response.status,
    ...(response.data || {}),
  };
}

function createTextResult(payload, options = {}) {
  return {
    content: [
      {
        type: 'text',
        text: formatJson(payload),
      },
    ],
    structuredContent: payload,
    ...(options.isError ? { isError: true } : {}),
  };
}

const server = new McpServer(
  {
    name: 'spatial-workbench',
    version: '1.0.0',
  },
  {
    capabilities: {
      logging: {},
    },
  }
);

server.registerTool(
  'list_tools',
  {
    title: 'List Headless Tools',
    description: 'Wrap GET /api/run and return the currently discoverable Spatial Workbench headless tools.',
    outputSchema: {
      apiUrl: z.string().optional(),
      status: z.number().optional(),
      ok: z.boolean(),
      method: z.string().optional(),
      supportedTools: z.array(z.object({}).passthrough()).optional(),
      spatial: z.any().optional(),
      notes: z.array(z.string()).optional(),
      requestShape: z.any().optional(),
      error: z.string().optional(),
    },
  },
  async () => {
    try {
      const payload = await getDiscoveryPayload();
      return createTextResult(payload);
    } catch (error) {
      const payload = error.payload || {
        ok: false,
        error: error.message || 'Failed to discover headless tools.',
      };
      return createTextResult(payload, { isError: true });
    }
  }
);

server.registerTool(
  'get_runtime_info',
  {
    title: 'Get Runtime Information',
    description: 'Wrap GET /api/state and return headless runtime capabilities, limits, and request-scoped session semantics.',
    outputSchema: {
      apiUrl: z.string().optional(),
      status: z.number().optional(),
      ok: z.boolean(),
      sessionModel: z.string().optional(),
      headless: z.any().optional(),
      spatial: z.any().optional(),
      workloadLimits: z.any().optional(),
      notes: z.array(z.string()).optional(),
      error: z.string().optional(),
    },
  },
  async () => {
    try {
      return createTextResult(await getRuntimeInfoPayload());
    } catch (error) {
      return createTextResult(error.payload || { ok: false, error: error.message || 'Failed to inspect the headless runtime.' }, { isError: true });
    }
  }
);

server.registerTool(
  'inspect_state',
  {
    title: 'Inspect Request State',
    description: 'Summarize the caller-provided serialized Workbench state, including layers and feature selection. Does not persist or mutate state.',
    inputSchema: {
      state: z.any().default({}).describe('Serialized Workbench state returned from run_tool or assembled by the caller.'),
    },
    outputSchema: {
      state: z.any(),
      summary: z.object({
        layerCount: z.number(),
        layers: z.array(z.object({ id: z.any(), name: z.any(), featureCount: z.number().nullable() })),
        selection: z.object({ featureIds: z.array(z.any()), featureCount: z.number() }),
      }),
    },
  },
  async ({ state }) => createTextResult(inspectState(state))
);

server.registerTool(
  'run_tool',
  {
    title: 'Run Headless Tool',
    description: 'Wrap POST /api/run and execute one supported Spatial Workbench headless tool against request-scoped state.',
    inputSchema: {
      tool: z.string().describe('Workbench tool key such as RandomPointsTool or BufferTool.'),
      params: z.record(z.string(), z.any()).default({}).describe('Tool params passed through to the headless API.'),
      state: z.any().default({}).describe('Opaque serializable Workbench state passed through unchanged between calls.'),
    },
    outputSchema: {
      apiUrl: z.string().optional(),
      statusCode: z.number().optional(),
      ok: z.boolean(),
      tool: z.string().optional(),
      status: z.any().optional(),
      validation: z.any().optional(),
      output: z.any().nullable().optional(),
      state: z.any().nullable().optional(),
      spatial: z.any().optional(),
      execution: z.any().optional(),
      error: z.string().optional(),
      details: z.any().optional(),
    },
  },
  async (args) => {
    try {
      const payload = await runToolPayload(args);
      const isError = payload.statusCode >= 400 || payload.ok === false;
      return createTextResult(payload, { isError });
    } catch (error) {
      return createTextResult(
        {
          ok: false,
          error: error.message || 'Failed to reach the headless API.',
        },
        { isError: true }
      );
    }
  }
);

server.registerTool(
  'run_spatial_expression',
  {
    title: 'Run Spatial Expression Pipeline',
    description: 'Wrap POST /api/expressions/run and execute a multi-step swb.spatial-expression.v1 pipeline in a single request with $ref chaining and dataset:// handle resolution.',
    inputSchema: {
      expression: z.object({
        schema: z.string().optional(),
        version: z.number().default(1),
        state: z.any().default({}),
        steps: z.array(z.object({
          id: z.string(),
          tool: z.string(),
          params: z.record(z.string(), z.any()).optional(),
        })),
      }).optional().describe('Complete swb.spatial-expression.v1 object. Alternatively pass version, state, and steps directly.'),
      version: z.number().optional().describe('Expression schema version (1).'),
      state: z.any().optional().describe('Initial Workbench state when not nesting inside expression.'),
      steps: z.array(z.object({
        id: z.string(),
        tool: z.string(),
        params: z.record(z.string(), z.any()).optional(),
      })).optional().describe('Ordered pipeline steps with optional $ref references to previous step receipts.'),
      datasetTtlMs: z.number().optional().describe('Optional TTL in ms for dataset:// outputs produced by steps.'),
    },
    outputSchema: {
      apiUrl: z.string().optional(),
      statusCode: z.number().optional(),
      ok: z.boolean(),
      schema: z.string().optional(),
      version: z.number().optional(),
      steps: z.array(z.any()).optional(),
      receipts: z.record(z.string(), z.any()).optional(),
      state: z.any().nullable().optional(),
      failedStep: z.string().optional(),
      execution: z.any().optional(),
      error: z.string().optional(),
      code: z.string().optional(),
      limit: z.any().optional(),
    },
  },
  async (args) => {
    try {
      const payload = await runSpatialExpressionPayload(args);
      const isError = payload.statusCode >= 400 || payload.ok === false;
      return createTextResult(payload, { isError });
    } catch (error) {
      return createTextResult(
        {
          ok: false,
          error: error.message || 'Failed to reach the headless expressions API.',
        },
        { isError: true }
      );
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Spatial Workbench MCP server running on stdio');
}

async function shutdown(code = 0) {
  try {
    await runtimeManager.close();
  } catch (error) {
    console.error('Error closing headless API runtime:', error);
    code = 1;
  }
  process.exit(code);
}

process.on('SIGINT', () => {
  shutdown(0);
});

process.on('SIGTERM', () => {
  shutdown(0);
});

main().catch(async (error) => {
  console.error('Spatial Workbench MCP server error:', error);
  await shutdown(1);
});
