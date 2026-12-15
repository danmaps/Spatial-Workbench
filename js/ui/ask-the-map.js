/**
 * 'Ask the Map' Cmd+K natural-language workflow planner helpers.
 * Compiles plain-English spatial goals into inspectable, editable
 * swb.spatial-expression.v1 recipes (plus optional swb.style.v1 symbology).
 * Pure module (no Leaflet imports) so it can be unit-tested cleanly.
 */

const { validateExpression } = require('../runtime/spatialExpression');

function isEditableTarget(target) {
  if (!target || typeof target !== 'object') return false;
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return false;
}

function shouldOpenAskTheMapShortcut(event) {
  if (!event) return false;
  const key = String(event.key || '').toLowerCase();
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && key === 'k') {
    return true;
  }
  if (!event.metaKey && !event.ctrlKey && !event.altKey && key === '/' && !isEditableTarget(event.target)) {
    return true;
  }
  return false;
}

function extractCleanFieldNames(geojson) {
  const features = geojson?.type === 'FeatureCollection'
    ? (geojson.features || [])
    : (geojson?.type === 'Feature' ? [geojson] : []);
  const fields = new Set();
  features.slice(0, 25).forEach((feature) => {
    Object.keys(feature?.properties || {}).forEach((key) => {
      if (key.startsWith('__') || key === 'toolMetadata' || key === 'toolHistory') return;
      fields.add(key);
    });
  });
  return Array.from(fields).slice(0, 30);
}

function buildWorkspaceCatalogForPlanner({ layers = [], activeLayerId = null, selectedFeatureIds = [] } = {}) {
  const catalogLayers = (Array.isArray(layers) ? layers : []).map((layer) => {
    const geojson = layer?.geojson || (typeof layer?.toGeoJSON === 'function' ? layer.toGeoJSON() : null);
    const featureCount = geojson?.type === 'FeatureCollection'
      ? (geojson.features?.length || 0)
      : (geojson?.type === 'Feature' ? 1 : (layer?.featureCount || 0));
    return {
      id: layer?.id || '',
      name: layer?.label || layer?.name || layer?.id || 'Layer',
      geometryType: layer?.geometryType || layer?.geometry?.type || 'Unknown',
      featureCount,
      fields: Array.isArray(layer?.fields) ? layer.fields : extractCleanFieldNames(geojson),
    };
  });

  return {
    activeLayerId: activeLayerId || catalogLayers[0]?.id || null,
    selectedFeatureCount: Array.isArray(selectedFeatureIds) ? selectedFeatureIds.length : 0,
    layers: catalogLayers,
  };
}

function buildPlannerToolCatalog(specs = []) {
  return (Array.isArray(specs) ? specs : [])
    .filter((spec) => spec && spec.key && spec.headlessSupported !== false)
    .map((spec) => ({
      key: spec.key,
      name: spec.name,
      description: spec.description || '',
      parameters: (Array.isArray(spec.parameters) ? spec.parameters : []).map((p) => ({
        name: p.name,
        type: p.type,
        required: Boolean(p.required),
        ...(Array.isArray(p.choices) && p.choices.length ? { choices: p.choices } : {}),
        ...(p.default !== undefined && p.default !== '' ? { default: p.default } : {}),
      })),
    }));
}

