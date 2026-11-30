const SHARE_VERSION = 'swb.workspace-share.v1';
const SHARE_HASH_PREFIX = '#state=';
const COMPACT_HASH_PREFIX = '#s=';
const DEFAULT_MAX_HASH_LENGTH = 24000;

function bytesToBase64Url(bytes) {
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return Buffer.from(bytes)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(encoded) {
  const normalized = String(encoded || '').replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);

  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return new Uint8Array(Buffer.from(padded, 'base64'));
  }
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeBase64Url(text) {
  if (typeof TextEncoder !== 'undefined') {
    return bytesToBase64Url(new TextEncoder().encode(text));
  }
  const utf8 = unescape(encodeURIComponent(text));
  return btoa(utf8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeBase64Url(encoded) {
  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder().decode(base64UrlToBytes(encoded));
  }
  const normalized = String(encoded || '').replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  return decodeURIComponent(escape(atob(normalized + '='.repeat(padLen))));
}

async function readAllStreamBytes(readable) {
  const reader = readable.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  chunks.forEach((chunk) => {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  });
  return merged;
}

async function compressDeflateRaw(text) {
  const inputBytes = new TextEncoder().encode(text);
  if (typeof CompressionStream === 'function') {
    const stream = new CompressionStream('deflate-raw');
    const writer = stream.writable.getWriter();
    const [, compressed] = await Promise.all([
      writer.write(inputBytes).then(() => writer.close()),
      readAllStreamBytes(stream.readable),
    ]);
    return compressed;
  }
  return null;
}

async function decompressDeflateRaw(bytes) {
  if (typeof DecompressionStream === 'function') {
    const stream = new DecompressionStream('deflate-raw');
    const writer = stream.writable.getWriter();
    const [, decompressed] = await Promise.all([
      writer.write(bytes).then(() => writer.close()),
      readAllStreamBytes(stream.readable),
    ]);
    return new TextDecoder().decode(decompressed);
  }
  return null;
}

function normalizeViewport(viewport = null) {
  if (!viewport || typeof viewport !== 'object') return null;
  const lat = Number(viewport.lat);
  const lng = Number(viewport.lng);
  const zoom = Number(viewport.zoom);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(zoom)) return null;
  return {
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
    zoom: Math.round(zoom),
    ...(typeof viewport.basemap === 'string' && viewport.basemap.trim()
      ? { basemap: viewport.basemap.trim() }
      : {}),
  };
}

function roundCoords(coords) {
  if (!Array.isArray(coords)) return coords;
  if (typeof coords[0] === 'number') {
    return coords.map((n) => (Number.isFinite(n) ? Number(n.toFixed(6)) : n));
  }
  return coords.map(roundCoords);
}

function slimGeojson(geojson, layerId) {
  if (!geojson || typeof geojson !== 'object') return geojson;
  const slimFeature = (feature, index) => {
    if (!feature || typeof feature !== 'object') return feature;
    const autoId = layerId ? `${layerId}-${index + 1}` : null;
    const rawProps = feature.properties && typeof feature.properties === 'object' ? feature.properties : {};
    const props = {};
    Object.entries(rawProps).forEach(([key, val]) => {
      if (key === '__datasetId') return;
      if (key === '__id' && autoId && val === autoId) return;
      props[key] = val;
    });
    const out = {
      type: 'Feature',
      geometry: feature.geometry
        ? {
            ...feature.geometry,
            ...(Array.isArray(feature.geometry.coordinates)
              ? { coordinates: roundCoords(feature.geometry.coordinates) }
              : {}),
          }
        : null,
      properties: props,
    };
    if (feature.id !== undefined && feature.id !== null && feature.id !== autoId) {
      out.id = feature.id;
    }
    return out;
  };

  if (geojson.type === 'FeatureCollection' && Array.isArray(geojson.features)) {
    return {
      type: 'FeatureCollection',
      features: geojson.features.map(slimFeature),
    };
  }
  if (geojson.type === 'Feature') {
    return slimFeature(geojson, 0);
  }
  return geojson;
}

