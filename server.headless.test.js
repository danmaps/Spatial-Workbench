const http = require('http');
const fs = require('fs');
const path = require('path');
const turf = require('@turf/turf');

function readFixtureJson(filename) {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'test/fixtures/headless-api', filename), 'utf8'));
}

const sourcePointsGeojson = readFixtureJson('source-points.geojson');
const boundaryPolygonGeojson = readFixtureJson('boundary-polygon.geojson');
const expectedExportSourcePoints = readFixtureJson('expected-export-source-points.geojson');
const expectedConvertedSourcePoints = readFixtureJson('expected-convert-text-to-numeric.geojson');
const expectedGroupedPoints = readFixtureJson('expected-grouped-points.geojson');
const expectedBufferSummary = readFixtureJson('expected-buffer-summary.json');
const turfBufferPolygonWithHoles = readFixtureJson('turf-derived/buffer-polygon-with-holes.geojson');
const expectedTurfBufferPolygonWithHolesSummary = readFixtureJson('turf-derived/expected-buffer-polygon-with-holes-summary.json');
const turfDbscanPointsWithProperties = readFixtureJson('turf-derived/dbscan-points-with-properties.geojson');
const expectedTurfDbscanGroupSummary = readFixtureJson('turf-derived/expected-dbscan-group-summary.json');
const turfPolygonWithHole = readFixtureJson('turf-derived/polygon-with-hole.geojson');

global.turf = turf;
global.L = {
  Polygon: function Polygon() {},
};

// This suite issues more expression runs than the default per-minute budget.
process.env.API_EXPRESSION_RATE_LIMIT_MAX = process.env.API_EXPRESSION_RATE_LIMIT_MAX || '100';
const { app } = require('./server');

function readExampleExpression() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'examples/random-points-buffer-export.swx.json'), 'utf8'));
}

