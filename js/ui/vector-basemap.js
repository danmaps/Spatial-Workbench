/**
 * Lazy-loaded key-free OpenFreeMap vector basemap support via MapLibre GL Leaflet.
 * Falls back gracefully when WebGL is unavailable or CDN assets fail to load.
 */

const MAPLIBRE_GL_CSS_URL = 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css';
const MAPLIBRE_GL_JS_URL = 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js';
const MAPLIBRE_LEAFLET_JS_URL = 'https://unpkg.com/@maplibre/maplibre-gl-leaflet@0.0.22/leaflet-maplibre-gl.js';

const VECTOR_BASEMAP_STYLES = Object.freeze({
  openfreemap_liberty: Object.freeze({
    id: 'openfreemap_liberty',
    label: 'OpenFreeMap Liberty (Vector, Key-Free)',
    styleUrl: 'https://tiles.openfreemap.org/styles/liberty',
    attribution: '&copy; <a href="https://openfreemap.org">OpenFreeMap</a> &copy; <a href="https://openmaptiles.org">OpenMapTiles</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }),
  openfreemap_positron: Object.freeze({
    id: 'openfreemap_positron',
    label: 'OpenFreeMap Positron (Vector, Key-Free)',
    styleUrl: 'https://tiles.openfreemap.org/styles/positron',
    attribution: '&copy; <a href="https://openfreemap.org">OpenFreeMap</a> &copy; <a href="https://openmaptiles.org">OpenMapTiles</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }),
  openfreemap_bright: Object.freeze({
    id: 'openfreemap_bright',
    label: 'OpenFreeMap Bright (Vector, Key-Free)',
    styleUrl: 'https://tiles.openfreemap.org/styles/bright',
    attribution: '&copy; <a href="https://openfreemap.org">OpenFreeMap</a> &copy; <a href="https://openmaptiles.org">OpenMapTiles</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }),
});

let loadPromise = null;

function isVectorBasemap(basemapId) {
  return Boolean(basemapId && Object.prototype.hasOwnProperty.call(VECTOR_BASEMAP_STYLES, basemapId));
}

function getVectorBasemapSpec(basemapId) {
  return isVectorBasemap(basemapId) ? VECTOR_BASEMAP_STYLES[basemapId] : null;
}

function isWebGLSupported(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc || typeof doc.createElement !== 'function') return false;
  try {
    const canvas = doc.createElement('canvas');
    if (!canvas || typeof canvas.getContext !== 'function') return false;
    return Boolean(
      canvas.getContext('webgl2')
      || canvas.getContext('webgl')
      || canvas.getContext('experimental-webgl')
    );
  } catch (_) {
    return false;
  }
}

function loadStylesheet(href, doc) {
  if (!doc || !doc.head) return;
  if (doc.querySelector(`link[href="${href}"]`)) return;
  const link = doc.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  doc.head.appendChild(link);
}

function loadScript(src, doc) {
  return new Promise((resolve, reject) => {
    if (!doc || !doc.head) {
      reject(new Error('Document head unavailable'));
      return;
    }
    const existing = doc.querySelector(`script[src="${src}"]`);
    if (existing) {
      if (existing.dataset.loaded === 'true') {
        resolve();
        return;
      }
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error(`Failed to load ${src}`)), { once: true });
      return;
    }
    const script = doc.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => {
      script.dataset.loaded = 'true';
      resolve();
    };
    script.onerror = () => reject(new Error(`Failed to load ${src}`));
    doc.head.appendChild(script);
  });
}

async function ensureMapLibreLeafletLoaded(options = {}) {
  const LRef = options.L || (typeof globalThis !== 'undefined' ? globalThis.L : null);
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  if (LRef && typeof LRef.maplibreGL === 'function') return true;
  if (!doc) return false;

  if (!loadPromise) {
    loadPromise = (async () => {
      try {
        loadStylesheet(MAPLIBRE_GL_CSS_URL, doc);
        await loadScript(MAPLIBRE_GL_JS_URL, doc);
        await loadScript(MAPLIBRE_LEAFLET_JS_URL, doc);
        const currentL = options.L || (typeof globalThis !== 'undefined' ? globalThis.L : null);
        return Boolean(currentL && typeof currentL.maplibreGL === 'function');
      } catch (_) {
        loadPromise = null;
        return false;
      }
    })();
  }

  return loadPromise;
}

async function createVectorBasemapLayer(basemapId, options = {}) {
  const spec = getVectorBasemapSpec(basemapId);
  if (!spec) return null;

  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  const webglCheck = typeof options.isWebGLSupported === 'function'
    ? options.isWebGLSupported
    : () => isWebGLSupported(doc);

  if (!webglCheck()) {
    return null;
  }

  const LRef = options.L || (typeof globalThis !== 'undefined' ? globalThis.L : null);
  const loaded = typeof options.ensureLoaded === 'function'
    ? await options.ensureLoaded()
    : await ensureMapLibreLeafletLoaded({ L: LRef, document: doc });

  if (!loaded || !LRef || typeof LRef.maplibreGL !== 'function') {
    return null;
  }

  // Mount in Leaflet's tilePane so Leaflet Draw, selection highlights, and
  // vector layer symbology always render above the vector basemap.
  return LRef.maplibreGL({
    style: spec.styleUrl,
    attribution: spec.attribution,
    interactive: false,
    pane: 'tilePane',
  });
}

function resetVectorBasemapLoaderForTests() {
  loadPromise = null;
}

module.exports = {
  MAPLIBRE_GL_CSS_URL,
  MAPLIBRE_GL_JS_URL,
  MAPLIBRE_LEAFLET_JS_URL,
  VECTOR_BASEMAP_STYLES,
  createVectorBasemapLayer,
  ensureMapLibreLeafletLoaded,
  getVectorBasemapSpec,
  isVectorBasemap,
  isWebGLSupported,
  resetVectorBasemapLoaderForTests,
};