function slimPayload(input = {}) {
  const vp = normalizeViewport(input.viewport);
  const snapshot = input.snapshot && typeof input.snapshot === 'object'
    ? input.snapshot
    : { layers: [], selection: {} };
  const rawLayers = Array.isArray(snapshot.layers) ? snapshot.layers : [];

  const layers = rawLayers.map((layer) => {
    const out = {
      id: layer.id,
      g: slimGeojson(layer.geojson, layer.id),
    };
    if (layer.name) out.n = layer.name;
    if (layer.visible === false) out.v = 0;
    if (layer.symbology) out.s = layer.symbology;
    if (layer.toolMetadata) out.m = layer.toolMetadata;
    if (Array.isArray(layer.toolHistory) && layer.toolHistory.length) {
      const sameAsMeta = layer.toolHistory.length === 1
        && layer.toolMetadata
        && JSON.stringify(layer.toolHistory[0]) === JSON.stringify(layer.toolMetadata);
      if (!sameAsMeta) out.h = layer.toolHistory;
    }
    return out;
  });

  const compact = { v: 2, l: layers };
  if (vp) {
    compact.vp = vp.basemap ? [vp.lat, vp.lng, vp.zoom, vp.basemap] : [vp.lat, vp.lng, vp.zoom];
  }
  const sel = snapshot.selection;
  if (sel && typeof sel === 'object') {
    const hasFeatSel = sel.selectedFeaturesByLayerId && Object.keys(sel.selectedFeaturesByLayerId).length > 0;
    if (sel.activeLayerId || hasFeatSel) {
      compact.sel = {
        ...(sel.activeLayerId ? { a: sel.activeLayerId } : {}),
        ...(hasFeatSel ? { f: sel.selectedFeaturesByLayerId } : {}),
      };
    }
  }
  return compact;
}

function expandPayload(compact) {
  if (!compact || typeof compact !== 'object' || compact.v !== 2 || !Array.isArray(compact.l)) {
    return null;
  }
  const vpArr = Array.isArray(compact.vp) ? compact.vp : null;
  const viewport = vpArr
    ? normalizeViewport({
        lat: vpArr[0],
        lng: vpArr[1],
        zoom: vpArr[2],
        ...(vpArr[3] ? { basemap: vpArr[3] } : {}),
      })
    : null;

  const layers = compact.l.map((item) => {
    const layer = {
      id: item.id,
      name: item.n || '',
      visible: item.v !== 0,
      geojson: item.g,
    };
    if (item.s) layer.symbology = item.s;
    if (item.m) layer.toolMetadata = item.m;
    if (Array.isArray(item.h)) layer.toolHistory = item.h;
    else if (item.m) layer.toolHistory = [item.m];
    return layer;
  });

  const activeLayerId = compact.sel?.a || null;
  const selectedFeaturesByLayerId = compact.sel?.f || {};
  return {
    version: SHARE_VERSION,
    viewport,
    snapshot: {
      layers,
      selection: {
        activeLayerId,
        selectedLayerIds: activeLayerId ? [activeLayerId] : [],
        selectedFeaturesByLayerId,
      },
    },
  };
}

function encodeWorkspaceShareHash(input = {}, options = {}) {
  const maxHashLength = Math.max(256, Number(options.maxHashLength) || DEFAULT_MAX_HASH_LENGTH);
  const payload = {
    version: SHARE_VERSION,
    ...(normalizeViewport(input.viewport) ? { viewport: normalizeViewport(input.viewport) } : {}),
    snapshot: input.snapshot && typeof input.snapshot === 'object'
      ? input.snapshot
      : { layers: [], selection: {} },
  };

  const hash = `${SHARE_HASH_PREFIX}${encodeBase64Url(JSON.stringify(payload))}`;
  if (hash.length > maxHashLength) {
    return {
      ok: false,
      reason: 'too-large',
      length: hash.length,
      maxHashLength,
      hash: null,
    };
  }

  return {
    ok: true,
    hash,
    length: hash.length,
    maxHashLength,
  };
}

