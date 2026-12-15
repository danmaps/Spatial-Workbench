const {
  createVectorBasemapLayer,
  getVectorBasemapSpec,
  isVectorBasemap,
  resetVectorBasemapLoaderForTests,
} = require('./vector-basemap');
const {
  BASEMAP_OPTIONS,
  getWorkspacePreferences,
  saveWorkspacePreferences,
  clearWorkspacePreferences,
} = require('./ai-settings');

describe('vector-basemap (OpenFreeMap + MapLibre GL Leaflet)', () => {
  beforeEach(() => {
    resetVectorBasemapLoaderForTests();
    clearWorkspacePreferences();
  });

  test('recognizes OpenFreeMap vector basemaps and exposes them in BASEMAP_OPTIONS', () => {
    expect(isVectorBasemap('openfreemap_liberty')).toBe(true);
    expect(isVectorBasemap('openfreemap_positron')).toBe(true);
    expect(isVectorBasemap('openfreemap_bright')).toBe(true);
    expect(isVectorBasemap('dark_all')).toBe(false);
    expect(isVectorBasemap('osm')).toBe(false);

    expect(getVectorBasemapSpec('openfreemap_liberty').styleUrl).toBe('https://tiles.openfreemap.org/styles/liberty');
    expect(BASEMAP_OPTIONS.some((opt) => opt.id === 'openfreemap_liberty')).toBe(true);
    expect(BASEMAP_OPTIONS.some((opt) => opt.id === 'openfreemap_positron')).toBe(true);
  });

  test('persists OpenFreeMap basemap selection in localStorage and swb_prefs cookie', () => {
    const saved = saveWorkspacePreferences({ basemap: 'openfreemap_liberty' });
    expect(saved.basemap).toBe('openfreemap_liberty');
    expect(getWorkspacePreferences().basemap).toBe('openfreemap_liberty');
    expect(document.cookie).toContain('openfreemap_liberty');
  });

  test('creates a tilePane MapLibre GL layer when WebGL and plugin are available', async () => {
    const fakeLayer = { addTo: jest.fn() };
    const maplibreGL = jest.fn(() => fakeLayer);
    const layer = await createVectorBasemapLayer('openfreemap_positron', {
      L: { maplibreGL },
      isWebGLSupported: () => true,
      ensureLoaded: async () => true,
    });

    expect(layer).toBe(fakeLayer);
    expect(maplibreGL).toHaveBeenCalledWith(expect.objectContaining({
      style: 'https://tiles.openfreemap.org/styles/positron',
      interactive: false,
      pane: 'tilePane',
    }));
  });

  test('returns null for graceful raster fallback when WebGL is unavailable', async () => {
    const maplibreGL = jest.fn();
    const layer = await createVectorBasemapLayer('openfreemap_liberty', {
      L: { maplibreGL },
      isWebGLSupported: () => false,
      ensureLoaded: async () => true,
    });

    expect(layer).toBeNull();
    expect(maplibreGL).not.toHaveBeenCalled();
  });
});