function requestJson(baseUrl, path, options = {}) {
  const url = new URL(path, baseUrl);
  const body = options.body ? JSON.stringify(options.body) : null;

  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: options.method || 'GET',
      headers: {
        ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
        ...(options.headers || {}),
      },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          ok: res.statusCode >= 200 && res.statusCode < 300,
          json: () => JSON.parse(data || '{}'),
        });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function requestText(baseUrl, path, options = {}) {
  const url = new URL(path, baseUrl);

  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: options.method || 'GET',
      headers: options.headers || {},
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          ok: res.statusCode >= 200 && res.statusCode < 300,
          text: data,
          headers: res.headers,
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeToolOutputGeojson(geojson) {
  const normalized = clone(geojson);
  delete normalized.toolMetadata;
  delete normalized.toolHistory;
  if (Array.isArray(normalized.features)) {
    normalized.features = normalized.features.map((feature) => {
      const nextFeature = { ...feature };
      delete nextFeature.toolMetadata;
      if (nextFeature.properties) {
        nextFeature.properties = { ...nextFeature.properties };
        delete nextFeature.properties.toolMetadata;
      }
      return nextFeature;
    });
  }
  return normalized;
}

function summarizeBufferLayer(layer) {
  return {
    name: layer.name,
    geometryType: layer.geometryType,
    featureCount: layer.geojson.features.length,
    featureSummaries: layer.geojson.features.map((feature) => ({
      id: feature.properties.__id,
      name: feature.properties.name,
      geometryType: feature.geometry.type,
    })),
    toolMetadata: {
      name: layer.geojson.toolMetadata.name,
      params: layer.geojson.toolMetadata.params,
      parentLayerId: layer.geojson.toolMetadata.parentLayerId,
    },
  };
}

function summarizeSingleFeatureBufferLayer(layer) {
  const geojson = layer.geojson;
  return {
    name: layer.name,
    type: geojson.type,
    geometryType: geojson.geometry.type,
    ringCount: geojson.geometry.coordinates.length,
    firstRingVertexCount: geojson.geometry.coordinates[0].length,
    properties: geojson.properties,
    toolMetadata: {
      name: geojson.toolMetadata.name,
      parentLayerId: geojson.toolMetadata.parentLayerId,
      params: geojson.toolMetadata.params,
    },
  };
}

function summarizeGroupFeatures(geojson) {
  return {
    featureSummaries: geojson.features.map((feature) => ({
      id: feature.properties.__id,
      markerSymbol: feature.properties['marker-symbol'],
      grouped: feature.properties.grouped,
      groupId: feature.properties.groupId,
      groupStatus: feature.properties.groupStatus,
      groupDbscanRole: feature.properties.groupDbscanRole,
      groupSize: feature.properties.groupSize,
    })),
  };
}

function expectExecutionReceipt(execution) {
  expect(execution).toEqual(expect.objectContaining({
    startedAt: expect.any(String),
    finishedAt: expect.any(String),
    durationMs: expect.any(Number),
    inputLayerIds: expect.any(Array),
    outputLayerIds: expect.any(Array),
    featureCounts: expect.objectContaining({
      input: expect.any(Number),
      output: expect.any(Number),
    }),
  }));
}

const sourcePointLayer = {
  id: 'source-layer',
  name: 'Sample source points',
  geojson: sourcePointsGeojson,
};

const polygonLayer = {
  id: 'polygon-layer',
  name: 'Sample boundary',
  geojson: boundaryPolygonGeojson,
};

describe('/api/run', () => {
  let server;
  let baseUrl;

  beforeAll(async () => {
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  test('GET /api/run returns discovery metadata', async () => {
    const response = await requestJson(baseUrl, '/api/run');
    const data = response.json();

    expect(response.ok).toBe(true);
    expect(data.ok).toBe(true);
    expect(data.method).toBe('POST');
    expect(Array.isArray(data.supportedTools)).toBe(true);
    expect(data.spatial).toEqual(expect.objectContaining({
      crs: 'EPSG:4326',
      coordinateOrder: 'longitude,latitude',
      engine: '@turf/turf',
      measurementModel: 'geodesic/web-oriented',
      precision: 'not-survey-grade',
      warnings: [],
    }));
    expect(data.supportedTools.map((tool) => tool.key)).toEqual(
      expect.arrayContaining(['BufferTool', 'RandomPointsTool', 'ExportTool', 'ConvertTextToNumericTool'])
    );
    expect(data.supportedTools).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'BufferTool', stateMode: 'layers', execution: expect.objectContaining({ inputs: expect.any(Array), outputs: expect.any(Array) }) }),
      expect.objectContaining({ key: 'ConvertTextToNumericTool', stateMode: 'featureCollection' }),
    ]));
    expect(data.requestShape).toEqual(expect.objectContaining({
      tool: 'BufferTool',
      params: expect.any(Object),
      state: expect.any(Object),
    }));
  });

  test('GET /api/state returns request-scoped runtime state metadata', async () => {
    const response = await requestJson(baseUrl, '/api/state');
    const data = response.json();

    expect(response.ok).toBe(true);
    expect(data.ok).toBe(true);
    expect(data.sessionModel).toBe('request-scoped');
    expect(data.headless).toEqual(expect.objectContaining({
      supportedToolCount: expect.any(Number),
      supportedToolKeys: expect.arrayContaining(['BufferTool', 'RandomPointsTool', 'ExportTool']),
    }));
    expect(data.spatial).toEqual(expect.objectContaining({
      crs: 'EPSG:4326',
      coordinateOrder: 'longitude,latitude',
      engine: '@turf/turf',
      measurementModel: 'geodesic/web-oriented',
      precision: 'not-survey-grade',
    }));
    expect(typeof data.uptime).toBe('number');
    expect(data.uptime).toBeGreaterThanOrEqual(0);
    expect(typeof data.rateLimiting).toBe('boolean');
    expect(typeof data.timestamp).toBe('string');
    expect(new Date(data.timestamp).toISOString()).toBe(data.timestamp);
    expect(Array.isArray(data.notes)).toBe(true);
    expect(data.notes.length).toBeGreaterThan(0);
  });

  test('GET /headless-demo serves the browser client shell', async () => {
    const response = await requestText(baseUrl, '/headless-demo');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.text).toContain('Live headless runtime demo');
    expect(response.text).toContain('/public/js/headless-demo-client.js');
  });

  test('GET / serves the landing page shell', async () => {
    const response = await requestText(baseUrl, '/');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.text).toContain('Spatial tools built for agents, scripts, and humans');
    expect(response.text).toContain('/public/js/landing-page.js');
  });

  test('GET /workbench-gis serves the existing GIS app shell', async () => {
    const response = await requestText(baseUrl, '/workbench-gis');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.text).toContain('Spatial Workbench');
    expect(response.text).toContain('public/dist/bundle.js');
  });

  test('POST /api/run buffers sample GeoJSON and returns a known polygon result shape', async () => {
    const response = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'BufferTool',
        params: {
          'Input Layer': 'source-layer',
          Distance: 1,
          Units: 'kilometers',
        },
        state: {
          layers: [sourcePointLayer],
          bbox: [-1, -1, 1, 1],
        },
      },
    });
    const data = response.json();

    expect(response.status).toBe(200);
    expect(data).toEqual(expect.objectContaining({
      ok: true,
      tool: 'BufferTool',
      status: expect.objectContaining({ code: 0, message: 'Buffered layer added to map.' }),
      output: expect.objectContaining({ ok: true, added: expect.any(Array), removed: expect.any(Array) }),
      state: expect.objectContaining({
        added: expect.any(Array),
        removed: [],
        layers: expect.any(Array),
        bbox: [-1, -1, 1, 1],
      }),
      spatial: expect.objectContaining({
        crs: 'EPSG:4326',
        warnings: [],
      }),
      execution: expect.any(Object),
    }));
    expectExecutionReceipt(data.execution);
    expect(data.execution).toEqual(expect.objectContaining({
      inputLayerIds: ['source-layer'],
      outputLayerIds: [data.state.added[0].id],
      featureCounts: { input: sourcePointsGeojson.features.length, output: sourcePointsGeojson.features.length },
    }));
    expect(data.state.added).toHaveLength(1);
    expect(data.state.layers).toHaveLength(2);
    expect(data.state.layers.map((layer) => layer.id)).toEqual(expect.arrayContaining(['source-layer']));
    const bufferLayer = data.state.layers.find((layer) => layer.id === data.state.added[0].id);
    expect(bufferLayer.name).toBe('Buffer');
    expect(bufferLayer.geometryType).toBe('Polygon');
    expect(bufferLayer.geojson).toEqual(expect.objectContaining({
      type: 'FeatureCollection',
      features: expect.arrayContaining([
        expect.objectContaining({
          type: 'Feature',
          geometry: expect.objectContaining({ type: 'Polygon' }),
          properties: expect.objectContaining({
            __id: 'warehouse-a',
            name: 'Warehouse A',
            population_text: '1,234 people',
          }),
        }),
      ]),
      toolMetadata: expect.objectContaining({
        name: 'Buffer',
        params: expect.objectContaining({
          'Input Layer': 'source-layer',
          Distance: 1,
          Units: 'kilometers',
        }),
        parentLayerId: 'source-layer',
      }),
    }));
    expect(bufferLayer.geojson.features).toHaveLength(sourcePointsGeojson.features.length);
    expect(summarizeBufferLayer(bufferLayer)).toEqual(expectedBufferSummary);
  });

  test('POST /api/run buffers a Turf polygon-with-holes fixture through the API', async () => {
    const response = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'BufferTool',
        params: {
          'Input Layer': 'turf-poly-hole',
          Distance: 50,
          Units: 'miles',
        },
        state: {
          layers: [
            {
              id: 'turf-poly-hole',
              name: 'Turf polygon with holes',
              geojson: turfBufferPolygonWithHoles,
            },
          ],
        },
      },
    });
    const data = response.json();

    expect(response.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.status).toEqual(expect.objectContaining({ code: 0, message: 'Buffered layer added to map.' }));
    expectExecutionReceipt(data.execution);
    expect(data.state.added).toHaveLength(1);
    const bufferLayer = data.state.added[0];
    expect(summarizeSingleFeatureBufferLayer(bufferLayer)).toEqual(expect.objectContaining({
      ...expectedTurfBufferPolygonWithHolesSummary,
      properties: expect.objectContaining({
        __id: 'turf-poly-hole',
      }),
    }));
  });

  test('POST /api/run supports RandomPointsTool against request bbox without leaking prior state', async () => {
    const firstResponse = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'RandomPointsTool',
        params: {
          'Points Count': 3,
          'Inside Polygon': false,
        },
        state: {
          bbox: [10, 20, 11, 21],
        },
      },
    });
    const firstData = firstResponse.json();

    expect(firstResponse.status).toBe(200);
    expect(firstData.ok).toBe(true);
    expect(firstData.status).toEqual(expect.objectContaining({ code: 0 }));
    expectExecutionReceipt(firstData.execution);
    expect(firstData.execution).toEqual(expect.objectContaining({
      inputLayerIds: [],
      outputLayerIds: [firstData.state.added[0].id],
      featureCounts: { input: 0, output: 3 },
    }));
    expect(firstData.output).toEqual(expect.objectContaining({ ok: true, added: expect.any(Array), removed: [] }));
    expect(firstData.state.bbox).toEqual([10, 20, 11, 21]);
    expect(firstData.state.added).toHaveLength(1);
    expect(firstData.state.layers).toHaveLength(1);
    expect(firstData.state.layers[0]).toEqual(expect.objectContaining({
      geojson: expect.objectContaining({
        type: 'FeatureCollection',
        features: expect.arrayContaining([
          expect.objectContaining({ geometry: expect.objectContaining({ type: 'Point' }) }),
        ]),
      }),
    }));
    expect(firstData.state.layers[0].geojson.features).toHaveLength(3);

    const secondResponse = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'ExportTool',
        params: {
          Layer: firstData.state.added[0].id,
          Format: 'GeoJSON',
        },
        state: {
          layers: [],
        },
      },
    });
    const secondData = secondResponse.json();

    expect(secondResponse.status).toBe(200);
    expect(secondData.ok).toBe(false);
    expect(secondData.status).toEqual(expect.objectContaining({ code: 2, message: 'No layer selected.' }));
    expectExecutionReceipt(secondData.execution);
    expect(secondData.output).toBe(null);
    expect(secondData.state).toEqual(expect.objectContaining({
      added: [],
      removed: [],
      layers: [],
      bbox: null,
    }));
  });

  test('POST /api/run exports a request-scoped layer as GeoJSON', async () => {
    const response = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'ExportTool',
        params: {
          Layer: 'source-layer',
          Format: 'GeoJSON',
        },
        state: {
          layers: [sourcePointLayer],
        },
      },
    });
    const data = response.json();

    expect(response.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.status).toEqual(expect.objectContaining({ code: 0, message: 'Prepared GeoJSON export.' }));
    expectExecutionReceipt(data.execution);
    expect(data.execution).toEqual(expect.objectContaining({
      inputLayerIds: ['source-layer'],
      outputLayerIds: [],
      featureCounts: { input: sourcePointsGeojson.features.length, output: sourcePointsGeojson.features.length },
    }));
    expect(data.output).toEqual(expect.objectContaining({
      download: expect.objectContaining({
        filename: 'source-layer.geojson',
        mimeType: 'application/json',
        data: expect.any(String),
      }),
    }));
    const exportedGeojson = JSON.parse(data.output.download.data);
    expect(normalizeToolOutputGeojson(exportedGeojson)).toEqual(expectedExportSourcePoints);
    expect(exportedGeojson.toolMetadata).toEqual(expect.objectContaining({
      name: 'Export',
      parentLayerId: 'source-layer',
      params: expect.objectContaining({ Layer: 'source-layer', Format: 'GeoJSON' }),
      target: expect.objectContaining({
        mode: 'layer',
        selectedFeatureIds: [],
        selectedFeatureCount: 0,
        totalFeatureCount: sourcePointsGeojson.features.length,
      }),
      timestamp: expect.any(String),
    }));
    expect(exportedGeojson.toolHistory).toEqual([
      expect.objectContaining({
        name: 'Export',
        parentLayerId: 'source-layer',
        target: expect.objectContaining({ mode: 'layer' }),
      }),
    ]);
    expect(data.state).toEqual(expect.objectContaining({
      added: [],
      removed: [],
      layers: [expect.objectContaining({ id: 'source-layer' })],
      bbox: null,
    }));
  });

  test('POST /api/run returns 400 for unsupported tools', async () => {
    const response = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: { tool: 'AddDataTool', params: {}, state: {} },
    });
    const data = response.json();

    expect(response.status).toBe(400);
    expect(data.ok).toBe(false);
    expect(data.error).toContain('Unsupported headless tool');
    expect(data.details.supportedTools).toEqual(
      expect.arrayContaining(['BufferTool', 'RandomPointsTool', 'ExportTool'])
    );
  });

  test('POST /api/datasets registers and GET /api/datasets/:id materializes owned GeoJSON', async () => {
    const ownerHeaders = { 'x-workbench-owner': 'dataset-owner-a' };
    const registerResponse = await requestJson(baseUrl, '/api/datasets', {
      method: 'POST',
      headers: ownerHeaders,
      body: {
        name: 'Source points dataset',
        geojson: sourcePointsGeojson,
      },
    });
    const registerData = registerResponse.json();

    expect(registerResponse.status).toBe(201);
    expect(registerData).toEqual(expect.objectContaining({
      ok: true,
      dataset: expect.objectContaining({
        datasetRef: expect.stringMatching(/^dataset:\/\//),
      }),
    }));
    const datasetRef = registerData.dataset.datasetRef;
    const datasetId = datasetRef.replace('dataset://', '');

    const materializeResponse = await requestJson(baseUrl, `/api/datasets/${datasetId}?includeData=true`, {
      headers: ownerHeaders,
    });
    const materializeData = materializeResponse.json();

    expect(materializeResponse.status).toBe(200);
    expect(materializeData.dataset.geojson).toEqual(sourcePointsGeojson);

    const deleteResponse = await requestJson(baseUrl, `/api/datasets/${datasetId}`, {
      method: 'DELETE',
      headers: ownerHeaders,
    });
    const deleteData = deleteResponse.json();
    expect(deleteResponse.status).toBe(200);
    expect(deleteData).toEqual(expect.objectContaining({
      ok: true,
      deleted: expect.objectContaining({ datasetRef }),
    }));
  });

  test('POST /api/run chains BufferTool -> ExportTool using dataset handles without resending full GeoJSON', async () => {
    const ownerHeaders = { 'x-workbench-owner': 'dataset-owner-chain' };
    const registerResponse = await requestJson(baseUrl, '/api/datasets', {
      method: 'POST',
      headers: ownerHeaders,
      body: {
        name: 'Source points for handle chain',
        geojson: sourcePointsGeojson,
      },
    });
    const registerData = registerResponse.json();
    const sourceDatasetRef = registerData.dataset.datasetRef;

    const bufferResponse = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      headers: ownerHeaders,
      body: {
        tool: 'BufferTool',
        params: {
          'Input Layer': 'source-layer',
          Distance: 1,
          Units: 'kilometers',
        },
        state: {
          layers: [{ id: 'source-layer', datasetRef: sourceDatasetRef }],
        },
      },
    });
    const bufferData = bufferResponse.json();

    expect(bufferResponse.status).toBe(200);
    expect(bufferData.ok).toBe(true);
    expect(bufferData.execution.datasetHandles.read).toEqual(expect.arrayContaining([sourceDatasetRef]));
    expect(bufferData.execution.datasetHandles.produced).toEqual(expect.arrayContaining([
      expect.objectContaining({
        layerId: bufferData.state.added[0].id,
        datasetRef: expect.stringMatching(/^dataset:\/\//),
      }),
    ]));
    expect(bufferData.state.layers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'source-layer', datasetRef: sourceDatasetRef }),
    ]));
    bufferData.state.layers.forEach((layer) => {
      expect(layer.geojson).toBeUndefined();
      expect(layer.datasetRef).toMatch(/^dataset:\/\//);
    });

    const bufferedLayerId = bufferData.state.added[0].id;
    const exportResponse = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      headers: ownerHeaders,
      body: {
        tool: 'ExportTool',
        params: {
          Layer: bufferedLayerId,
          Format: 'GeoJSON',
        },
        state: bufferData.state,
      },
    });
    const exportData = exportResponse.json();

    expect(exportResponse.status).toBe(200);
    expect(exportData.ok).toBe(true);
    expect(exportData.execution.datasetHandles.read.length).toBeGreaterThan(0);
    const exportedGeojson = JSON.parse(exportData.output.download.data);
    expect(exportedGeojson.type).toBe('FeatureCollection');
    expect(exportedGeojson.features).toHaveLength(sourcePointsGeojson.features.length);
    expect(exportedGeojson.toolMetadata.target).toEqual(expect.objectContaining({
      mode: 'layer',
      selectedFeatureCount: 0,
      totalFeatureCount: sourcePointsGeojson.features.length,
    }));
    expect(exportedGeojson.toolHistory.map((entry) => entry.name)).toEqual([
      'Buffer',
      'Export',
    ]);
  });

  test('dataset handles fail clearly for missing, unauthorized, and expired references', async () => {
    const ownerA = { 'x-workbench-owner': 'dataset-owner-secure-a' };
    const ownerB = { 'x-workbench-owner': 'dataset-owner-secure-b' };
    const registerResponse = await requestJson(baseUrl, '/api/datasets', {
      method: 'POST',
      headers: ownerA,
      body: {
        geojson: sourcePointsGeojson,
        ttlMs: 10,
      },
    });
    const registerData = registerResponse.json();
    const datasetRef = registerData.dataset.datasetRef;

    const unauthorizedResponse = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      headers: ownerB,
      body: {
        tool: 'ExportTool',
        params: { Layer: 'source-layer', Format: 'GeoJSON' },
        state: {
          layers: [{ id: 'source-layer', datasetRef }],
        },
      },
    });
    const unauthorizedData = unauthorizedResponse.json();
    expect(unauthorizedResponse.status).toBe(403);
    expect(unauthorizedData.details).toEqual(expect.objectContaining({ code: 'dataset-access-denied' }));

    await waitMs(25);
    const expiredResponse = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      headers: ownerA,
      body: {
        tool: 'ExportTool',
        params: { Layer: 'source-layer', Format: 'GeoJSON' },
        state: {
          layers: [{ id: 'source-layer', datasetRef }],
        },
      },
    });
    const expiredData = expiredResponse.json();
    expect(expiredResponse.status).toBe(410);
    expect(expiredData.details).toEqual(expect.objectContaining({ code: 'dataset-expired' }));

    const missingResponse = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      headers: ownerA,
      body: {
        tool: 'ExportTool',
        params: { Layer: 'source-layer', Format: 'GeoJSON' },
        state: {
          layers: [{ id: 'source-layer', datasetRef: 'dataset://missing-does-not-exist' }],
        },
      },
    });
    const missingData = missingResponse.json();
    expect(missingResponse.status).toBe(404);
    expect(missingData.details).toEqual(expect.objectContaining({ code: 'dataset-not-found' }));

    const cleanupResponse = await requestJson(baseUrl, '/api/datasets/cleanup', {
      method: 'POST',
    });
    const cleanupData = cleanupResponse.json();
    expect(cleanupResponse.status).toBe(200);
    expect(cleanupData).toEqual(expect.objectContaining({
      ok: true,
      removedCount: expect.any(Number),
      expired: expect.any(Array),
    }));
  });

  test('POST /api/run chains RandomPointsTool to BufferTool to ExportTool using returned state verbatim', async () => {
    const discoveryResponse = await requestJson(baseUrl, '/api/run');
    const discoveryData = discoveryResponse.json();

    expect(discoveryResponse.status).toBe(200);
    expect(discoveryData.supportedTools.map((tool) => tool.key)).toEqual(expect.arrayContaining([
      'RandomPointsTool',
      'BufferTool',
      'ExportTool',
    ]));

    const randomPointsResponse = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'RandomPointsTool',
        params: {
          'Points Count': 4,
          'Inside Polygon': false,
        },
        state: {
          bbox: [10, 20, 11, 21],
        },
      },
    });
    const randomPointsData = randomPointsResponse.json();

    expect(randomPointsResponse.status).toBe(200);
    expect(randomPointsData.ok).toBe(true);
    expectExecutionReceipt(randomPointsData.execution);
    expect(randomPointsData.state.added).toHaveLength(1);
    const randomPointsLayerId = randomPointsData.state.added[0].id;
    const randomPointsLayer = randomPointsData.state.layers.find((layer) => layer.id === randomPointsLayerId);
    expect(randomPointsLayer.geojson.features).toHaveLength(4);

    const bufferResponse = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'BufferTool',
        params: {
          'Input Layer': randomPointsLayerId,
          Distance: 0.5,
          Units: 'kilometers',
        },
        state: randomPointsData.state,
      },
    });
    const bufferData = bufferResponse.json();

    expect(bufferResponse.status).toBe(200);
    expect(bufferData.ok).toBe(true);
    expectExecutionReceipt(bufferData.execution);
    expect(bufferData.execution).toEqual(expect.objectContaining({
      inputLayerIds: [randomPointsLayerId],
      outputLayerIds: [bufferData.state.added[0].id],
      featureCounts: { input: 4, output: 4 },
    }));
    expect(bufferData.state.layers.map((layer) => layer.id)).toEqual(expect.arrayContaining([
      randomPointsLayerId,
      bufferData.state.added[0].id,
    ]));
    expect(bufferData.state.added[0].id).not.toBe(randomPointsLayerId);
    const bufferedLayerId = bufferData.state.added[0].id;
    const bufferedLayer = bufferData.state.layers.find((layer) => layer.id === bufferedLayerId);
    expect(bufferedLayer.geojson.toolMetadata.parentLayerId).toBe(randomPointsLayerId);
    expect(bufferedLayer.geojson.toolHistory.map((entry) => entry.name)).toEqual([
      'Random Points',
      'Buffer',
    ]);
    expect(bufferedLayer.geojson.features).toHaveLength(4);

    const exportResponse = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'ExportTool',
        params: {
          Layer: bufferedLayerId,
          Format: 'GeoJSON',
        },
        state: bufferData.state,
      },
    });
    const exportData = exportResponse.json();

    expect(exportResponse.status).toBe(200);
    expect(exportData.ok).toBe(true);
    expectExecutionReceipt(exportData.execution);
    expect(exportData.execution).toEqual(expect.objectContaining({
      inputLayerIds: [bufferedLayerId],
      outputLayerIds: [],
      featureCounts: { input: 4, output: 4 },
    }));
    const exportedGeojson = JSON.parse(exportData.output.download.data);
    expect(turf.getType(exportedGeojson)).toBe('FeatureCollection');
    expect(exportedGeojson.features).toHaveLength(bufferedLayer.geojson.features.length);
    expect(exportedGeojson.toolMetadata.target).toEqual(expect.objectContaining({
      mode: 'layer',
      selectedFeatureCount: 0,
      totalFeatureCount: bufferedLayer.geojson.features.length,
    }));
    expect(exportedGeojson.toolHistory).toEqual([
      expect.objectContaining({
        name: 'Random Points',
        params: expect.objectContaining({ 'Points Count': 4, 'Inside Polygon': false }),
      }),
      expect.objectContaining({
        name: 'Buffer',
        parentLayerId: randomPointsLayerId,
        params: expect.objectContaining({ 'Input Layer': randomPointsLayerId, Distance: 0.5, Units: 'kilometers' }),
      }),
      expect.objectContaining({
        name: 'Export',
        parentLayerId: bufferedLayerId,
        params: expect.objectContaining({ Layer: bufferedLayerId, Format: 'GeoJSON' }),
        target: expect.objectContaining({
          mode: 'layer',
          selectedFeatureCount: 0,
          totalFeatureCount: 4,
        }),
      }),
    ]);
  });

  test('POST /api/run reports tool validation failures without crashing the API', async () => {
    const scenarios = [
      {
        name: 'BufferTool missing layer and distance',
        body: {
          tool: 'BufferTool',
          params: { Units: 'miles' },
          state: { layers: [] },
        },
        expectedStatus: { code: 2, message: 'No layer selected.' },
      },
      {
        name: 'RandomPointsTool missing bbox/state for bounds mode',
        body: {
          tool: 'RandomPointsTool',
          params: {
            'Points Count': 2,
            'Inside Polygon': false,
          },
          state: {},
        },
        expectedStatus: { code: 2, message: 'Map bounds are unavailable.' },
      },
      {
        name: 'RandomPointsTool missing polygon layer for inside-polygon mode',
        body: {
          tool: 'RandomPointsTool',
          params: {
            'Points Count': 2,
            'Inside Polygon': true,
          },
          state: { layers: [] },
        },
        expectedStatus: { code: 2, message: 'No polygon selected.' },
      },
      {
        name: 'ExportTool missing layer',
        body: {
          tool: 'ExportTool',
          params: { Format: 'GeoJSON' },
          state: { layers: [] },
        },
        expectedStatus: { code: 2, message: 'No layer selected.' },
      },
    ];

    for (const scenario of scenarios) {
      const response = await requestJson(baseUrl, '/api/run', {
        method: 'POST',
        body: scenario.body,
      });
      const data = response.json();

      expect(response.status).toBe(200);
      expect(data.ok).toBe(false);
      expect(data.status).toEqual(expect.objectContaining(scenario.expectedStatus));
      expectExecutionReceipt(data.execution);
      expect(data.validation).toEqual(expect.objectContaining({
        ok: false,
        errors: expect.arrayContaining([scenario.expectedStatus.message]),
      }));
      expect(data.output).toBe(null);
      expect(data.state).toEqual(expect.objectContaining({
        added: [],
        removed: [],
        layers: expect.any(Array),
      }));
    }
  });

  test('POST /api/run rejects reversed-looking coordinates with a structured validation response', async () => {
    const response = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'BufferTool',
        params: {
          'Input Layer': 'source-layer',
          Distance: 1,
          Units: 'kilometers',
        },
        state: {
          layers: [
            {
              id: 'source-layer',
              name: 'Reversed coordinates',
              geojson: {
                type: 'FeatureCollection',
                features: [
                  {
                    type: 'Feature',
                    properties: {},
                    geometry: { type: 'Point', coordinates: [45, 120] },
                  },
                ],
              },
            },
          ],
        },
      },
    });
    const data = response.json();

    expect(response.status).toBe(400);
    expect(data.ok).toBe(false);
    expect(data.error).toBe('Invalid spatial input.');
    expect(data.validation).toEqual(expect.objectContaining({
      ok: false,
      errors: expect.arrayContaining([
        expect.objectContaining({ code: 'coordinate-out-of-range', path: 'state.layers[0].geojson.features[0].geometry.coordinates' }),
      ]),
    }));
    expect(data.spatial.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'coordinates-look-reversed' }),
    ]));
  });

  test('POST /api/run rejects projected-looking coordinates with a structured validation response', async () => {
    const response = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'BufferTool',
        params: {
          'Input Layer': 'source-layer',
          Distance: 1,
          Units: 'kilometers',
        },
        state: {
          layers: [
            {
              id: 'source-layer',
              name: 'Projected coordinates',
              geojson: {
                type: 'FeatureCollection',
                features: [
                  {
                    type: 'Feature',
                    properties: {},
                    geometry: { type: 'Point', coordinates: [2000000, 5000000] },
                  },
                ],
              },
            },
          ],
        },
      },
    });
    const data = response.json();

    expect(response.status).toBe(400);
    expect(data.ok).toBe(false);
    expect(data.validation.ok).toBe(false);
    expect(data.spatial.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'coordinates-look-projected' }),
    ]));
  });

  test('POST /api/run rejects malformed polygon rings with a structured validation response', async () => {
    const response = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'RandomPointsTool',
        params: {
          'Points Count': 1,
          'Inside Polygon': true,
          Polygon: 'bad-polygon',
        },
        state: {
          layers: [
            {
              id: 'bad-polygon',
              name: 'Bad polygon',
              geojson: {
                type: 'Feature',
                properties: {},
                geometry: {
                  type: 'Polygon',
                  coordinates: [[
                    [0, 0],
                    [0, 1],
                    [1, 1],
                    [1, 0],
                  ]],
                },
              },
            },
          ],
        },
      },
    });
    const data = response.json();

    expect(response.status).toBe(400);
    expect(data.ok).toBe(false);
    expect(data.validation.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'polygon-ring-not-closed' }),
    ]));
  });

  test('POST /api/run buffers valid features while surfacing structured spatial warnings for null geometry', async () => {
    const response = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'BufferTool',
        params: {
          'Input Layer': 'source-layer',
          Distance: 1,
          Units: 'kilometers',
        },
        state: {
          layers: [
            {
              id: 'source-layer',
              name: 'Mixed validity points',
              geojson: {
                type: 'FeatureCollection',
                features: [
                  {
                    type: 'Feature',
                    properties: { __id: 'good-point' },
                    geometry: { type: 'Point', coordinates: [-118.25, 34.05] },
                  },
                  {
                    type: 'Feature',
                    properties: { __id: 'empty-point' },
                    geometry: null,
                  },
                ],
              },
            },
          ],
        },
      },
    });
    const data = response.json();

    expect(response.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.status).toEqual(expect.objectContaining({
      code: 0,
      message: 'Buffered 1 feature(s); skipped 1 invalid or empty feature(s).',
    }));
    expect(data.execution).toEqual(expect.objectContaining({
      featureCounts: { input: 2, output: 1 },
    }));
    expect(data.spatial.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'geometry-null', featureId: 'empty-point' }),
      expect.objectContaining({ code: 'geometry-required-by-tool', featureId: 'empty-point' }),
      expect.objectContaining({ code: 'buffer-skipped-features', layerId: 'source-layer' }),
    ]));
    expect(data.state.added[0].geojson.features).toHaveLength(1);
  });

  test('POST /api/run supports RandomPointsTool inside a polygon from request state', async () => {
    const response = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'RandomPointsTool',
        params: {
          'Points Count': 2,
          'Inside Polygon': true,
          Polygon: 'polygon-layer',
        },
        state: {
          layers: [polygonLayer],
        },
      },
    });
    const data = response.json();

    expect(response.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.status).toEqual(expect.objectContaining({ code: 0, message: 'Added 2 point(s).' }));
    expectExecutionReceipt(data.execution);
    expect(data.output).toEqual(expect.objectContaining({ ok: true, added: expect.any(Array), removed: [] }));
    expect(data.state.added).toHaveLength(1);
    expect(data.state.layers).toHaveLength(2);
    const resultLayer = data.state.layers.find((layer) => layer.id === data.state.added[0].id);
    expect(resultLayer).toEqual(expect.objectContaining({
      geojson: expect.objectContaining({
        type: 'FeatureCollection',
        features: expect.arrayContaining([
          expect.objectContaining({ geometry: expect.objectContaining({ type: 'Point' }) }),
        ]),
      }),
    }));
    expect(resultLayer.geojson.features).toHaveLength(2);
    resultLayer.geojson.features.forEach((feature) => {
      expect(turf.booleanPointInPolygon(feature, boundaryPolygonGeojson)).toBe(true);
    });
  });

  test('POST /api/run keeps random points out of a Turf polygon hole', async () => {
    const response = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'RandomPointsTool',
        params: {
          'Points Count': 5,
          'Inside Polygon': true,
          Polygon: 'turf-hole-polygon',
        },
        state: {
          layers: [
            {
              id: 'turf-hole-polygon',
              name: 'Turf polygon with hole',
              geojson: turfPolygonWithHole,
            },
          ],
        },
      },
    });
    const data = response.json();

    expect(response.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.status).toEqual(expect.objectContaining({ code: 0, message: 'Added 5 point(s).' }));
    expectExecutionReceipt(data.execution);
    const resultLayer = data.state.added[0];
    expect(resultLayer.geojson.features).toHaveLength(5);
    resultLayer.geojson.features.forEach((feature) => {
      expect(turf.booleanPointInPolygon(feature, turfPolygonWithHole)).toBe(true);
    });
  });

  test('POST /api/run groups sample GeoJSON and matches the known-good grouped output', async () => {
    const response = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'GroupTool',
        params: {
          Layer: 'source-layer',
          Distance: 5,
          Units: 'kilometers',
        },
        state: {
          layers: [sourcePointLayer],
        },
      },
    });
    const data = response.json();

    expect(response.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.status).toEqual(expect.objectContaining({
      code: 0,
      message: 'Grouped 4 feature(s) into 1 group(s), 1 ungrouped.',
    }));
    expect(data.state.added).toHaveLength(1);
    const resultLayer = data.state.layers.find((layer) => layer.id === data.state.added[0].id);
    expect(resultLayer.name).toBe('Group');
    expect(normalizeToolOutputGeojson(resultLayer.geojson)).toEqual(expectedGroupedPoints);
  });

  test('POST /api/run groups Turf DBSCAN points while preserving source properties', async () => {
    const response = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'GroupTool',
        params: {
          Layer: 'turf-dbscan',
          Distance: 100,
          Units: 'kilometers',
        },
        state: {
          layers: [
            {
              id: 'turf-dbscan',
              name: 'Turf DBSCAN points',
              geojson: turfDbscanPointsWithProperties,
            },
          ],
        },
      },
    });
    const data = response.json();

    expect(response.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.status).toEqual(expect.objectContaining(expectedTurfDbscanGroupSummary.status));
    expect(data.state.added).toHaveLength(1);
    expect(summarizeGroupFeatures(data.state.added[0].geojson)).toEqual({
      featureSummaries: expectedTurfDbscanGroupSummary.featureSummaries,
    });
  });

  test('POST /api/run converts sample GeoJSON attributes and matches the known-good output', async () => {
    const response = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'ConvertTextToNumericTool',
        params: {
          'Input Field Name': 'population_text',
          'Output Field Name': 'population',
          'Overwrite Existing Field': false,
          'Use AI Fallback': false,
        },
        state: {
          featureCollection: sourcePointsGeojson,
        },
      },
    });
    const data = response.json();

    expect(response.status).toBe(200);
    expect(data).toEqual(expect.objectContaining({
      ok: true,
      tool: 'ConvertTextToNumericTool',
      status: expect.objectContaining({ code: 0, message: 'Converted 3 feature(s); 1 failed.' }),
      output: expect.objectContaining({
        ok: true,
        updatedCount: 4,
        convertedCount: 3,
        failedFeatureIds: ['outpost-d'],
      }),
      state: expect.objectContaining({
        featureCollection: expect.objectContaining({
          type: 'FeatureCollection',
        }),
        selection: { featureIds: [] },
      }),
    }));
    expectExecutionReceipt(data.execution);
    expect(data.execution).toEqual(expect.objectContaining({ inputLayerIds: [], outputLayerIds: [], featureCounts: { input: sourcePointsGeojson.features.length, output: sourcePointsGeojson.features.length } }));
    expect(data.output.state).toBeUndefined();
    expect(normalizeToolOutputGeojson(data.state.featureCollection)).toEqual(expectedConvertedSourcePoints);
  });

  test('POST /api/run validates featureCollection tools before execution', async () => {
    const response = await requestJson(baseUrl, '/api/run', {
      method: 'POST',
      body: {
        tool: 'ConvertTextToNumericTool',
        params: {
          'Input Field Name': 'population_text',
          'Output Field Name': '',
          'Use AI Fallback': false,
        },
        state: {
          featureCollection: {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                properties: { __id: 'feature-1', population_text: '1,234 people' },
                geometry: { type: 'Point', coordinates: [0, 0] },
              },
            ],
          },
        },
      },
    });
    const data = response.json();

    expect(response.status).toBe(200);
    expect(data).toEqual(expect.objectContaining({
      ok: false,
      tool: 'ConvertTextToNumericTool',
      status: expect.objectContaining({ code: 2, message: 'Output Field Name is required.' }),
      validation: { ok: false, errors: ['Output Field Name is required.'] },
      output: null,
      state: expect.objectContaining({
        featureCollection: expect.objectContaining({
          features: [
            expect.objectContaining({
              properties: expect.not.objectContaining({ population: expect.anything() }),
            }),
          ],
        }),
      }),
    }));
  });

  test('POST /api/expressions/run executes a RandomPointsTool -> BufferTool -> ExportTool chain in one request', async () => {
    const expression = readExampleExpression();
    const response = await requestJson(baseUrl, '/api/expressions/run', {
      method: 'POST',
      body: { expression },
    });
    const data = response.json();

    expect(response.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.schema).toBe('swb.spatial-expression.v1');
    expect(data.steps.map((step) => [step.id, step.tool, step.ok])).toEqual([
      ['points', 'RandomPointsTool', true],
      ['buffer', 'BufferTool', true],
      ['export', 'ExportTool', true],
    ]);
    data.steps.forEach((step) => {
      expect(step.statusCode).toBe(200);
      expect(step.execution).toEqual(expect.objectContaining({ durationMs: expect.any(Number) }));
      expect(step.state).toBeUndefined();
    });
    const pointsLayerId = data.steps[0].added[0].id;
    const bufferLayerId = data.steps[1].added[0].id;
    expect(data.steps[1].execution.inputLayerIds).toEqual([pointsLayerId]);
    expect(data.steps[2].execution.inputLayerIds).toEqual([bufferLayerId]);
    const exported = JSON.parse(data.steps[2].output.download.data);
    expect(exported.features).toHaveLength(5);
    expect(data.state.layers.map((layer) => layer.id)).toEqual(expect.arrayContaining([pointsLayerId, bufferLayerId]));
    expect(data.execution).toEqual(expect.objectContaining({ stepCount: 3, completedSteps: 3, durationMs: expect.any(Number) }));
  });

  test('POST /api/expressions/run resolves dataset:// handles across steps', async () => {
    const ownerHeaders = { 'x-workbench-owner': 'expression-owner' };
    const registerResponse = await requestJson(baseUrl, '/api/datasets', {
      method: 'POST',
      headers: ownerHeaders,
      body: { name: 'Expression source', geojson: sourcePointsGeojson },
    });
    const sourceDatasetRef = registerResponse.json().dataset.datasetRef;

    const response = await requestJson(baseUrl, '/api/expressions/run', {
      method: 'POST',
      headers: ownerHeaders,
      body: {
        expression: {
          version: 1,
          state: { layers: [{ id: 'source-layer', datasetRef: sourceDatasetRef }] },
          steps: [
            { id: 'buffer', tool: 'BufferTool', params: { 'Input Layer': 'source-layer', Distance: 1, Units: 'kilometers' } },
            { id: 'export', tool: 'ExportTool', params: { Layer: { $ref: 'buffer.state.added[0].id' }, Format: 'GeoJSON' } },
          ],
        },
      },
    });
    const data = response.json();

    expect(response.status).toBe(200);
    expect(data.ok).toBe(true);
    const [bufferStep, exportStep] = data.steps;
    expect(bufferStep.execution.datasetHandles.read).toEqual([sourceDatasetRef]);
    const producedRef = bufferStep.execution.datasetHandles.produced[0].datasetRef;
    expect(producedRef).toMatch(/^dataset:\/\//);
    expect(exportStep.execution.datasetHandles.read).toEqual([producedRef]);
    expect(JSON.parse(exportStep.output.download.data).features).toHaveLength(sourcePointsGeojson.features.length);
    data.state.layers.forEach((layer) => {
      expect(layer.geojson).toBeUndefined();
      expect(layer.datasetRef).toMatch(/^dataset:\/\//);
    });

    const otherOwnerResponse = await requestJson(baseUrl, '/api/expressions/run', {
      method: 'POST',
      headers: { 'x-workbench-owner': 'expression-intruder' },
      body: {
        expression: {
          version: 1,
          state: { layers: [{ id: 'source-layer', datasetRef: sourceDatasetRef }] },
          steps: [{ id: 'buffer', tool: 'BufferTool', params: { 'Input Layer': 'source-layer', Distance: 1, Units: 'kilometers' } }],
        },
      },
    });
    const otherOwnerData = otherOwnerResponse.json();
    expect(otherOwnerResponse.status).toBe(403);
    expect(otherOwnerData).toEqual(expect.objectContaining({ ok: false, failedStep: 'buffer' }));
  });

  test('POST /api/expressions/run rejects invalid expressions and unsupported tools before execution', async () => {
    const missing = await requestJson(baseUrl, '/api/expressions/run', { method: 'POST', body: {} });
    expect(missing.status).toBe(400);
    expect(missing.json()).toEqual(expect.objectContaining({ ok: false, code: 'INVALID_EXPRESSION' }));

    const tooManySteps = await requestJson(baseUrl, '/api/expressions/run', {
      method: 'POST',
      body: {
        expression: {
          version: 1,
          state: {},
          steps: Array.from({ length: 21 }, (_, index) => ({ id: `s${index}`, tool: 'ExportTool', params: {} })),
        },
      },
    });
    expect(tooManySteps.status).toBe(400);
    expect(tooManySteps.json()).toEqual(expect.objectContaining({ code: 'INVALID_EXPRESSION', error: expect.stringMatching(/maximum of 20 steps/) }));

    const unsupported = await requestJson(baseUrl, '/api/expressions/run', {
      method: 'POST',
      body: { expression: { version: 1, state: {}, steps: [{ id: 'nope', tool: 'NotATool', params: {} }] } },
    });
    expect(unsupported.status).toBe(400);
    expect(unsupported.json()).toEqual(expect.objectContaining({ code: 'UNSUPPORTED_TOOL', step: 'nope', tool: 'NotATool' }));

    const forwardRef = await requestJson(baseUrl, '/api/expressions/run', {
      method: 'POST',
      body: {
        expression: {
          version: 1,
          state: { bbox: [-118.5, 33.5, -118.2, 33.8] },
          steps: [{ id: 'buffer', tool: 'BufferTool', params: { 'Input Layer': { $ref: 'later.state.added[0].id' }, Distance: 1 } }],
        },
      },
    });
    expect(forwardRef.status).toBe(400);
    expect(forwardRef.json()).toEqual(expect.objectContaining({ ok: false, code: 'INVALID_EXPRESSION' }));
  });

  test('POST /api/expressions/run applies /api/run guardrails per step and stops at the first failure', async () => {
    const expression = readExampleExpression();
    expression.steps[1].params.Distance = 100000;
    const response = await requestJson(baseUrl, '/api/expressions/run', {
      method: 'POST',
      body: { expression },
    });
    const data = response.json();

    expect(response.status).toBe(422);
    expect(data).toEqual(expect.objectContaining({ ok: false, failedStep: 'buffer', code: 'PARAM_LIMIT' }));
    expect(data.steps.map((step) => [step.id, step.ok])).toEqual([['points', true], ['buffer', false]]);
    expect(data.steps[1]).toEqual(expect.objectContaining({ statusCode: 422, param: 'Distance' }));
    expect(data.execution).toEqual(expect.objectContaining({ stepCount: 3, completedSteps: 1 }));
    expect(data.state.layers).toHaveLength(1);
  });

  test('POST /api/expressions/run reports tool validation failures with HTTP 200 and ok: false', async () => {
    const response = await requestJson(baseUrl, '/api/expressions/run', {
      method: 'POST',
      body: {
        expression: {
          version: 1,
          state: { layers: [] },
          steps: [{ id: 'export', tool: 'ExportTool', params: { Layer: 'missing-layer', Format: 'GeoJSON' } }],
        },
      },
    });
    const data = response.json();

    expect(response.status).toBe(200);
    expect(data).toEqual(expect.objectContaining({ ok: false, failedStep: 'export' }));
    expect(data.steps[0]).toEqual(expect.objectContaining({ ok: false, statusCode: 200 }));
  });
});