function buildAskTheMapPrompts({ userPrompt, workspaceCatalog, toolCatalog }) {
  const systemPrompt = [
    'You are the Spatial Workbench Workflow Planner.',
    'Convert the user\'s plain-English GIS goal into a valid JSON object matching this exact schema:',
    '{',
    '  "summary": "Short 1-sentence summary of what the workflow does",',
    '  "expression": {',
    '    "schema": "swb.spatial-expression.v1",',
    '    "version": 1,',
    '    "state": { "layers": [] },',
    '    "steps": [',
    '      { "id": "step_1", "tool": "<ToolKey>", "params": { "<ParamName>": "<value>" } }',
    '    ]',
    '  },',
    '  "symbology": null',
    '}',
    'Rules:',
    '1. Use ONLY tool keys and exact parameter names from the provided Tool Catalog.',
    '2. Reference existing workspace layers by their exact layer "id" from the Workspace Catalog.',
    '3. To chain the output layer of an earlier step into a later step, use { "$ref": "<stepId>.state.added[0].id" }.',
    '4. If the user asks to operate on selected features, include "targetScope": "selection" in that step\'s params.',
    '5. If the user asks to style or color the final output layer, set "symbology" to a swb.style.v1 object (mode: "single" | "categorical" | "graduated", field, palette such as "amber-rose" or "cyan-blue", or color). Otherwise set "symbology" to null.',
    '6. Return ONLY valid JSON with no markdown commentary.',
  ].join('\n');

  const composedUserPrompt = [
    `User goal: ${String(userPrompt || '').trim()}`,
    '',
    'Workspace Catalog:',
    JSON.stringify(workspaceCatalog || { layers: [] }, null, 2),
    '',
    'Tool Catalog:',
    JSON.stringify(toolCatalog || [], null, 2),
  ].join('\n');

  return { systemPrompt, userPrompt: composedUserPrompt };
}

function parseAndValidatePlannerResponse(rawResponse, options = {}) {
  if (!rawResponse || typeof rawResponse !== 'object') {
    return { ok: false, error: 'Planner response was empty or not a JSON object.' };
  }

  const rawExpr = rawResponse.expression && typeof rawResponse.expression === 'object'
    ? rawResponse.expression
    : (Array.isArray(rawResponse.steps) ? rawResponse : null);

  if (!rawExpr) {
    return { ok: false, error: 'Planner response did not include an expression with steps.' };
  }

  const normalizedExpression = {
    schema: 'swb.spatial-expression.v1',
    version: rawExpr.version ?? 1,
    state: rawExpr.state && typeof rawExpr.state === 'object' && !Array.isArray(rawExpr.state)
      ? rawExpr.state
      : { layers: [] },
    steps: Array.isArray(rawExpr.steps) ? rawExpr.steps : [],
  };

  try {
    validateExpression(normalizedExpression);
  } catch (error) {
    return { ok: false, error: error.message || 'Generated workflow expression is invalid.' };
  }

  const allowedToolKeys = Array.isArray(options.allowedToolKeys) && options.allowedToolKeys.length
    ? new Set(options.allowedToolKeys)
    : null;

  if (allowedToolKeys) {
    const unknownStep = normalizedExpression.steps.find((step) => !allowedToolKeys.has(step.tool));
    if (unknownStep) {
      return {
        ok: false,
        error: `Planned step "${unknownStep.id}" references unsupported tool "${unknownStep.tool}".`,
      };
    }
  }

  const symbology = rawResponse.symbology && typeof rawResponse.symbology === 'object' && !Array.isArray(rawResponse.symbology)
    ? {
        schema: 'swb.style.v1',
        ...rawResponse.symbology,
      }
    : null;

  return {
    ok: true,
    summary: typeof rawResponse.summary === 'string' && rawResponse.summary.trim()
      ? rawResponse.summary.trim()
      : `${normalizedExpression.steps.length}-step spatial workflow`,
    expression: normalizedExpression,
    symbology,
  };
}

function formatStepPreviewItems(expression) {
  const steps = Array.isArray(expression?.steps) ? expression.steps : [];
  return steps.map((step, index) => {
    const params = step?.params && typeof step.params === 'object' ? step.params : {};
    const refs = [];
    const paramPairs = Object.entries(params).map(([key, value]) => {
      if (value && typeof value === 'object' && typeof value.$ref === 'string') {
        refs.push({ param: key, ref: value.$ref });
        return `${key}: $ref(${value.$ref})`;
      }
      return `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`;
    });

    return {
      index: index + 1,
      id: step.id,
      tool: step.tool,
      paramPairs,
      refs,
    };
  });
}

module.exports = {
  buildAskTheMapPrompts,
  buildPlannerToolCatalog,
  buildWorkspaceCatalogForPlanner,
  formatStepPreviewItems,
  parseAndValidatePlannerResponse,
  shouldOpenAskTheMapShortcut,
};
