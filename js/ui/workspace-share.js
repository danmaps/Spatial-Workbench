const SHARE_VERSION = 'swb.workspace-share.v1';
const SHARE_HASH_PREFIX = '#state=';
const DEFAULT_MAX_HASH_LENGTH = 24000;

function encodeBase64Url(text) {
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return Buffer.from(text, 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
  }
  const utf8 = unescape(encodeURIComponent(text));
  return btoa(utf8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeBase64Url(encoded) {
  const normalized = String(encoded || '').replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);

  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return Buffer.from(padded, 'base64').toString('utf8');
  }
  return decodeURIComponent(escape(atob(padded)));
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

function buildShareUrl({ baseUrl = '', viewport = null, snapshot = null, maxHashLength = DEFAULT_MAX_HASH_LENGTH } = {}) {
  const encoded = encodeWorkspaceShareHash({ viewport, snapshot }, { maxHashLength });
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
  DEFAULT_MAX_HASH_LENGTH,
  encodeWorkspaceShareHash,
  decodeWorkspaceShareHash,
  buildShareUrl,
};
