const {
  SHARE_VERSION,
  encodeWorkspaceShareHash,
  decodeWorkspaceShareHash,
  buildShareUrl,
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

  test('returns null safely for unrelated, empty, or corrupted hashes', () => {
    expect(decodeWorkspaceShareHash('')).toBeNull();
    expect(decodeWorkspaceShareHash('#other=123')).toBeNull();
    expect(decodeWorkspaceShareHash('#state=not-valid-base64!!!')).toBeNull();
  });
});
