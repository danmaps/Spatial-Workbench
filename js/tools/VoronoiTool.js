const { Tool } = require('../models/Tool');
const { Parameter } = require('../models/Parameter');
const { listLayers, getLayer, getActiveLayerId, applyResult } = require('../state');
const { resolveTargetLayerData } = require('./targeting');
const {
  computeAreaSqm,
  dissolvePolygons,
  featuresFromGeoJSON,
  intersectPolygons,
  targetFeatures,
} = require('./overlay');

function cloneJson(value) {
  return value == null ? null : JSON.parse(JSON.stringify(value));
}

function extractPointFeatures(geojson) {
  const features = featuresFromGeoJSON(geojson);
  const points = [];
  features.forEach((feature) => {
    const geom = feature?.geometry;
    if (!geom) return;
    if (geom.type === 'Point' && Array.isArray(geom.coordinates) && geom.coordinates.length >= 2) {
      points.push(cloneJson(feature));
    } else if (geom.type === 'MultiPoint' && Array.isArray(geom.coordinates)) {
      geom.coordinates.forEach((coord) => {
        if (Array.isArray(coord) && coord.length >= 2) {
          points.push({
            type: 'Feature',
            properties: cloneJson(feature.properties || {}),
            geometry: { type: 'Point', coordinates: coord.slice() },
          });
        }
      });
    }
  });
  return points;
}

function copyCleanProperties(props) {
  const out = {};
  Object.entries(props || {}).forEach(([key, value]) => {
    if (key.startsWith('__') || key === 'toolMetadata' || key === 'toolHistory') return;
    out[key] = cloneJson(value);
  });
  return out;
}

function computePaddedBbox(features, paddingPercent, turfLib) {
  const fc = { type: 'FeatureCollection', features };
  let [minX, minY, maxX, maxY] = turfLib.bbox(fc);
  const dx = maxX - minX;
  const dy = maxY - minY;
  const padRatio = Math.max(0, Number.isFinite(paddingPercent) ? paddingPercent : 10) / 100;
  const padX = dx > 0 ? dx * padRatio : 0.02;
  const padY = dy > 0 ? dy * padRatio : 0.02;
  minX = Math.max(-180, minX - padX);
  maxX = Math.min(180, maxX + padX);
  minY = Math.max(-85, minY - padY);
  maxY = Math.min(85, maxY + padY);
  return [minX, minY, maxX, maxY];
}

function resolveLayerGeoJSON(layerId, context = {}) {
  if (!layerId) return null;
  const lookup = context.getLayer || getLayer;
  if (typeof lookup !== 'function') return null;
  const layer = lookup(layerId);
  if (!layer) return null;
  if (typeof layer.toGeoJSON === 'function') return layer.toGeoJSON();
  return layer.geojson || null;
}

class VoronoiTool extends Tool {
  constructor() {
    super('Voronoi', [
      new Parameter('Input Points', 'Point layer of hubs/seeds to partition into Voronoi catchment polygons', 'dropdown', '', null, null, null, true),
      new Parameter('Boundary Layer', 'Optional polygon layer to clip Voronoi catchments (defaults to padded bounding box)', 'dropdown', '', null, null, null, false),
      new Parameter('Target Points', 'Optional point layer to enrich with nearest hub ID and geodesic distance', 'dropdown', '', null, null, null, false),
      new Parameter('Bbox Padding (%)', 'Padding percentage around point extent when no boundary layer is provided', 'number', 10, 0, 200, null, false),
    ]);
    this.description = 'Generates Voronoi / Thiessen catchment polygons from point hubs (clipped to an optional boundary) and optionally enriches target points with nearest-hub distance';
    this.headlessSupported = true;
    this.execution = {
      stateMode: 'layers',
      inputs: [
        {
          parameter: 'Input Points',
          kind: 'layer',
          geometryTypes: ['Point', 'MultiPoint'],
          cardinality: 'one',
          selectionAware: true,
        },
        {
          parameter: 'Boundary Layer',
          kind: 'layer',
          geometryTypes: ['Polygon', 'MultiPolygon'],
          cardinality: 'zero_or_one',
          selectionAware: false,
        },
        {
          parameter: 'Target Points',
          kind: 'layer',
          geometryTypes: ['Point', 'MultiPoint'],
          cardinality: 'zero_or_one',
          selectionAware: false,
        },
      ],
      outputs: [{ kind: 'layer', operation: 'add', geometryType: 'Polygon' }],
      mutatesState: true,
      producesArtifacts: false,
    };
  }

