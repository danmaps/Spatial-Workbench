/** @jest-environment node */

const {
  SHARE_VERSION,
  encodeWorkspaceShareHash,
  encodeWorkspaceShareHashAsync,
  decodeWorkspaceShareHash,
  decodeWorkspaceShareHashAsync,
  buildShareUrl,
  buildShareUrlAsync,
} = require('./workspace-share');

describe('shareable workspace snapshots (#179)', () => {
  const sampleSnapshot = {
    layers: [
      {
        id: 'sites-1',
        name: 'Study Sites',
        visible: true,
        symbology: { version: 'swb.style.v1', mode: 'categorical', field: 'zone', palette: 'default' },
        geojson: {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: { __id: 'f-1', name: 'Café North', zone: 'north' },
              geometry: { type: 'Point', coordinates: [-118.2437, 34.0522] },
            },
          ],
        },
      },
    ],
    selection: {
      activeLayerId: 'sites-1',
      selectedLayerIds: ['sites-1'],
      selectedFeaturesByLayerId: {},
    },
  };

  test('round-trips viewport, UTF-8 layer data, and swb.style.v1 symbology via #state= hash', () => {
    const built = buildShareUrl({
      baseUrl: 'https://workbench.dannymcvey.com/workbench-gis#old-hash',
      viewport: { lat: 34.052235, lng: -118.243683, zoom: 12, basemap: 'dark_all' },
      snapshot: sampleSnapshot,
    });

    expect(built.ok).toBe(true);
    expect(built.url.startsWith('https://workbench.dannymcvey.com/workbench-gis#state=')).toBe(true);

    const decoded = decodeWorkspaceShareHash(built.hash);
    expect(decoded).toEqual({
      version: SHARE_VERSION,
      viewport: { lat: 34.052235, lng: -118.243683, zoom: 12, basemap: 'dark_all' },
      snapshot: sampleSnapshot,
    });
  });

  test('rejects oversized snapshots cleanly when exceeding maxHashLength', () => {
    const oversized = encodeWorkspaceShareHash(
      { snapshot: sampleSnapshot },
      { maxHashLength: 260 }
    );
    expect(oversized.ok).toBe(false);
    expect(oversized.reason).toBe('too-large');
    expect(oversized.hash).toBeNull();
  });

  test('returns null safely for unrelated, empty, or corrupted hashes', async () => {
    expect(decodeWorkspaceShareHash('')).toBeNull();
    expect(decodeWorkspaceShareHash('#other=123')).toBeNull();
    expect(decodeWorkspaceShareHash('#state=not-valid-base64!!!')).toBeNull();
    expect(await decodeWorkspaceShareHashAsync('#s=not-valid-deflate!!!')).toBeNull();
  });

  test('compresses #s= share URLs dramatically with deflate-raw while keeping legacy #state= compatible', async () => {
    const tenPointsSnapshot = {
      layers: [
        {
          id: 'e1ee1140-e9e2-47ea-b989-db4f9bbee3a8',
          datasetId: '6f0e9096-075a-4695-bad4-779c633421a4',
          name: '',
          visible: true,
          symbology: { version: 'swb.style.v1', mode: 'single', paint: { fillColor: '#38bdf8' } },
          toolMetadata: { name: 'Random Points', params: { 'Points Count': 10 } },
          toolHistory: [{ name: 'Random Points', params: { 'Points Count': 10 } }],
          geojson: {
            type: 'FeatureCollection',
            features: Array.from({ length: 10 }, (_, idx) => ({
              type: 'Feature',
              id: `e1ee1140-e9e2-47ea-b989-db4f9bbee3a8-${idx + 1}`,
              properties: {
                __id: `e1ee1140-e9e2-47ea-b989-db4f9bbee3a8-${idx + 1}`,
                __datasetId: `e1ee1140-e9e2-47ea-b989-db4f9bbee3a8-${idx + 1}`,
              },
              geometry: { type: 'Point', coordinates: [-115.05597712345 - idx * 0.2, 29.64038812345 + idx * 0.5] },
            })),
          },
        },
      ],
      selection: {
        activeLayerId: 'e1ee1140-e9e2-47ea-b989-db4f9bbee3a8',
        selectedLayerIds: ['e1ee1140-e9e2-47ea-b989-db4f9bbee3a8'],
        selectedFeaturesByLayerId: {},
      },
    };

    const legacy = buildShareUrl({
      baseUrl: 'https://workbench.dannymcvey.com/workbench-gis',
      viewport: { lat: 34, lng: -117, zoom: 7, basemap: 'dark_all' },
      snapshot: tenPointsSnapshot,
    });
    const compact = await buildShareUrlAsync({
      baseUrl: 'https://workbench.dannymcvey.com/workbench-gis',
      viewport: { lat: 34, lng: -117, zoom: 7, basemap: 'dark_all' },
      snapshot: tenPointsSnapshot,
    });

    expect(compact.ok).toBe(true);
    expect(compact.hash.startsWith('#s=')).toBe(true);
    expect(compact.length).toBeLessThan(legacy.length / 4);

    const decodedCompact = await decodeWorkspaceShareHashAsync(compact.hash);
    expect(decodedCompact.viewport).toEqual({ lat: 34, lng: -117, zoom: 7, basemap: 'dark_all' });
    expect(decodedCompact.snapshot.layers).toHaveLength(1);
    expect(decodedCompact.snapshot.layers[0].symbology).toEqual(
      expect.objectContaining({ mode: 'single', paint: { fillColor: '#38bdf8' } })
    );
    expect(decodedCompact.snapshot.layers[0].geojson.features).toHaveLength(10);
    expect(decodedCompact.snapshot.layers[0].toolHistory).toEqual([
      { name: 'Random Points', params: { 'Points Count': 10 } },
    ]);

    // Legacy #state= still decodes through decodeWorkspaceShareHashAsync
    const decodedLegacy = await decodeWorkspaceShareHashAsync(legacy.hash);
    expect(decodedLegacy.snapshot.layers[0].geojson.features).toHaveLength(10);
  });
});