async function encodeWorkspaceShareHashAsync(input = {}, options = {}) {
  const maxHashLength = Math.max(256, Number(options.maxHashLength) || DEFAULT_MAX_HASH_LENGTH);
  const slimJson = JSON.stringify(slimPayload(input));

  try {
    const compressed = await compressDeflateRaw(slimJson);
    if (compressed) {
      const hash = `${COMPACT_HASH_PREFIX}${bytesToBase64Url(compressed)}`;
      if (hash.length > maxHashLength) {
        return {
          ok: false,
          reason: 'too-large',
          length: hash.length,
          maxHashLength,
          hash: null,
        };
      }
      return {
        ok: true,
        compressed: true,
        hash,
        length: hash.length,
        maxHashLength,
      };
    }
  } catch (_) {
    // Fall back to uncompressed v1 encoding below
  }

  return encodeWorkspaceShareHash(input, options);
}

function decodeWorkspaceShareHash(rawHash) {
  if (typeof rawHash !== 'string' || !rawHash.trim()) return null;
  const trimmed = rawHash.trim();
  const prefix = trimmed.startsWith(SHARE_HASH_PREFIX)
    ? SHARE_HASH_PREFIX
    : (trimmed.startsWith('state=') ? 'state=' : null);
  if (!prefix) return null;

  const encoded = trimmed.slice(prefix.length).trim();
  if (!encoded) return null;

  try {
    const parsed = JSON.parse(decodeBase64Url(encoded));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.version !== SHARE_VERSION) return null;
    if (!parsed.snapshot || typeof parsed.snapshot !== 'object' || !Array.isArray(parsed.snapshot.layers)) {
      return null;
    }
    return {
      version: SHARE_VERSION,
      viewport: normalizeViewport(parsed.viewport),
      snapshot: parsed.snapshot,
    };
  } catch (_) {
    return null;
  }
}

async function decodeWorkspaceShareHashAsync(rawHash) {
  if (typeof rawHash !== 'string' || !rawHash.trim()) return null;
  const trimmed = rawHash.trim();

  const compactPrefix = trimmed.startsWith(COMPACT_HASH_PREFIX)
    ? COMPACT_HASH_PREFIX
    : (trimmed.startsWith('s=') ? 's=' : null);

  if (compactPrefix) {
    const encoded = trimmed.slice(compactPrefix.length).trim();
    if (!encoded) return null;
    try {
      const bytes = base64UrlToBytes(encoded);
      const jsonText = await decompressDeflateRaw(bytes);
      if (!jsonText) return null;
      return expandPayload(JSON.parse(jsonText));
    } catch (_) {
      return null;
    }
  }

  return decodeWorkspaceShareHash(trimmed);
}

function buildShareUrl({ baseUrl = '', viewport = null, snapshot = null, maxHashLength = DEFAULT_MAX_HASH_LENGTH } = {}) {
  const encoded = encodeWorkspaceShareHash({ viewport, snapshot }, { maxHashLength });
  if (!encoded.ok) return encoded;
  const cleanBase = String(baseUrl || '').split('#')[0];
  return {
    ...encoded,
    url: `${cleanBase}${encoded.hash}`,
  };
}

async function buildShareUrlAsync({ baseUrl = '', viewport = null, snapshot = null, maxHashLength = DEFAULT_MAX_HASH_LENGTH } = {}) {
  const encoded = await encodeWorkspaceShareHashAsync({ viewport, snapshot }, { maxHashLength });
  if (!encoded.ok) return encoded;
  const cleanBase = String(baseUrl || '').split('#')[0];
  return {
    ...encoded,
    url: `${cleanBase}${encoded.hash}`,
  };
}

module.exports = {
  SHARE_VERSION,
  SHARE_HASH_PREFIX,
  COMPACT_HASH_PREFIX,
  DEFAULT_MAX_HASH_LENGTH,
  encodeWorkspaceShareHash,
  encodeWorkspaceShareHashAsync,
  decodeWorkspaceShareHash,
  decodeWorkspaceShareHashAsync,
  buildShareUrl,
  buildShareUrlAsync,
};