  async validate(params, context = {}) {
    const target = resolveTargetLayerData(params['Input Points'], context, { targetScope: params?.targetScope });
    const errors = [];

    if (!target.ok || !target.targetGeoJSON) {
      errors.push(
        target.mode === 'selection-empty'
          ? 'No selected features in the chosen point layer.'
          : 'No input point layer selected.'
      );
    } else {
      const points = extractPointFeatures(target.targetGeoJSON);
      if (points.length === 0) {
        errors.push('Input Points layer has no point features.');
      }
    }

    const boundaryLayerId = String(params['Boundary Layer'] || '').trim();
    if (boundaryLayerId) {
      const boundaryGj = resolveLayerGeoJSON(boundaryLayerId, context);
      if (!boundaryGj || !targetFeatures(boundaryGj).length) {
        errors.push('Boundary Layer must contain at least one polygon feature.');
      }
    }

    const targetPointsLayerId = String(params['Target Points'] || '').trim();
    if (targetPointsLayerId) {
      const targetPtsGj = resolveLayerGeoJSON(targetPointsLayerId, context);
      if (!targetPtsGj || !extractPointFeatures(targetPtsGj).length) {
        errors.push('Target Points layer must contain at least one point feature.');
      }
    }

    const rawPad = params['Bbox Padding (%)'];
    if (rawPad !== undefined && rawPad !== '' && rawPad !== null) {
      const pad = Number(rawPad);
      if (!Number.isFinite(pad) || pad < 0 || pad > 200) {
        errors.push('Bbox Padding (%) must be a number between 0 and 200.');
      }
    }

    return this.validationFailure(errors);
  }

  async run(params, context = {}) {
    const target = resolveTargetLayerData(params['Input Points'], context, { targetScope: params?.targetScope });
    const boundaryLayerId = String(params['Boundary Layer'] || '').trim();
    const targetPointsLayerId = String(params['Target Points'] || '').trim();
    const paddingPercent = params['Bbox Padding (%)'] === '' || params['Bbox Padding (%)'] === undefined || params['Bbox Padding (%)'] === null
      ? 10
      : Number(params['Bbox Padding (%)']);
    const turfLib = globalThis.turf;

    if (!target.ok || !target.targetGeoJSON || !turfLib?.voronoi) {
      this.setStatus(2, 'A valid point input layer and Turf.js runtime are required.');
      return;
    }

    const hubPoints = extractPointFeatures(target.targetGeoJSON);
    if (!hubPoints.length) {
      this.setStatus(2, 'Input Points layer has no point features.');
      return;
    }

    // Prepare optional clipping boundary
    let dissolvedBoundary = null;
    if (boundaryLayerId) {
      const boundaryGj = resolveLayerGeoJSON(boundaryLayerId, context);
      const boundaryPolys = boundaryGj ? targetFeatures(boundaryGj) : [];
      if (!boundaryPolys.length) {
        this.setStatus(2, 'Boundary Layer has no polygon features.');
        return;
      }
      dissolvedBoundary = dissolvePolygons(boundaryPolys, turfLib);
    }

    // Compute bbox covering hubs (and boundary if present) so Voronoi covers full study area
    const bboxSources = dissolvedBoundary ? [...hubPoints, dissolvedBoundary] : hubPoints;
    const bbox = computePaddedBbox(bboxSources, paddingPercent, turfLib);

    // Assign stable hubId / hubName to each hub point
    const hubsWithMeta = hubPoints.map((pt, index) => {
      const props = pt.properties || {};
      const hubId = String(props.hubId ?? props.id ?? props.__id ?? `hub-${index + 1}`);
      const hubName = String(props.name ?? props.label ?? hubId);
      return {
        feature: pt,
        hubId,
        hubName,
        cleanProps: copyCleanProperties(props),
      };
    });

    const hubFC = {
      type: 'FeatureCollection',
      features: hubsWithMeta.map((h) => ({
        ...h.feature,
        properties: {
          ...h.cleanProps,
          hubId: h.hubId,
          hubName: h.hubName,
        },
      })),
    };

    let rawCells = [];
    if (hubsWithMeta.length === 1) {
      // Single hub: catchment is the entire bbox polygon (clipped to boundary if provided)
      const poly = turfLib.bboxPolygon(bbox);
      rawCells = [poly];
    } else {
      const voronoiFC = turfLib.voronoi(hubFC, { bbox });
      rawCells = Array.isArray(voronoiFC?.features) ? voronoiFC.features : [];
    }

    const catchmentFeatures = [];
    rawCells.forEach((cell, index) => {
      if (!cell || !cell.geometry) return;
      const hub = hubsWithMeta[index];
      if (!hub) return;

      let finalGeomFeature = cloneJson(cell);
      if (dissolvedBoundary) {
        const clipped = intersectPolygons(finalGeomFeature, dissolvedBoundary, turfLib);
        if (!clipped || !clipped.geometry) return;
        finalGeomFeature = cloneJson(clipped);
      }

      const areaSqm = computeAreaSqm(finalGeomFeature, turfLib);
      finalGeomFeature.properties = {
        ...hub.cleanProps,
        hubId: hub.hubId,
        hubName: hub.hubName,
        name: hub.cleanProps.name ? `${hub.cleanProps.name} catchment` : `Catchment ${hub.hubId}`,
        areaSqm,
      };
      catchmentFeatures.push(finalGeomFeature);
    });

    if (!catchmentFeatures.length) {
      this.setStatus(2, 'Voronoi produced no valid catchment polygons.');
      return;
    }

    const voronoiSummary = {
      inputLayerId: target.layerId,
      boundaryLayerId: boundaryLayerId || null,
      targetPointsLayerId: targetPointsLayerId || null,
      hubCount: hubsWithMeta.length,
      catchmentCount: catchmentFeatures.length,
      bbox,
    };

    const catchmentsGeoJSON = {
      type: 'FeatureCollection',
      features: catchmentFeatures,
      toolMetadata: {
        name: this.name,
        params: {
          ...params,
          'Input Points': target.layerId,
          'Boundary Layer': boundaryLayerId,
          'Target Points': targetPointsLayerId,
          'Bbox Padding (%)': paddingPercent,
        },
        parentLayerId: target.layerId,
        target: {
          mode: target.mode,
          selectedFeatureIds: target.selectedFeatureIds,
          selectedFeatureCount: target.selectedFeatureCount,
          totalFeatureCount: target.totalFeatureCount,
        },
        voronoiSummary,
        timestamp: new Date().toISOString(),
      },
    };

    const additions = [catchmentsGeoJSON];
    let enrichedTargetCount = 0;

    if (targetPointsLayerId) {
      const targetPtsGj = resolveLayerGeoJSON(targetPointsLayerId, context);
      const targetPts = targetPtsGj ? extractPointFeatures(targetPtsGj) : [];
      if (targetPts.length) {
        const enrichedFeatures = targetPts.map((pt) => {
          const nearest = turfLib.nearestPoint(pt, hubFC);
          const distMeters = nearest
            ? turfLib.distance(pt, nearest, { units: 'meters' })
            : null;
          const roundedMeters = distMeters != null && Number.isFinite(distMeters)
            ? Number(distMeters.toFixed(2))
            : null;
          const roundedKm = distMeters != null && Number.isFinite(distMeters)
            ? Number((distMeters / 1000).toFixed(4))
            : null;

          return {
            type: 'Feature',
            geometry: cloneJson(pt.geometry),
            properties: {
              ...copyCleanProperties(pt.properties),
              nearestHubId: nearest?.properties?.hubId ?? null,
              nearestHubName: nearest?.properties?.hubName ?? null,
              nearestDistanceMeters: roundedMeters,
              nearestDistanceKm: roundedKm,
            },
          };
        });
        enrichedTargetCount = enrichedFeatures.length;
        voronoiSummary.enrichedTargetCount = enrichedTargetCount;

        additions.push({
          type: 'FeatureCollection',
          features: enrichedFeatures,
          properties: {
            name: `Nearest Hub (${targetPointsLayerId})`,
          },
          toolMetadata: {
            name: 'Voronoi Nearest-Neighbor',
            params: {
              'Input Points': target.layerId,
              'Target Points': targetPointsLayerId,
            },
            parentLayerId: targetPointsLayerId,
            voronoiSummary,
            timestamp: new Date().toISOString(),
          },
        });
      }
    }

    const result = (context.applyResult || applyResult)({
      addGeojson: additions.length === 1 ? additions[0] : additions,
    });
    if (!result?.ok) {
      this.setStatus(2, 'Failed to add Voronoi layer(s) to map.');
      return;
    }

    const statusMsg = enrichedTargetCount > 0
      ? `Generated ${catchmentFeatures.length} Voronoi catchment(s) and enriched ${enrichedTargetCount} target point(s).`
      : `Generated ${catchmentFeatures.length} Voronoi catchment polygon(s).`;
    this.setStatus(0, statusMsg);

    return {
      ...result,
      catchmentCount: catchmentFeatures.length,
      enrichedTargetCount,
      voronoiSummary,
    };
  }

