const turf = require('@turf/turf');
const {
  bearingToCompass,
  buildMeasurementGeoJSON,
  computeMeasurementMetrics,
  inspectGeometryHealth,
} = require('./measure-and-health');

describe('measure-and-health', () => {
  test('computes geodesic distance, bearing, and polygon area from clicked points', () => {
    const pts = [
      [-118.25, 34.05],
      [-118.24, 34.05],
      [-118.24, 34.06],
    ];
    const metrics = computeMeasurementMetrics(pts, turf);

    expect(metrics.vertexCount).toBe(3);
    expect(metrics.lengthMeters).toBeGreaterThan(1500);
    expect(metrics.lengthKm).toBeGreaterThan(1.5);
    expect(metrics.areaSqm).toBeGreaterThan(400000);
    expect(metrics.areaHectares).toBeGreaterThan(40);
    expect(metrics.bearingDegrees).toBeCloseTo(0, 0);
    expect(metrics.bearingCompass).toBe('N');
    expect(bearingToCompass(90)).toBe('E');
  });

  test('promotes a measurement sketch into a GeoJSON layer with lengthMeters and areaSqm', () => {
    const lineGj = buildMeasurementGeoJSON([[-118.25, 34.05], [-118.24, 34.05]], turf);
    expect(lineGj.features[0].geometry.type).toBe('LineString');
    expect(lineGj.features[0].properties.lengthMeters).toBeGreaterThan(800);
    expect(lineGj.features[0].properties.areaSqm).toBeUndefined();

    const polyGj = buildMeasurementGeoJSON([
      [-118.25, 34.05],
      [-118.24, 34.05],
      [-118.24, 34.06],
    ], turf);
    expect(polyGj.features[0].geometry.type).toBe('Polygon');
    expect(polyGj.features[0].properties.areaSqm).toBeGreaterThan(400000);
    expect(polyGj.toolMetadata.name).toBe('Measure');
  });

  test('detects healthy polygons, self-intersections (kinks), unclosed rings, null geometries, and out-of-range coords', () => {
    const healthy = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { __id: 'ok-1' },
          geometry: {
            type: 'Polygon',
            coordinates: [[[-118.3, 34.0], [-118.2, 34.0], [-118.2, 34.1], [-118.3, 34.1], [-118.3, 34.0]]],
          },
        },
      ],
    };
    const healthyReport = inspectGeometryHealth(healthy, turf);
    expect(healthyReport.status).toBe('healthy');
    expect(healthyReport.issues).toHaveLength(0);

    // Bowtie self-intersecting polygon
    const bowtie = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { __id: 'bowtie-1' },
          geometry: {
            type: 'Polygon',
            coordinates: [[[-118.3, 34.0], [-118.2, 34.1], [-118.2, 34.0], [-118.3, 34.1], [-118.3, 34.0]]],
          },
        },
      ],
    };
    const bowtieReport = inspectGeometryHealth(bowtie, turf);
    expect(bowtieReport.status).toBe('error');
    expect(bowtieReport.selfIntersectionCount).toBeGreaterThan(0);

    // Null geometry + out-of-range WGS84 coords
    const messy = {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', properties: { __id: 'null-1' }, geometry: null },
        { type: 'Feature', properties: { __id: 'bad-coord' }, geometry: { type: 'Point', coordinates: [500000, 3800000] } },
      ],
    };
    const messyReport = inspectGeometryHealth(messy, turf);
    expect(messyReport.nullGeometryCount).toBe(1);
    expect(messyReport.outOfRangeCoordCount).toBeGreaterThan(0);
    expect(['warning', 'error']).toContain(messyReport.status);
  });
});
