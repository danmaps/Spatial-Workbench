/**
 * Interactive geodesic measurement calculations and layer Geometry Health checks.
 * Kept pure (no Leaflet or DOM imports) so it can be unit-tested in Node/Jest.
 */

const { normalizeSpatialRequest } = require('../spatial');

const COMPASS_POINTS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

function normalizeBearing(deg) {
  if (!Number.isFinite(deg)) return null;
  return Number((((deg % 360) + 360) % 360).toFixed(1));
}

function bearingToCompass(deg) {
  if (!Number.isFinite(deg)) return '';
  const idx = Math.round(((deg % 360) / 45)) % 8;
  return COMPASS_POINTS[idx < 0 ? idx + 8 : idx];
}

function formatDistance(meters) {
  if (!Number.isFinite(meters) || meters <= 0) return '0 m';
  const km = meters / 1000;
  const mi = meters / 1609.344;
  if (meters < 1000) {
    return `${meters.toFixed(1)} m (${mi.toFixed(3)} mi)`;
  }
  return `${km.toFixed(2)} km (${mi.toFixed(2)} mi)`;
}

function formatArea(sqm) {
  if (!Number.isFinite(sqm) || sqm <= 0) return '—';
  const ha = sqm / 10000;
  const acres = sqm / 4046.8564224;
  if (sqm < 10000) {
    return `${Math.round(sqm).toLocaleString()} m² (${acres.toFixed(2)} ac)`;
  }
  return `${ha.toFixed(2)} ha (${acres.toFixed(2)} ac)`;
}

function formatBearing(deg) {
  if (!Number.isFinite(deg)) return '—';
  return `${deg.toFixed(1)}° ${bearingToCompass(deg)}`;
}

function computeMeasurementMetrics(points = [], turfLib = globalThis.turf) {
  const coords = (Array.isArray(points) ? points : [])
    .filter((pt) => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(Number(pt[0])) && Number.isFinite(Number(pt[1])))
    .map((pt) => [Number(pt[0]), Number(pt[1])]);

  if (coords.length < 2 || !turfLib) {
    return {
      vertexCount: coords.length,
      lengthMeters: 0,
      lengthKm: 0,
      lengthMiles: 0,
      areaSqm: 0,
      areaHectares: 0,
      areaAcres: 0,
      bearingDegrees: null,
      bearingCompass: '',
      formattedDistance: formatDistance(0),
      formattedArea: formatArea(0),
      formattedBearing: formatBearing(null),
    };
  }

  let lengthMeters = 0;
  for (let i = 1; i < coords.length; i += 1) {
    const seg = turfLib.distance(
      { type: 'Point', coordinates: coords[i - 1] },
      { type: 'Point', coordinates: coords[i] },
      { units: 'meters' }
    );
    if (Number.isFinite(seg)) lengthMeters += seg;
  }

  const rawBearing = turfLib.bearing(
    { type: 'Point', coordinates: coords[coords.length - 2] },
    { type: 'Point', coordinates: coords[coords.length - 1] }
  );
  const bearingDegrees = normalizeBearing(rawBearing);

  let areaSqm = 0;
  if (coords.length >= 3 && typeof turfLib.area === 'function') {
    const ring = [...coords, coords[0]];
    try {
      const a = turfLib.area({
        type: 'Feature',
        properties: {},
        geometry: { type: 'Polygon', coordinates: [ring] },
      });
      if (Number.isFinite(a) && a > 0) areaSqm = a;
    } catch (_) {
      areaSqm = 0;
    }
  }

  const roundedMeters = Number(lengthMeters.toFixed(2));
  const roundedKm = Number((lengthMeters / 1000).toFixed(4));
  const roundedMiles = Number((lengthMeters / 1609.344).toFixed(4));
  const roundedAreaSqm = Number(areaSqm.toFixed(2));
  const roundedHa = Number((areaSqm / 10000).toFixed(4));
  const roundedAcres = Number((areaSqm / 4046.8564224).toFixed(4));

  return {
    vertexCount: coords.length,
    lengthMeters: roundedMeters,
    lengthKm: roundedKm,
    lengthMiles: roundedMiles,
    areaSqm: roundedAreaSqm,
    areaHectares: roundedHa,
    areaAcres: roundedAcres,
    bearingDegrees,
    bearingCompass: bearingToCompass(bearingDegrees),
    formattedDistance: formatDistance(roundedMeters),
    formattedArea: formatArea(roundedAreaSqm),
    formattedBearing: formatBearing(bearingDegrees),
  };
}