  renderUI(paramValues = {}) {
    super.renderUI(paramValues);
    const layers = listLayers();
    const active = typeof getActiveLayerId === 'function' ? getActiveLayerId() : null;

    const inputSelect = document.getElementById('param-Input Points');
    if (inputSelect) {
      inputSelect.innerHTML = '';
      const preferred = paramValues['Input Points'] || active || layers[0]?.id || null;
      layers.forEach((layer) => {
        const option = document.createElement('option');
        option.value = layer.id;
        option.text = layer.label;
        option.selected = layer.id === preferred;
        inputSelect.appendChild(option);
      });
    }

    const populateOptionalSelect = (elementId, paramKey, emptyLabel) => {
      const sel = document.getElementById(elementId);
      if (!sel) return;
      sel.innerHTML = '';
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.text = emptyLabel;
      const preferred = paramValues[paramKey] || '';
      noneOpt.selected = preferred === '';
      sel.appendChild(noneOpt);
      layers.forEach((layer) => {
        const option = document.createElement('option');
        option.value = layer.id;
        option.text = layer.label;
        option.selected = layer.id === preferred;
        sel.appendChild(option);
      });
    };

    populateOptionalSelect('param-Boundary Layer', 'Boundary Layer', 'None (use padded bounding box)');
    populateOptionalSelect('param-Target Points', 'Target Points', 'None (skip nearest-neighbor enrichment)');
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { VoronoiTool };
} else {
  window.VoronoiTool = VoronoiTool;
}
