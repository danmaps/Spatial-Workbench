const turf = require('@turf/turf');
const { runHeadlessTool } = require('../headless-runtime');

global.turf = turf;

describe('VoronoiTool', () => {
  const hubsGeojson = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { id: 'hub-a', name: 'North Depot', tier: 1 }, geometry: { type: 'Point', coordinates: [-118.4, 34.1] } },
      { type: 'Feature', properties: { id: 'hub-b', name: 'East Depot', tier: 2 }, geometry: { type: 'Point', coordinates: [-118.2, 34.05] } },
      { type: 'Feature', properties: { id: 'hub-c', name: 'South Depot', tier: 1 }, geometry: { type: 'Point', coordinates: [-118.35, 33.9] } },
    ],
  };

  const boundaryGeojson = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { name: 'Study Area' },
        geometry: {
          type: 'Polygon',
          coordinates: [[
            [-118.45, 33.85],
            [-118.15, 33.85],
            [-118.15, 34.15],
            [-118.45, 34.15],
            [-118.45, 33.85],
          ]],
        },
      },
    ],
  };

  const demandPointsGeojson = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { customer: 'C1' }, geometry: { type: 'Point', coordinates: [-118.39, 34.09] } },
      { type: 'Feature', properties: { customer: 'C2' }, geometry: { type: 'Point', coordinates: [-118.21, 34.04] } },
    ],
  };

  test('generates Voronoi catchment polygons copying hub properties and computing areaSqm', async () => {
    const res = await runHeadlessTool({
      tool: 'VoronoiTool',
      params: { 'Input Points': 'hubs', 'Bbox Padding (%)': 15 },
      state: {
        layers: [{ id: 'hubs', name: 'Hubs', geojson: hubsGeojson }],
      },
    });

    expect(res.ok).toBe(true);
    expect(res.state.added).toHaveLength(1);
    const added = res.state.added[0].geojson;
    expect(added.features).toHaveLength(3);
    added.features.forEach((feat) => {
      expect(['Polygon', 'MultiPolygon']).toContain(feat.geometry.type);
      expect(typeof feat.properties.hubId).toBe('string');
      expect(typeof feat.properties.areaSqm).toBe('number');
      expect(feat.properties.areaSqm).toBeGreaterThan(0);
      expect(typeof feat.properties.tier).toBe('number');
    });
  });

  test('clips Voronoi catchments to an optional Boundary Layer and enriches Target Points', async () => {
    const res = await runHeadlessTool({
      tool: 'VoronoiTool',
      params: {
        'Input Points': 'hubs',
        'Boundary Layer': 'boundary',
        'Target Points': 'demand',
      },
      state: {
        layers: [
          { id: 'hubs', name: 'Hubs', geojson: hubsGeojson },
          { id: 'boundary', name: 'Study Area', geojson: boundaryGeojson },
          { id: 'demand', name: 'Demand', geojson: demandPointsGeojson },
        ],
      },
    });

    expect(res.ok).toBe(true);
    expect(res.state.added).toHaveLength(2);
    const catchments = res.state.added[0].geojson;
    const enriched = res.state.added[1].geojson;

    expect(catchments.features).toHaveLength(3);
    const boundaryArea = turf.area(boundaryGeojson.features[0]);
    const totalCatchmentArea = catchments.features.reduce((sum, f) => sum + turf.area(f), 0);
    // Sum of clipped Voronoi polygons should closely match the boundary polygon area
    expect(Math.abs(totalCatchmentArea - boundaryArea) / boundaryArea).toBeLessThan(0.02);

    expect(enriched.features).toHaveLength(2);
    const c1 = enriched.features.find((f) => f.properties.customer === 'C1');
    const c2 = enriched.features.find((f) => f.properties.customer === 'C2');
    expect(c1.properties.nearestHubId).toBe('hub-a');
    expect(c2.properties.nearestHubId).toBe('hub-b');
    expect(c1.properties.nearestDistanceMeters).toBeGreaterThan(0);
    expect(c1.properties.nearestDistanceKm).toBeGreaterThan(0);
  });

  test('validates missing or non-point input layers', async () => {
    const res = await runHeadlessTool({
      tool: 'VoronoiTool',
      params: { 'Input Points': 'boundary' },
      state: {
        layers: [{ id: 'boundary', name: 'Study Area', geojson: boundaryGeojson }],
      },
    });

    expect(res.ok).toBe(false);
    expect(res.validation.errors).toContain('Input Points layer has no point features.');
  });
});