function buildMeasurementGeoJSON(points = [], turfLib = globalThis.turf, options = {}) {
  const coords = (Array.isArray(points) ? points : [])
    .filter((pt) => Array.isArray(pt) && pt.length >= 2)
    .map((pt) => [Number(pt[0]), Number(pt[1])]);

  if (coords.length < 2) return null;

  const metrics = computeMeasurementMetrics(coords, turfLib);
  const asPolygon = options.asPolygon !== undefined ? Boolean(options.asPolygon) : coords.length >= 3;
  const geometry = asPolygon && coords.length >= 3
    ? { type: 'Polygon', coordinates: [[...coords, coords[0]]] }
    : { type: 'LineString', coordinates: coords };

  const label = asPolygon && coords.length >= 3
    ? `Measured Area (${metrics.formattedArea})`
    : `Measured Line (${metrics.formattedDistance})`;

  return {
    type: 'FeatureCollection',
    properties: {
      name: label,
    },
    features: [
      {
        type: 'Feature',
        properties: {
          name: label,
          lengthMeters: metrics.lengthMeters,
          lengthKm: metrics.lengthKm,
          lengthMiles: metrics.lengthMiles,
          ...(asPolygon && coords.length >= 3 ? {
            areaSqm: metrics.areaSqm,
            areaHectares: metrics.areaHectares,
            areaAcres: metrics.areaAcres,
          } : {}),
          bearingDegrees: metrics.bearingDegrees,
          vertexCount: metrics.vertexCount,
        },
        geometry,
      },
    ],
    toolMetadata: {
      name: 'Measure',
      params: {
        geometryType: geometry.type,
        vertexCount: metrics.vertexCount,
      },
      timestamp: new Date().toISOString(),
    },
  };
}

function extractFeaturesForHealth(geojson) {
  if (!geojson || typeof geojson !== 'object') return [];
  if (geojson.type === 'FeatureCollection') return Array.isArray(geojson.features) ? geojson.features : [];
  if (geojson.type === 'Feature') return [geojson];
  if (typeof geojson.type === 'string') return [{ type: 'Feature', properties: {}, geometry: geojson }];
  return [];
}

function inspectGeometryHealth(geojson, turfLib = globalThis.turf) {
  const features = extractFeaturesForHealth(geojson);
  const normalized = normalizeSpatialRequest({
    toolKey: 'GeometryHealthCheck',
    state: {
      layers: [
        {
          id: 'layer',
          geojson: geojson || { type: 'FeatureCollection', features: [] },
        },
      ],
    },
  });
  const validation = {
    errors: normalized?.validation?.errors || [],
    warnings: normalized?.warnings || [],
  };

  const issues = [];
  let selfIntersectionCount = 0;
  let unclosedRingCount = 0;
  let nullGeometryCount = 0;
  let outOfRangeCoordCount = 0;

  (validation.errors || []).forEach((err) => {
    if (
      err.code === 'polygon-ring-not-closed'
      || err.code === 'multipolygon-ring-not-closed'
      || err.code === 'polygon-ring-too-short'
      || err.code === 'multipolygon-ring-too-short'
    ) {
      unclosedRingCount += 1;
    } else if (
      err.code === 'coordinate-not-finite'
      || err.code === 'coordinate-position-invalid'
      || err.code === 'coordinate-out-of-range'
    ) {
      outOfRangeCoordCount += 1;
    }
    issues.push({
      severity: 'error',
      code: err.code || 'geometry-error',
      message: err.message,
      featureId: err.featureId || null,
    });
  });

  (validation.warnings || []).forEach((warn) => {
    if (warn.code === 'geometry-null') {
      nullGeometryCount += 1;
    } else if (
      warn.code === 'coordinate-out-of-range'
      || warn.code === 'coordinates-look-projected'
      || warn.code === 'coordinates-look-reversed'
    ) {
      outOfRangeCoordCount += 1;
    }
    issues.push({
      severity: 'warning',
      code: warn.code || 'geometry-warning',
      message: warn.message,
      featureId: warn.featureId || null,
    });
  });

  if (turfLib && typeof turfLib.kinks === 'function') {
    features.forEach((feature, idx) => {
      const geomType = feature?.geometry?.type;
      if (geomType !== 'Polygon' && geomType !== 'MultiPolygon') return;
      try {
        const kinks = turfLib.kinks(feature);
        const kinkCount = Array.isArray(kinks?.features) ? kinks.features.length : 0;
        if (kinkCount > 0) {
          selfIntersectionCount += kinkCount;
          const fid = feature?.properties?.__id || feature?.id || `feature-${idx + 1}`;
          issues.push({
            severity: 'error',
            code: 'self-intersection',
            message: `Feature "${fid}" has ${kinkCount} self-intersection(s).`,
            featureId: fid,
          });
        }
      } catch (_) {
        // Ignore malformed geometry already captured by validateGeoJSON
      }
    });
  }

  const hasErrors = issues.some((i) => i.severity === 'error');
  const hasWarnings = issues.some((i) => i.severity === 'warning');
  const status = hasErrors ? 'error' : (hasWarnings ? 'warning' : 'healthy');

  return {
    status,
    featureCount: features.length,
    selfIntersectionCount,
    unclosedRingCount,
    nullGeometryCount,
    outOfRangeCoordCount,
    issues,
  };
}

module.exports = {
  bearingToCompass,
  buildMeasurementGeoJSON,
  computeMeasurementMetrics,
  formatArea,
  formatBearing,
  formatDistance,
  inspectGeometryHealth,
  normalizeBearing,
};
