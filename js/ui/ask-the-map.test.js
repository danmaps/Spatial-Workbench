const toolSpecs = require('../tools/specs.json');
const {
  buildAskTheMapPrompts,
  buildPlannerToolCatalog,
  buildWorkspaceCatalogForPlanner,
  formatStepPreviewItems,
  parseAndValidatePlannerResponse,
  shouldOpenAskTheMapShortcut,
} = require('./ask-the-map');

describe('ask-the-map Cmd+K workflow planner', () => {
  test('detects Cmd+K, Ctrl+K, and non-input "/" keyboard shortcuts', () => {
    expect(shouldOpenAskTheMapShortcut({ key: 'k', metaKey: true })).toBe(true);
    expect(shouldOpenAskTheMapShortcut({ key: 'K', ctrlKey: true })).toBe(true);
    expect(shouldOpenAskTheMapShortcut({ key: '/', target: { tagName: 'BODY' } })).toBe(true);
    expect(shouldOpenAskTheMapShortcut({ key: '/', target: { tagName: 'INPUT' } })).toBe(false);
    expect(shouldOpenAskTheMapShortcut({ key: 'k', metaKey: true, shiftKey: true })).toBe(false);
  });

  test('builds workspace and tool catalogs and prompts', () => {
    const workspaceCatalog = buildWorkspaceCatalogForPlanner({
      activeLayerId: 'sites-1',
      selectedFeatureIds: ['sites-1:0'],
      layers: [
        {
          id: 'sites-1',
          label: 'Study Sites',
          geometryType: 'Point',
          geojson: {
            type: 'FeatureCollection',
            features: [
              { type: 'Feature', properties: { __id: 'f1', zone: 'North', areaSqm: 1200 }, geometry: { type: 'Point', coordinates: [-118.2, 34.0] } },
            ],
          },
        },
      ],
    });

    expect(workspaceCatalog.activeLayerId).toBe('sites-1');
    expect(workspaceCatalog.selectedFeatureCount).toBe(1);
    expect(workspaceCatalog.layers[0].fields).toEqual(['zone', 'areaSqm']);

    const toolCatalog = buildPlannerToolCatalog(toolSpecs);
    expect(toolCatalog.some((t) => t.key === 'BufferTool')).toBe(true);
    expect(toolCatalog.some((t) => t.key === 'VoronoiTool')).toBe(true);

    const prompts = buildAskTheMapPrompts({
      userPrompt: 'buffer selected sites by 300m and dissolve by zone',
      workspaceCatalog,
      toolCatalog,
    });
    expect(prompts.systemPrompt).toContain('swb.spatial-expression.v1');
    expect(prompts.userPrompt).toContain('sites-1');
    expect(prompts.userPrompt).toContain('BufferTool');
  });

  test('validates planned recipes with $ref links and rejects unknown tools', () => {
    const valid = parseAndValidatePlannerResponse({
      summary: 'Buffer sites by 300m then dissolve by zone',
      expression: {
        schema: 'swb.spatial-expression.v1',
        version: 1,
        state: { layers: [] },
        steps: [
          { id: 'step_1', tool: 'BufferTool', params: { 'Input Layer': 'sites-1', Distance: 300, Units: 'meters', targetScope: 'selection' } },
          { id: 'step_2', tool: 'DissolveTool', params: { 'Input Layer': { $ref: 'step_1.state.added[0].id' }, 'Dissolve Field': 'zone' } },
        ],
      },
      symbology: { mode: 'graduated', field: 'areaSqm', palette: 'amber-rose' },
    }, { allowedToolKeys: ['BufferTool', 'DissolveTool'] });

    expect(valid.ok).toBe(true);
    expect(valid.expression.steps).toHaveLength(2);
    expect(valid.symbology.schema).toBe('swb.style.v1');

    const preview = formatStepPreviewItems(valid.expression);
    expect(preview[1].refs).toEqual([{ param: 'Input Layer', ref: 'step_1.state.added[0].id' }]);

    const badTool = parseAndValidatePlannerResponse({
      expression: {
        version: 1,
        state: {},
        steps: [{ id: 'step_1', tool: 'ImaginaryTool', params: {} }],
      },
    }, { allowedToolKeys: ['BufferTool'] });
    expect(badTool.ok).toBe(false);
    expect(badTool.error).toContain('ImaginaryTool');
  });
});
