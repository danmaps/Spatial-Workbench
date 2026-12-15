/* global L, turf */  // Tell ESLint that L and turf are global variables

const toolSpecs = require('./tools/specs.json');
const toolNames = toolSpecs
    .map((spec) => spec && spec.key)
    .filter((toolKey, index, list) => typeof toolKey === 'string' && toolKey && list.indexOf(toolKey) === index);
const state = require('./state');
const { getSavedModel, getSavedProvider, getWorkspacePreferences, renderAISettings } = require('./ui/ai-settings');
const { STORAGE_KEYS } = require('./ai-providers');
const { getAttributeModel, parseEditedValue } = require('./ui/attribute-view');
const { initializeDesktopAttributeDrawer } = require('./ui/desktop-attribute-drawer');
const {
    MAP_INTERACTION_MODES,
    normalizeMapInteractionMode,
    shouldMeasureForMapInteractionMode,
    shouldOpenPopupForMapInteractionMode,
    shouldSelectForMapInteractionMode,
} = require('./ui/map-interaction-mode');
const {
    buildMeasurementGeoJSON,
    computeMeasurementMetrics,
    inspectGeometryHealth,
} = require('./ui/measure-and-health');
const { stopLeafletClickPropagation } = require('./ui/leaflet-click');
const { createStyleLegend, openLayerStyleEditor, closeLayerStyleEditor } = require('./ui/layer-style-editor');
const { createDrawStyleGuard } = require('./ui/draw-style-guard');
const { createClearFeatureSelectionButton } = require('./ui/clear-feature-selection');
const { createHistoryStack, shouldHandleUndoRedoShortcut } = require('./ui/history-stack');
const { buildShareUrlAsync, decodeWorkspaceShareHashAsync } = require('./ui/workspace-share');
const { createVectorBasemapLayer, isVectorBasemap } = require('./ui/vector-basemap');
const {
    buildAskTheMapPrompts,
    buildPlannerToolCatalog,
    buildWorkspaceCatalogForPlanner,
    formatStepPreviewItems,
    parseAndValidatePlannerResponse,
    shouldOpenAskTheMapShortcut,
} = require('./ui/ask-the-map');
const {
    getComparisonSummaryMeta,
    getGroupSummaryMeta,
    getLayerSelectionVisualState,
    getFeatureHighlightStyle,
    getLayerSelectionFeatureIds,
} = require('./ui/selection-style');
const { instantiateTools } = require('./runtime/toolRegistry');
const { replayToolHistory } = require('./runtime/spatialExpression');

// Initialize the map using persisted workspace defaults (#63)
const initialPreferences = getWorkspacePreferences();
const map = L.map('map').setView(
    [initialPreferences.defaultLat, initialPreferences.defaultLng],
    initialPreferences.defaultZoom
);
const BASEMAP_URLS = {
    dark_all: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
    light_all: 'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png',
    osm: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
};
let activeBasemapTileLayer = null;
let runtimeCartoKey = '';
let basemapSwitchGeneration = 0;

function mountRasterBasemap(basemapStyle) {
    const styleKey = BASEMAP_URLS[basemapStyle] ? basemapStyle : 'dark_all';
    const baseUrl = BASEMAP_URLS[styleKey];
    const keySuffix = runtimeCartoKey && styleKey !== 'osm'
        ? `?key=${encodeURIComponent(runtimeCartoKey)}`
        : '';
    if (activeBasemapTileLayer && typeof map.removeLayer === 'function') {
        map.removeLayer(activeBasemapTileLayer);
    }
    const attribution = styleKey === 'osm'
        ? '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        : '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>';
    activeBasemapTileLayer = L.tileLayer(`${baseUrl}${keySuffix}`, {
        maxZoom: 18,
        attribution,
    }).addTo(map);
}

function addCartoBasemap(cartoBasemapKey = '', basemapStyle = getWorkspacePreferences().basemap) {
    runtimeCartoKey = cartoBasemapKey || runtimeCartoKey;
    const generation = ++basemapSwitchGeneration;

    if (isVectorBasemap(basemapStyle)) {
        createVectorBasemapLayer(basemapStyle, { L })
            .then((vectorLayer) => {
                if (generation !== basemapSwitchGeneration) return;
                if (vectorLayer) {
                    if (activeBasemapTileLayer && typeof map.removeLayer === 'function') {
                        map.removeLayer(activeBasemapTileLayer);
                    }
                    activeBasemapTileLayer = vectorLayer.addTo(map);
                } else {
                    console.warn(`Vector basemap "${basemapStyle}" unavailable (WebGL or MapLibre GL failed); falling back to CARTO Dark Matter.`);
                    mountRasterBasemap('dark_all');
                }
            })
            .catch(() => {
                if (generation !== basemapSwitchGeneration) return;
                mountRasterBasemap('dark_all');
            });
        return;
    }

    mountRasterBasemap(basemapStyle);
}

fetch('/api/runtime-config')
    .then((response) => response.ok ? response.json() : {})
    .then((config) => addCartoBasemap(config?.cartoBasemapKey || ''))
    .catch(() => addCartoBasemap());

const drawnItems = new L.FeatureGroup();
map.addLayer(drawnItems);

const selectionHighlights = new L.FeatureGroup();
map.addLayer(selectionHighlights);

const measureLayerGroup = new L.FeatureGroup();
map.addLayer(measureLayerGroup);
let measurePoints = [];

// Set up an array to keep track of layers added to the TOC
const tocLayers = [];
const loadedTools = {}; // Object to store instantiated tools
let openLayerMenuId = null;
let activeDesktopAttributeCell = null;
let activeAttributeMode = 'all';
let activeMapInteractionMode = MAP_INTERACTION_MODES.INSPECT;

let drawControl = new L.Control.Draw({
    draw: {
        // Options here
    },
    edit: {
        featureGroup: drawnItems,
    },
});
map.addControl(drawControl);
const drawStyleGuard = createDrawStyleGuard({
    map,
    state,
    getLayers: () => tocLayers,
    closeEditor: closeLayerStyleEditor,
    refresh: () => refreshSidebarState(),
});

const workspaceHistory = createHistoryStack({ maxEntries: 25 });
let isRestoringHistory = false;

function syncHistoryButtons() {
    const status = workspaceHistory.getStatus();
    const undoBtn = document.getElementById('undoButton');
    const redoBtn = document.getElementById('redoButton');
    if (undoBtn) {
        undoBtn.disabled = !status.canUndo;
        undoBtn.title = status.undoLabel ? `Undo: ${status.undoLabel} (Ctrl/Cmd+Z)` : 'Undo (Ctrl/Cmd+Z)';
    }
    if (redoBtn) {
        redoBtn.disabled = !status.canRedo;
        redoBtn.title = status.redoLabel ? `Redo: ${status.redoLabel} (Ctrl/Cmd+Shift+Z)` : 'Redo (Ctrl/Cmd+Shift+Z)';
    }
}

function recordWorkspaceHistory(label = '') {
    if (isRestoringHistory || typeof state.captureWorkspaceSnapshot !== 'function') return false;
    const pushed = workspaceHistory.push(state.captureWorkspaceSnapshot(), label);
    syncHistoryButtons();
    return pushed;
}

function applyHistorySnapshot(snapshot) {
    if (!snapshot || typeof state.restoreWorkspaceSnapshot !== 'function') return false;
    isRestoringHistory = true;
    try {
        closeLayerStyleEditor();
        state.restoreWorkspaceSnapshot(snapshot);
        bindAllLayerSelectionInteractions();
        updateDataContent();
    } finally {
        isRestoringHistory = false;
        syncHistoryButtons();
    }
    return true;
}

function performUndo() {
    const snapshot = workspaceHistory.undo();
    if (!snapshot) return false;
    return applyHistorySnapshot(snapshot);
}

function performRedo() {
    const snapshot = workspaceHistory.redo();
    if (!snapshot) return false;
    return applyHistorySnapshot(snapshot);
}

let shareStatusTimer = null;
function setShareStatusMessage(message, durationMs = 2600) {
    const statusEl = document.getElementById('shareWorkspaceStatus');
    if (!statusEl) return;
    statusEl.textContent = message || '';
    if (shareStatusTimer) clearTimeout(shareStatusTimer);
    if (message && durationMs > 0) {
        shareStatusTimer = setTimeout(() => {
            statusEl.textContent = '';
        }, durationMs);
    }
}

async function shareCurrentWorkspace() {
    if (typeof state.captureWorkspaceSnapshot !== 'function') return null;
    const center = map && typeof map.getCenter === 'function' ? map.getCenter() : null;
    const zoom = map && typeof map.getZoom === 'function' ? map.getZoom() : null;
    const prefs = getWorkspacePreferences();
    const viewport = center && Number.isFinite(zoom)
        ? { lat: center.lat, lng: center.lng, zoom, basemap: prefs.basemap }
        : null;

    const result = await buildShareUrlAsync({
        baseUrl: typeof window !== 'undefined' && window.location ? window.location.href : '',
        viewport,
        snapshot: state.captureWorkspaceSnapshot(),
    });

    if (!result.ok) {
        setShareStatusMessage('Too large for URL — use Export', 3500);
        return result;
    }

    try {
        if (typeof window !== 'undefined' && window.history && typeof window.history.replaceState === 'function') {
            window.history.replaceState(null, '', result.url);
        }
    } catch (_) {}

    try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(result.url);
            setShareStatusMessage('Link copied!');
            return result;
        }
    } catch (_) {}

    setShareStatusMessage('URL updated');
    return result;
}

async function hydrateWorkspaceFromHash() {
    if (typeof window === 'undefined' || !window.location || !window.location.hash) return false;
    const decoded = await decodeWorkspaceShareHashAsync(window.location.hash);
    if (!decoded) return false;

    if (decoded.viewport?.basemap) {
        addCartoBasemap(runtimeCartoKey, decoded.viewport.basemap);
    }
    if (
        decoded.viewport &&
        map &&
        typeof map.setView === 'function' &&
        Number.isFinite(decoded.viewport.lat) &&
        Number.isFinite(decoded.viewport.lng)
    ) {
        map.setView([decoded.viewport.lat, decoded.viewport.lng], decoded.viewport.zoom || 7);
    }

    if (decoded.snapshot) {
        applyHistorySnapshot(decoded.snapshot);
        workspaceHistory.clear(state.captureWorkspaceSnapshot());
        syncHistoryButtons();
    }
    return true;
}

function getLayerHistorySummary(layer) {
    const info = state.getLayerInfo(layer);
    const history = info?.provenance?.history || [];
    return history.map((entry) => entry.name || 'Unknown step');
}

function getGeometryLabel(geometryType) {
    const type = geometryType || 'Layer';
    if (type === 'Point' || type === 'MultiPoint') return 'Point';
    if (type === 'LineString' || type === 'MultiLineString') return 'Line';
    if (type === 'Polygon' || type === 'MultiPolygon') return 'Polygon';
    return type;
}

function getDefaultLayerName(layer) {
    const info = state.getLayerInfo(layer);
    if (!info) return 'Layer';

    const importSummary = info.properties?.importSummary;
    const metadata = info.metadata || {};
    const parentName = metadata.parentLayerId ? state.getLayerName(metadata.parentLayerId) : '';
    const geometryLabel = getGeometryLabel(info.geometryType);

    if (importSummary?.fileName) {
        return importSummary.fileName.replace(/\.[^/.]+$/, '');
    }

    if (metadata.name === 'Draw') {
        const index = tocLayers
            .filter((candidate) => {
                const candidateInfo = state.getLayerInfo(candidate);
                return getGeometryLabel(candidateInfo?.geometryType) === geometryLabel;
            })
            .findIndex((candidate) => state.ensureStableId(candidate) === info.id);
        return `${geometryLabel} ${index + 1}`;
    }

    if (metadata.name === 'Buffer' && parentName) return `Buffer of ${parentName}`;
    if (metadata.name === 'Random Points' && parentName) return `Random points from ${parentName}`;
    if (metadata.name === 'Group' && parentName) return `Grouped ${parentName}`;
    if (metadata.name === 'Dissolve' && parentName) return `Dissolved ${parentName}`;
    if (metadata.name === 'Spatial Join' && parentName) return `Spatial join of ${parentName}`;
    if (metadata.name === 'Clip' && parentName) return `Clip of ${parentName}`;
    if (metadata.name === 'Erase' && parentName) return `Erase of ${parentName}`;
    if (metadata.name === 'Compare' && parentName) return `Comparison of ${parentName}`;
    if (metadata.name === 'Add Data') return geometryLabel;
    if (metadata.name && parentName) return `${metadata.name} from ${parentName}`;
    if (metadata.name) return `${metadata.name} ${geometryLabel}`;

    return geometryLabel;
}

function getLayerLabel(layer, fallbackMessage) {
    const info = state.getLayerInfo(layer);
    const explicitName = state.getLayerName(layer);
    const preferredName = explicitName || info?.displayName || getDefaultLayerName(layer);
    if (preferredName) return preferredName;
    return fallbackMessage || info?.label || info?.id || 'Layer';
}

function getLayerSourceBadge(layer) {
    const info = state.getLayerInfo(layer);
    const source = info?.source || {};

    if (source.kind === 'imported') return { label: source.label, tone: 'imported' };
    if (source.kind === 'derived') return { label: source.label, tone: 'derived' };
    if (source.kind === 'manual') return { label: source.label, tone: 'manual' };
    if (source.kind === 'ai') return { label: source.label, tone: 'ai' };
    if (source.kind === 'tool') return { label: source.label, tone: 'tool' };

    return { label: source.label || 'Layer', tone: 'default' };
}

function beginRenameLayer(layer, titleEl) {
    const stableId = state.ensureStableId(layer);
    const currentName = getLayerLabel(layer);
    if (!titleEl) return;

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'layer-rename-input';
    input.value = currentName;
    input.setAttribute('aria-label', `Rename layer ${stableId}`);

    const commit = () => {
        const nextName = input.value.trim() || getDefaultLayerName(layer);
        state.setLayerName(layer, nextName);
        renderToc();
        updateDataContent();
    };

    input.addEventListener('click', (event) => event.stopPropagation());
    input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            commit();
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            renderToc();
        }
    });
    input.addEventListener('blur', commit, { once: true });

    titleEl.replaceWith(input);
    input.focus();
    input.select();
}

function removeLayerWithGuard(layer) {
    const stableId = state.ensureStableId(layer);
    const label = getLayerLabel(layer);
    const childIds = state.getChildLayerIds(stableId);

    const confirmed = childIds.length
        ? window.confirm(`Remove \"${label}\"? Its ${childIds.length} derived layer${childIds.length === 1 ? '' : 's'} will be kept.`)
        : window.confirm(`Remove \"${label}\"?`);

    if (!confirmed) return;

    // Derived layers are durable outputs/snapshots. Removing their source
    // should not silently destroy work the user may have exported or refined.
    state.removeLayer(stableId);

    updateDataContent();
}

function getLayerTypeForIcon(layer, type) {
    if (type) return type;
    const info = state.getLayerInfo(layer);
    const geometryType = info?.geometryType;
    if (geometryType === 'Point' || geometryType === 'MultiPoint') return 'marker';
    if (geometryType === 'LineString' || geometryType === 'MultiLineString') return 'polyline';
    return 'polygon';
}

function createActionButton(iconClass, title, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'toc-action';
    button.title = title;
    button.setAttribute('aria-label', title);
    button.innerHTML = `<i class="${iconClass}"></i>`;
    button.addEventListener('click', (event) => {
        event.stopPropagation();
        onClick(event);
    });
    return button;
}

function closeLayerMenu() {
    if (openLayerMenuId === null) return;
    openLayerMenuId = null;
    renderToc();
}

function toggleLayerMenu(stableId) {
    openLayerMenuId = openLayerMenuId === stableId ? null : stableId;
    renderToc();
}

function getSelectedLayerIds() {
    return state.getSelectedLayerIds().filter((id) => state.getLayer(id));
}

function getActiveAttributeLayerId() {
    return state.getActiveLayerId();
}

function setActiveAttributeLayerId(layerId) {
    return state.setActiveLayerId(layerId);
}

function getActiveAttributeMode() {
    return activeAttributeMode === 'selected' ? 'selected' : 'all';
}

function setActiveAttributeMode(mode) {
    activeAttributeMode = mode === 'selected' ? 'selected' : 'all';
    return activeAttributeMode;
}

function syncAttributeModeButtons() {
    const mode = getActiveAttributeMode();
    Array.from(document.querySelectorAll('[data-attribute-mode]')).forEach((button) => {
        const isActive = button.dataset.attributeMode === mode;
        button.classList.toggle('is-active', isActive);
        button.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    });
}

function getSelectionSummaryState() {
    const activeLayerId = state.getActiveLayerId();
    const activeLayer = activeLayerId ? state.getLayer(activeLayerId) : null;
    const selectedFeatureCount = tocLayers.reduce((count, layer) => {
        const layerId = state.ensureStableId(layer);
        return count + state.getSelectedFeatureIds(layerId).length;
    }, 0);

    return {
        activeLayer,
        activeLayerId,
        selectedFeatureCount,
    };
}

function updateSelectionSummary() {
    const { activeLayer, selectedFeatureCount } = getSelectionSummaryState();
    const button = document.getElementById('zoomSelectionButton');
    const summary = document.getElementById('selectionSummary');
    if (button) button.disabled = !activeLayer && selectedFeatureCount === 0;
    if (summary) {
        if (selectedFeatureCount > 0) {
            summary.textContent = `${selectedFeatureCount} feature${selectedFeatureCount === 1 ? '' : 's'} selected`;
        } else if (activeLayer) {
            summary.textContent = `${getLayerLabel(activeLayer)} active`;
        } else {
            summary.textContent = 'No active layer';
        }
    }
}

function getSelectedLayers() {
    const activeLayerId = state.getActiveLayerId();
    const activeLayer = activeLayerId ? state.getLayer(activeLayerId) : null;
    return activeLayer ? [activeLayer] : [];
}

function syncActiveAttributeLayer() {
    const selectedIds = getSelectedLayerIds();
    const activeAttributeLayerId = getActiveAttributeLayerId();

    if (selectedIds.includes(activeAttributeLayerId)) return;
    if (selectedIds.length) {
        setActiveAttributeLayerId(selectedIds[0]);
        return;
    }

    if (activeAttributeLayerId && state.getLayer(activeAttributeLayerId)) return;
    const firstLayer = tocLayers[0];
    setActiveAttributeLayerId(firstLayer ? state.ensureStableId(firstLayer) : null);
}

function buildFeaturePopupContent(row) {
    const items = Object.entries(row.properties || {})
        .filter(([key]) => key !== '__id')
        .map(([key, value]) => `<tr><td>${escapeHtml(key)}</td><td>${escapeHtml(typeof value === 'object' ? JSON.stringify(value) : String(value ?? '—'))}</td></tr>`)
        .join('');

    return `
        <div class="attribute-popup">
            <div class="attribute-popup-title">${escapeHtml(row.title)}</div>
            <table class="popupTable"><tbody>${items || '<tr><td colspan="2">No attributes</td></tr>'}</tbody></table>
        </div>
    `;
}

function getFeaturePopupRow(layerId, featureId, fallbackIndex = 0) {
    const layer = state.getLayer(layerId);
    const model = getAttributeModel(layer, {
        layerId,
        selectedFeatureIds: featureId ? [featureId] : [],
        mode: featureId ? 'selected' : 'all',
    });

    if (!model?.rows?.length) return null;
    return model.rows.find((row) => row.id === featureId) || model.rows[fallbackIndex] || model.rows[0] || null;
}

function openFeaturePopup(targetLayer, layerId, featureId, fallbackIndex = 0) {
    const row = getFeaturePopupRow(layerId, featureId, fallbackIndex);
    if (!row) return false;

    const popupContent = buildFeaturePopupContent(row);

    if (targetLayer && typeof targetLayer.bindPopup === 'function' && typeof targetLayer.openPopup === 'function') {
        targetLayer.bindPopup(popupContent).openPopup();
        return true;
    }

    try {
        const previewLayer = L.geoJSON(row.feature);
        const bounds = previewLayer.getBounds && previewLayer.getBounds();
        if (bounds && typeof bounds.isValid === 'function' && bounds.isValid()) {
            map.openPopup(popupContent, bounds.getCenter());
            return true;
        }

        const marker = previewLayer.getLayers && previewLayer.getLayers()[0];
        if (marker && typeof marker.getLatLng === 'function') {
            map.openPopup(popupContent, marker.getLatLng());
            return true;
        }
    } catch (_) {}

    return false;
}

function zoomToFeature(row) {
    if (!row?.feature) return false;

    try {
        const previewLayer = L.geoJSON(row.feature);
        const bounds = previewLayer.getBounds && previewLayer.getBounds();
        if (bounds && typeof bounds.isValid === 'function' && bounds.isValid()) {
            map.fitBounds(bounds, { padding: [32, 32] });
            map.openPopup(buildFeaturePopupContent(row), bounds.getCenter());
            return true;
        }

        const marker = previewLayer.getLayers && previewLayer.getLayers()[0];
        if (marker && typeof marker.getLatLng === 'function') {
            const latlng = marker.getLatLng();
            map.setView(latlng, Math.max(map.getZoom(), 14));
            map.openPopup(buildFeaturePopupContent(row), latlng);
            return true;
        }
    } catch (_) {}

    return false;
}

function getAttributeLayerTargets(layer) {
    if (!layer) return [];

    if (typeof layer.eachLayer === 'function') {
        const targets = [];
        layer.eachLayer((child) => {
            if (child?.feature) targets.push(child);
        });
        if (targets.length) return targets;
    }

    return layer?.feature ? [layer] : [];
}

function ensureFeatureSelectionId(feature, fallbackId) {
    if (!feature || feature.type !== 'Feature') return null;
    if (!feature.properties || typeof feature.properties !== 'object') feature.properties = {};
    const stableId = feature.properties.__id || feature.id || fallbackId || null;
    if (!stableId) return null;
    feature.properties.__id = stableId;
    if (feature.id === undefined || feature.id === null || feature.id === '') feature.id = stableId;
    return stableId;
}

function getFeatureSelectionId(targetLayer, parentLayerId, fallbackIndex) {
    if (!targetLayer?.feature) return null;
    return ensureFeatureSelectionId(targetLayer.feature, `${parentLayerId || state.ensureStableId(targetLayer)}-${fallbackIndex + 1}`);
}

function applyMapFeatureSelection(targetLayer, parentLayerId, fallbackIndex = 0, event = null) {
    stopLeafletClickPropagation(event);

    const layerId = parentLayerId || state.ensureStableId(targetLayer);
    if (!layerId) return;

    const featureId = getFeatureSelectionId(targetLayer, layerId, fallbackIndex);

    if (shouldSelectForMapInteractionMode(activeMapInteractionMode)) {
        state.setActiveLayerId(layerId);
        state.setSelectedFeatureIds(layerId, featureId ? [featureId] : []);
        refreshSidebarState();
    }

    const shouldOpenPopup = shouldOpenPopupForMapInteractionMode(activeMapInteractionMode);

    if (
        shouldOpenPopup
        && !openFeaturePopup(targetLayer, layerId, featureId, fallbackIndex)
        && map
        && typeof map.closePopup === 'function'
    ) {
        map.closePopup();
    } else if (!shouldOpenPopup && map && typeof map.closePopup === 'function') {
        map.closePopup();
    }

    closeLayerMenu();
}

function renderMeasurePreviewAndHud() {
    if (typeof measureLayerGroup.clearLayers === 'function') {
        measureLayerGroup.clearLayers();
    }
    const hud = document.getElementById('measureHud');
    const isMeasure = shouldMeasureForMapInteractionMode(activeMapInteractionMode);
    if (hud) {
        hud.hidden = !isMeasure;
    }
    if (!isMeasure) return;

    const metrics = computeMeasurementMetrics(measurePoints, typeof turf !== 'undefined' ? turf : globalThis.turf);
    const distEl = document.getElementById('measureHudDistance');
    const areaEl = document.getElementById('measureHudArea');
    const bearingEl = document.getElementById('measureHudBearing');
    const hintEl = document.getElementById('measureHudHint');
    const undoBtn = document.getElementById('measureUndoBtn');
    const clearBtn = document.getElementById('measureClearBtn');
    const saveBtn = document.getElementById('measureSaveLayerBtn');

    if (distEl) distEl.textContent = metrics.formattedDistance;
    if (areaEl) areaEl.textContent = metrics.formattedArea;
    if (bearingEl) bearingEl.textContent = metrics.formattedBearing;
    if (hintEl) {
        hintEl.textContent = measurePoints.length === 0
            ? 'Click map to add points'
            : `${measurePoints.length} pt${measurePoints.length === 1 ? '' : 's'} · click to extend`;
    }
    if (undoBtn) undoBtn.disabled = measurePoints.length === 0;
    if (clearBtn) clearBtn.disabled = measurePoints.length === 0;
    if (saveBtn) saveBtn.disabled = measurePoints.length < 2;

    if (measurePoints.length >= 3 && typeof L.polygon === 'function') {
        L.polygon(measurePoints.map(([lng, lat]) => [lat, lng]), {
            color: '#38bdf8',
            weight: 2,
            dashArray: '5, 5',
            fillColor: '#38bdf8',
            fillOpacity: 0.14,
            interactive: false,
        }).addTo(measureLayerGroup);
    } else if (measurePoints.length >= 2 && typeof L.polyline === 'function') {
        L.polyline(measurePoints.map(([lng, lat]) => [lat, lng]), {
            color: '#38bdf8',
            weight: 2.5,
            dashArray: '5, 5',
            interactive: false,
        }).addTo(measureLayerGroup);
    }

    if (typeof L.circleMarker === 'function') {
        measurePoints.forEach(([lng, lat], idx) => {
            L.circleMarker([lat, lng], {
                radius: idx === measurePoints.length - 1 ? 5 : 4,
                color: '#f8fafc',
                weight: 1.5,
                fillColor: '#38bdf8',
                fillOpacity: 1,
                interactive: false,
            }).addTo(measureLayerGroup);
        });
    }
}

function clearMeasureSketch() {
    measurePoints = [];
    renderMeasurePreviewAndHud();
}

function saveMeasureSketchAsLayer() {
    if (measurePoints.length < 2) return;
    const gj = buildMeasurementGeoJSON(measurePoints, typeof turf !== 'undefined' ? turf : globalThis.turf);
    if (!gj) return;
    const res = state.applyResult({ addGeojson: gj });
    if (res?.ok) {
        if (typeof recordHistorySnapshot === 'function') {
            recordHistorySnapshot('Save measurement layer');
        }
        clearMeasureSketch();
        if (typeof updateGeoJSONView === 'function') updateGeoJSONView();
    }
}

function setActiveMapInteractionMode(mode) {
    activeMapInteractionMode = normalizeMapInteractionMode(mode);
    Array.from(document.querySelectorAll('[data-map-interaction-mode]')).forEach((button) => {
        const isActive = button.dataset.mapInteractionMode === activeMapInteractionMode;
        button.classList.toggle('is-active', isActive);
        button.setAttribute('aria-pressed', String(isActive));
    });
    const mapEl = document.getElementById('map');
    if (mapEl) {
        mapEl.style.cursor = shouldMeasureForMapInteractionMode(activeMapInteractionMode) ? 'crosshair' : '';
    }
    if (!shouldMeasureForMapInteractionMode(activeMapInteractionMode)) {
        measurePoints = [];
    }
    renderMeasurePreviewAndHud();
}

function addSelectionHighlightFeature(feature, geometryType, isActive) {
    const style = getFeatureHighlightStyle({ geometryType, isActive });
    if (!feature) return;

    const layer = L.geoJSON(feature, {
        interactive: false,
        style: () => style.kind === 'point' ? undefined : style,
        pointToLayer: (_feature, latlng) => L.circleMarker(latlng, style),
    });

    if (typeof layer.eachLayer === 'function') {
        layer.eachLayer((child) => {
            if (typeof child.bringToFront === 'function') child.bringToFront();
        });
    }

    selectionHighlights.addLayer(layer);
}

function syncMapSelectionHighlights() {
    if (!selectionHighlights) return;
    selectionHighlights.clearLayers();

    tocLayers.forEach((layer) => {
        const layerId = state.ensureStableId(layer);
        if (!layerId) return;

        const selectedFeatureIds = state.getSelectedFeatureIds(layerId);
        if (!selectedFeatureIds.length) return;

        const info = state.getLayerInfo(layerId);
        const geometryType = info?.geometryType || info?.geometry?.type || 'Geometry';
        const isActiveLayer = state.getActiveLayerId() === layerId;
        const targets = getAttributeLayerTargets(layer);
        const selectedFeatures = targets.filter((target, index) => selectedFeatureIds.includes(getFeatureSelectionId(target, layerId, index)));

        selectedFeatures.forEach((target, index) => {
            if (!target?.feature) return;
            const featureId = getFeatureSelectionId(target, layerId, index);
            const isActiveFeature = isActiveLayer && selectedFeatureIds[0] === featureId;
            addSelectionHighlightFeature(target.feature, geometryType, isActiveFeature);
        });
    });
}

function bindFeatureClickHandler(targetLayer, parentLayerId, fallbackIndex) {
    if (!targetLayer || typeof targetLayer.on !== 'function') return;

    const existing = targetLayer.__selectionInteraction;
    if (
        existing
        && existing.parentLayerId === parentLayerId
        && existing.fallbackIndex === fallbackIndex
    ) {
        return;
    }

    if (existing?.handler && typeof targetLayer.off === 'function') {
        targetLayer.off('click', existing.handler);
    }

    const handler = (event) => applyMapFeatureSelection(targetLayer, parentLayerId, fallbackIndex, event);
    targetLayer.on('click', handler);
    targetLayer.__selectionInteraction = {
        parentLayerId,
        fallbackIndex,
        handler,
    };
}

function bindLayerSelectionInteraction(layer) {
    if (!layer) return;

    const parentLayerId = state.ensureStableId(layer, layer?.feature?.properties?.__id);

    if (typeof layer.eachLayer === 'function') {
        let childIndex = 0;
        layer.eachLayer((child) => {
            const fallbackIndex = childIndex++;
            if (!child?.feature) return;
            getFeatureSelectionId(child, parentLayerId, fallbackIndex);
            bindFeatureClickHandler(child, parentLayerId, fallbackIndex);
        });
    }

    if (layer?.feature) {
        getFeatureSelectionId(layer, parentLayerId, 0);
        bindFeatureClickHandler(layer, parentLayerId, 0);
    }

    layer.__selectionInteractionBound = true;
}

function bindAllLayerSelectionInteractions() {
    tocLayers.forEach((layer) => bindLayerSelectionInteraction(layer));
}

function updateAttributeFeatureProperty(layerId, rowIndex, propertyKey, nextValue, originalValue) {
    const layer = state.getLayer(layerId);
    const targets = getAttributeLayerTargets(layer);
    const target = targets[rowIndex];
    if (!target?.feature) return false;

    if (!target.feature.properties) target.feature.properties = {};
    const parsedValue = parseEditedValue(nextValue, originalValue);
    target.feature.properties[propertyKey] = parsedValue;
    return true;
}

function wireAttributeZoomButtons(root, activeInfo, model) {
    Array.from(root.querySelectorAll('[data-feature-index]')).forEach((button) => {
        button.addEventListener('click', () => {
            const row = model.rows[Number(button.dataset.featureIndex)];
            if (!row) return;
            state.setSelectedFeatureIds(activeInfo.id, [row.id]);
            zoomToFeature(row);
            renderAttributeView();
        });
    });
}

function wireDesktopAttributeGrid(container, activeInfo, model) {
    const syncGridSelection = (rowIndex, columnKey) => {
        const row = model.rows[rowIndex];
        if (!row) return;

        state.setSelectedFeatureIds(activeInfo.id, [row.id]);
        activeDesktopAttributeCell = columnKey;

        Array.from(container.querySelectorAll('tbody tr')).forEach((rowEl) => {
            rowEl.classList.toggle('is-selected-row', Number(rowEl.dataset.rowIndex) === rowIndex);
        });

        Array.from(container.querySelectorAll('.attribute-grid-cell')).forEach((cellEl) => {
            const matchesRow = Number(cellEl.dataset.rowIndex) === rowIndex;
            const matchesColumn = cellEl.dataset.columnKey === columnKey;
            cellEl.classList.toggle('is-selected-cell', matchesRow && matchesColumn);
        });
    };

    Array.from(container.querySelectorAll('.attribute-grid-input')).forEach((input) => {
        input.addEventListener('focus', () => {
            syncGridSelection(Number(input.dataset.rowIndex), input.dataset.columnKey || null);
        });

        input.addEventListener('click', () => {
            syncGridSelection(Number(input.dataset.rowIndex), input.dataset.columnKey || null);
        });

        input.addEventListener('change', () => {
            const rowIndex = Number(input.dataset.rowIndex);
            const columnKey = input.dataset.columnKey;
            const row = model.rows[rowIndex];
            const cell = row?.cells.find((candidate) => candidate.key === columnKey);
            if (!row || !cell) return;

            const didUpdate = updateAttributeFeatureProperty(activeInfo.id, rowIndex, columnKey, input.value, cell.rawValue);
            if (!didUpdate) return;

            syncGridSelection(rowIndex, columnKey);
            updateDataContent();
        });
    });
}

function renderAttributeView() {
    syncActiveAttributeLayer();

    const mobileContainer = document.getElementById('attributeContent');
    const mobileSelector = document.getElementById('attributeLayerSelect');
    const mobileSummary = document.getElementById('attributeSummary');
    const desktopContainer = document.getElementById('desktopAttributeContent');
    const desktopSelector = document.getElementById('desktopAttributeLayerSelect');
    const desktopSummary = document.getElementById('desktopAttributeSummary');
    const desktopToggleLabel = document.getElementById('desktopAttributeToggleLabel');

    const selectors = [mobileSelector, desktopSelector].filter(Boolean);
    const summaries = [mobileSummary, desktopSummary].filter(Boolean);
    const containers = [mobileContainer, desktopContainer].filter(Boolean);
    if (!selectors.length || !containers.length) return;

    const candidateInfos = tocLayers.map((layer) => state.getLayerInfo(layer)).filter(Boolean);

    if (!candidateInfos.length) {
        selectors.forEach((selector) => {
            selector.innerHTML = '';
            selector.disabled = true;
        });
        summaries.forEach((summary) => {
            summary.textContent = 'No layer selected';
        });
        if (desktopToggleLabel) desktopToggleLabel.textContent = 'No layer selected';
        containers.forEach((container) => {
            container.innerHTML = '<div class="attribute-empty">Select a layer to inspect its attributes.</div>';
        });
        return;
    }

    const activeAttributeLayerId = getActiveAttributeLayerId();
    const safeActiveId = candidateInfos.some((info) => info.id === activeAttributeLayerId)
        ? activeAttributeLayerId
        : candidateInfos[0].id;
    setActiveAttributeLayerId(safeActiveId);

    const optionMarkup = candidateInfos.map((info) => `
        <option value="${escapeHtml(info.id)}" ${info.id === safeActiveId ? 'selected' : ''}>${escapeHtml(info.displayName || info.id)}</option>
    `).join('');

    selectors.forEach((selector) => {
        selector.disabled = candidateInfos.length === 1;
        selector.innerHTML = optionMarkup;
        selector.value = safeActiveId;
    });

    const activeInfo = candidateInfos.find((info) => info.id === safeActiveId) || candidateInfos[0];
    const selectedFeatureIds = state.getSelectedFeatureIds(activeInfo.id);
    const selectedFeatureId = selectedFeatureIds[0] || null;
    const mode = getActiveAttributeMode();
    const model = getAttributeModel(activeInfo, {
        maxRows: 25,
        mode,
        selectedFeatureIds,
    });
    const activeDesktopAttributeRow = model.rows.findIndex((row) => row.id === selectedFeatureId);
    const totalFeatureCount = activeInfo.geometry?.featureCount || model.filteredFromTotalRows || model.totalRows || 0;
    const visibleFeatureCount = model.totalRows || 0;
    const summaryPrefix = mode === 'selected'
        ? `${visibleFeatureCount} selected of ${totalFeatureCount}`
        : `${visibleFeatureCount} feature${visibleFeatureCount === 1 ? '' : 's'}`;
    const summaryText = `${summaryPrefix} · ${model.columns.length} field${model.columns.length === 1 ? '' : 's'}`;

    summaries.forEach((summary) => {
        summary.textContent = summaryText;
    });
    if (desktopToggleLabel) {
        const labelCount = mode === 'selected' ? visibleFeatureCount : totalFeatureCount;
        const labelText = mode === 'selected'
            ? `${labelCount} selected`
            : (labelCount ? `${labelCount} feature${labelCount === 1 ? '' : 's'}` : 'No attributes');
        desktopToggleLabel.textContent = labelText;
    }

    syncAttributeModeButtons();

    if (!model.totalRows) {
        const emptyMessage = mode === 'selected'
            ? 'No selected features in this layer yet.'
            : 'This layer does not have feature attributes to display yet.';
        containers.forEach((container) => {
            container.innerHTML = `<div class="attribute-empty">${emptyMessage}</div>`;
        });
        return;
    }

    const desktopHead = model.columns.map((column) => `<th>${escapeHtml(column)}</th>`).join('');
    const desktopRows = model.rows.map((row) => {
        const isActiveRow = row.index === activeDesktopAttributeRow;
        return `
            <tr class="${isActiveRow ? 'is-selected-row' : ''}" data-row-index="${row.index}">
                <td class="attribute-row-index">${row.index + 1}</td>
                ${row.cells.map((cell) => {
                    const isActiveCell = isActiveRow && cell.key === activeDesktopAttributeCell;
                    return `
                        <td class="attribute-grid-cell ${isActiveCell ? 'is-selected-cell' : ''}" data-row-index="${row.index}" data-column-key="${escapeHtml(cell.key)}">
                            <input
                                class="attribute-grid-input"
                                type="text"
                                value="${escapeHtml(cell.editValue)}"
                                data-row-index="${row.index}"
                                data-column-key="${escapeHtml(cell.key)}"
                                aria-label="Edit ${escapeHtml(cell.key)} for row ${row.index + 1}"
                            />
                        </td>
                    `;
                }).join('')}
                <td class="attribute-row-action"><button type="button" class="attribute-row-button" data-feature-index="${row.index}">Zoom</button></td>
            </tr>
        `;
    }).join('');

    const mobileCards = model.rows.map((row) => `
        <article class="attribute-card">
            <div class="attribute-card-header">
                <div>
                    <div class="attribute-card-title">${escapeHtml(row.title)}</div>
                    <div class="attribute-card-meta">${escapeHtml(row.geometryType)} · Row ${row.index + 1}</div>
                </div>
                <button type="button" class="attribute-row-button" data-feature-index="${row.index}">Zoom</button>
            </div>
            <dl class="attribute-card-list">
                ${row.cells.map((cell) => `<div><dt>${escapeHtml(cell.key)}</dt><dd>${escapeHtml(cell.value)}</dd></div>`).join('')}
            </dl>
        </article>
    `).join('');

    if (desktopContainer) {
        desktopContainer.innerHTML = `
            <div class="attribute-shell attribute-shell-desktop">
                <div class="attribute-table-wrap attribute-table-wrap-desktop">
                    <table class="attribute-table attribute-table-desktop">
                        <thead>
                            <tr>
                                <th>#</th>
                                ${desktopHead}
                                <th></th>
                            </tr>
                        </thead>
                        <tbody>${desktopRows}</tbody>
                    </table>
                </div>
                ${model.hasMoreRows ? `<div class="attribute-footnote">Showing first ${model.visibleRows} of ${model.totalRows} features for speed.</div>` : ''}
            </div>
        `;
        wireAttributeZoomButtons(desktopContainer, activeInfo, model);
        wireDesktopAttributeGrid(desktopContainer, activeInfo, model);
    }

    if (mobileContainer) {
        mobileContainer.innerHTML = `
            <div class="attribute-shell">
                <div class="attribute-cards">${mobileCards}</div>
                ${model.hasMoreRows ? `<div class="attribute-footnote">Showing first ${model.visibleRows} of ${model.totalRows} features for speed.</div>` : ''}
            </div>
        `;
        wireAttributeZoomButtons(mobileContainer, activeInfo, model);
    }
}

function openLayerProperties(layerOrId) {
    const info = state.getLayerInfo(layerOrId);
    if (!info) return;

    const title = document.getElementById('layerPropertiesTitle');
    const body = document.getElementById('layerPropertiesBody');
    if (!title || !body) return;

    title.textContent = `${info.geometryType || 'Layer'} · ${info.id}`;

    const metadataRows = [];
    if (info.provenance?.metadata?.name) metadataRows.push(['Created By', info.provenance.metadata.name]);
    if (info.provenance?.metadata?.timestamp) metadataRows.push(['Timestamp', info.provenance.metadata.timestamp]);
    if (info.source?.parentLayerId) metadataRows.push(['Parent Layer', info.source.parentLayerId]);
    metadataRows.push(['Visible', info.ui?.visible ? 'Yes' : 'No']);

    const sourceRows = [];
    if (info.source?.kind) sourceRows.push(['Source Type', info.source.label || info.source.kind]);
    if (info.source?.input) sourceRows.push(['Input', info.source.input]);
    if (info.source?.provider) sourceRows.push(['Provider', info.source.provider]);
    const importSummary = info.source?.importSummary || info.properties?.importSummary;
    if (importSummary) {
        sourceRows.push(['Imported Features', `${importSummary.importedCount}`]);
        if (importSummary.skippedCount) sourceRows.push(['Skipped Rows', `${importSummary.skippedCount}`]);
        if (importSummary.detectedColumns?.lat && importSummary.detectedColumns?.lon) {
            sourceRows.push(['Detected Columns', `${importSummary.detectedColumns.lat}, ${importSummary.detectedColumns.lon}`]);
        }
    }

    const geometryRows = [];
    geometryRows.push(['Geometry Type', info.geometry?.type || info.geometryType || 'Unknown']);
    geometryRows.push(['Feature Count', `${info.geometry?.featureCount || 0}`]);
    if (info.bounds) {
        geometryRows.push(['Bounds', info.bounds.toBBoxString ? info.bounds.toBBoxString() : 'Available']);
    }

    const layerObjForHealth = state.getLayer(info.id);
    const layerGeojsonForHealth = layerObjForHealth && typeof layerObjForHealth.toGeoJSON === 'function'
        ? layerObjForHealth.toGeoJSON()
        : null;
    const health = inspectGeometryHealth(layerGeojsonForHealth, typeof turf !== 'undefined' ? turf : globalThis.turf);
    const healthBadgeLabel = health.status === 'healthy'
        ? 'Healthy'
        : (health.status === 'warning' ? 'Warnings' : 'Issues Found');
    const healthRows = [
        ['Status', `<span class="geometry-health-badge is-${health.status}">${healthBadgeLabel}</span>`],
        ['Self-Intersections', `${health.selfIntersectionCount}`],
        ['Unclosed Rings', `${health.unclosedRingCount}`],
        ['Null Geometries', `${health.nullGeometryCount}`],
        ['Out-of-Range WGS84 Coords', `${health.outOfRangeCoordCount}`],
    ];
    const healthIssuesHtml = health.issues.length
        ? `<ul class="properties-warnings mt-2">${health.issues.slice(0, 8).map((issue) => `<li>${escapeHtml(issue.message)}</li>`).join('')}</ul>`
        : '';

    const history = info.provenance?.history || info.history || [];
    const historyList = history.length
        ? `<ol class="properties-history">${history.map((entry) => `<li><strong>${entry.name || 'Unknown step'}</strong>${entry.timestamp ? ` <span class="text-muted">${entry.timestamp}</span>` : ''}${entry.parentLayerId ? `<div class="properties-note">from ${entry.parentLayerId}</div>` : ''}</li>`).join('')}</ol>`
        : '<p class="properties-empty">No tool history recorded yet.</p>';

    const activeReplayTargetId = state.getActiveLayerId() || info.id;
    const workflowRecipe = typeof state.getLayerWorkflowExpression === 'function'
        ? state.getLayerWorkflowExpression(layer, { targetLayerId: activeReplayTargetId })
        : null;
    const workflowRecipeHtml = workflowRecipe
        ? `
            <pre class="properties-json" id="layerWorkflowRecipeJson">${escapeHtml(JSON.stringify(workflowRecipe, null, 2))}</pre>
            <div class="d-flex align-items-center gap-2 mt-2">
                <button type="button" class="btn btn-sm btn-primary" id="replayWorkflowRecipeBtn">
                    Replay Recipe on Active Layer (${escapeHtml(activeReplayTargetId)})
                </button>
                <span class="properties-note" id="replayWorkflowStatus"></span>
            </div>
        `
        : '<p class="properties-empty">No executable workflow steps recorded on this layer.</p>';

    const importWarnings = Array.isArray(importSummary?.warnings) && importSummary.warnings.length
        ? `<ul class="properties-warnings">${importSummary.warnings.map((warning) => `<li>${warning}</li>`).join('')}</ul>`
        : '<p class="properties-empty">No import warnings.</p>';

    const comparisonMeta = getComparisonSummaryMeta(
        info?.metadata?.comparison || info?.provenance?.metadata?.comparison
    );
    const comparisonSectionHtml = comparisonMeta
        ? `
        <section class="properties-section">
            <h6>A/B Comparison &amp; Visual Diff Legend</h6>
            <div class="comparison-legend-bar mb-2">
                ${comparisonMeta.legendItems
                    .map(
                        (item) => `
                    <button type="button" class="comparison-legend-pill ${item.present ? '' : 'is-empty'}" data-comparison-role="${escapeHtml(item.role)}" title="Isolate ${escapeHtml(item.label)}">
                        <span class="comparison-swatch" style="background:${escapeHtml(item.color)}"></span>
                        <span>${escapeHtml(item.label)}</span>
                        <span class="comparison-area-note">${item.areaSqm.toLocaleString()} m²</span>
                    </button>
                `
                    )
                    .join('')}
                <button type="button" class="comparison-legend-pill" data-comparison-role="all" title="Clear component filter">
                    <span>Show All</span>
                </button>
            </div>
            ${renderKeyValueTable(
                [
                    ['Baseline (Layer A)', `${comparisonMeta.layerAId} (${comparisonMeta.areaASqm.toLocaleString()} m²)`],
                    ['Candidate (Layer B)', `${comparisonMeta.layerBId} (${comparisonMeta.areaBSqm.toLocaleString()} m²)`],
                    ['Overlap (A ∩ B)', `${comparisonMeta.intersectionAreaSqm.toLocaleString()} m²`],
                    ['Only in A (A - B)', `${comparisonMeta.onlyInAAreaSqm.toLocaleString()} m²`],
                    ['Only in B (B - A)', `${comparisonMeta.onlyInBAreaSqm.toLocaleString()} m²`],
                    ['Area Delta (B - A)', comparisonMeta.deltaBadgeText],
                    ['Jaccard Overlap', comparisonMeta.overlapBadgeText],
                ],
                'No comparison metrics.'
            )}
        </section>
    `
        : '';

    body.innerHTML = `
        <section class="properties-section">
            <h6>Metadata</h6>
            ${renderKeyValueTable(metadataRows, 'No metadata recorded.')}
        </section>
        <section class="properties-section">
            <h6>Source</h6>
            ${renderKeyValueTable(sourceRows, 'No source details available.')}
        </section>
        <section class="properties-section">
            <h6>Geometry</h6>
            ${renderKeyValueTable(geometryRows, 'No geometry details available.')}
        </section>
        <section class="properties-section">
            <h6>Geometry Health</h6>
            ${renderKeyValueTable(healthRows, 'No health checks available.')}
            ${healthIssuesHtml}
        </section>
        ${comparisonSectionHtml}
        <section class="properties-section">
            <h6>Tool History</h6>
            ${historyList}
        </section>
        <section class="properties-section">
            <h6>Workflow Recipe (swb.spatial-expression.v1)</h6>
            ${workflowRecipeHtml}
        </section>
        <section class="properties-section">
            <h6>Properties</h6>
            <pre class="properties-json">${escapeHtml(JSON.stringify(info.properties || {}, null, 2))}</pre>
        </section>
        <section class="properties-section">
            <h6>Import Warnings</h6>
            ${importWarnings}
        </section>
    `;

    Array.from(body.querySelectorAll('[data-comparison-role]')).forEach((pill) => {
        pill.addEventListener('click', () => {
            selectComparisonRoleFeatures(layer, pill.dataset.comparisonRole);
        });
    });

    const replayBtn = document.getElementById('replayWorkflowRecipeBtn');
    if (replayBtn && workflowRecipe) {
        replayBtn.addEventListener('click', async () => {
            const statusEl = document.getElementById('replayWorkflowStatus');
            const targetId = state.getActiveLayerId() || info.id;
            try {
                if (statusEl) statusEl.textContent = 'Replaying...';
                const replayResult = await replayLayerWorkflowOnActiveLayer(layer, targetId);
                if (statusEl) {
                    statusEl.textContent = replayResult?.ok
                        ? `Replayed ${replayResult.steps.length} step(s).`
                        : `Replay failed at ${replayResult?.failedStep || 'step'}.`;
                }
            } catch (err) {
                if (statusEl) statusEl.textContent = err.message || 'Replay failed.';
            }
        });
    }

    const modalEl = document.getElementById('layerPropertiesModal');
    if (modalEl && typeof bootstrap !== 'undefined') {
        const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
        modal.show();
    }
}

async function replayLayerWorkflowOnActiveLayer(layerOrId, explicitTargetLayerId = null) {
    const layer = typeof layerOrId === 'string' ? state.getLayer(layerOrId) : layerOrId;
    if (!layer || typeof state.getLayerWorkflowExpression !== 'function') return null;
    const info = state.getLayerInfo(layer);
    const targetId = explicitTargetLayerId || state.getActiveLayerId() || info?.id || null;
    const expressionToRun = state.getLayerWorkflowExpression(layer, { targetLayerId: targetId });
    if (!expressionToRun) return null;

    const replayResult = await replayToolHistory({
        expression: expressionToRun,
        execute: async ({ tool: toolKey, params }) => {
            const toolInstance = Object.values(loadedTools).find((t) => t?.constructor?.name === toolKey || t?.name === toolKey);
            if (!toolInstance) {
                return { ok: false, error: `Tool not loaded: ${toolKey}` };
            }
            const out = await toolInstance.run(params, {
                state: state.getState(),
                getLayer: state.getLayer,
                listLayers: state.listLayers,
                applyResult: state.applyResult,
                setSelectedFeatureIds: state.setSelectedFeatureIds,
            });
            const code = toolInstance.getStatus()?.code ?? 0;
            const addedList = Array.isArray(out?.added)
                ? out.added.map((id) => (typeof id === 'string' ? { id } : id))
                : [];
            return {
                ok: code === 0,
                output: out,
                state: { layers: state.listLayers(), added: addedList },
            };
        },
    });
    bindAllLayerSelectionInteractions();
    updateDataContent();
    return replayResult;
}

function selectComparisonRoleFeatures(layerOrId, role) {
    const layer = typeof layerOrId === 'string' ? state.getLayer(layerOrId) : layerOrId;
    if (!layer) return [];
    const layerId = state.ensureStableId(layer);
    state.setActiveLayerId(layerId);

    if (!role || role === 'all') {
        state.clearSelectedFeatureIds(layerId);
        refreshSidebarState();
        return [];
    }

    const matchingIds = [];
    getAttributeLayerTargets(layer).forEach((target, index) => {
        const targetRole = target?.feature?.properties?.comparisonRole || null;
        if (targetRole === role) {
            const featureId = getFeatureSelectionId(target, layerId, index);
            if (featureId) matchingIds.push(featureId);
        }
    });

    const currentSelected = state.getSelectedFeatureIds(layerId);
    const sameSelection = matchingIds.length > 0
        && matchingIds.length === currentSelected.length
        && matchingIds.every((id) => currentSelected.includes(id));

    if (sameSelection) {
        state.clearSelectedFeatureIds(layerId);
    } else {
        state.setSelectedFeatureIds(layerId, matchingIds);
    }

    refreshSidebarState();
    return state.getSelectedFeatureIds(layerId);
}

function selectGroupFeatures(layerOrId, groupId) {
    const layer = typeof layerOrId === 'string' ? state.getLayer(layerOrId) : layerOrId;
    if (!layer) return [];
    const layerId = state.ensureStableId(layer);
    state.setActiveLayerId(layerId);

    const matchingIds = [];
    getAttributeLayerTargets(layer).forEach((target, index) => {
        const rawGroupId = target?.feature?.properties?.groupId ?? null;
        const matches = groupId === '__ungrouped__'
            ? (rawGroupId === null || rawGroupId === undefined || rawGroupId === '')
            : rawGroupId === groupId;
        if (matches) {
            const featureId = getFeatureSelectionId(target, layerId, index);
            if (featureId) matchingIds.push(featureId);
        }
    });

    const currentSelected = state.getSelectedFeatureIds(layerId);
    const sameSelection = matchingIds.length > 0
        && matchingIds.length === currentSelected.length
        && matchingIds.every((id) => currentSelected.includes(id));

    if (sameSelection) {
        state.clearSelectedFeatureIds(layerId);
    } else {
        state.setSelectedFeatureIds(layerId, matchingIds);
    }

    refreshSidebarState();
    return state.getSelectedFeatureIds(layerId);
}

function renderKeyValueTable(rows, emptyMessage) {
    if (!rows.length) return `<p class="properties-empty">${emptyMessage}</p>`;
    return `<table class="properties-table"><tbody>${rows.map(([key, value]) => `<tr><th>${escapeHtml(String(key))}</th><td>${escapeHtml(String(value))}</td></tr>`).join('')}</tbody></table>`;
}

function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function zoomToLayer(layerOrId) {
    const layer = typeof layerOrId === 'string' ? state.getLayer(layerOrId) : layerOrId;
    const bounds = state.getLayerBounds(layer);
    if (bounds && typeof map.fitBounds === 'function') {
        map.fitBounds(bounds, { padding: [32, 32] });
        return true;
    }

    try {
        if (layer && typeof layer.getLatLng === 'function') {
            map.setView(layer.getLatLng(), Math.max(map.getZoom(), 14));
            return true;
        }
    } catch (_) {}

    return false;
}

function zoomToSelection() {
    const highlightedTargets = [];

    tocLayers.forEach((layer) => {
        const layerId = state.ensureStableId(layer);
        const selectedFeatureIds = state.getSelectedFeatureIds(layerId);
        if (!selectedFeatureIds.length) return;

        getAttributeLayerTargets(layer).forEach((target, index) => {
            const featureId = getFeatureSelectionId(target, layerId, index);
            if (featureId && selectedFeatureIds.includes(featureId)) {
                highlightedTargets.push(target);
            }
        });
    });

    if (highlightedTargets.length) {
        const group = L.featureGroup(highlightedTargets.filter((layer) => state.getLayerBounds(layer)));
        if (group.getLayers().length) {
            map.fitBounds(group.getBounds(), { padding: [32, 32] });
            return true;
        }
        return zoomToLayer(highlightedTargets[0]);
    }

    return zoomToLayer(state.getActiveLayerId());
}

function renderImportSummary(summary) {
    const container = document.getElementById('importSummary');
    if (!container) return;

    if (!summary) {
        container.innerHTML = '';
        container.classList.add('hidden');
        return;
    }

    const warningList = (summary.warnings || []).length
        ? `<ul>${summary.warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join('')}</ul>`
        : '<p class="mb-0">No warnings.</p>';

    container.classList.remove('hidden');
    container.innerHTML = `
        <div class="import-summary-card">
            <div class="import-summary-header">
                <div>
                    <strong>Import Summary</strong>
                    <div class="import-summary-file">${escapeHtml(summary.fileName || 'Imported data')}</div>
                </div>
                <button type="button" class="toc-action" id="dismissImportSummary" aria-label="Dismiss import summary">
                    <i class="fas fa-times"></i>
                </button>
            </div>
            <div class="import-summary-grid">
                <div><span>Imported</span><strong>${summary.importedCount}</strong></div>
                <div><span>Skipped</span><strong>${summary.skippedCount}</strong></div>
                <div><span>Format</span><strong>${escapeHtml(summary.fileType || 'unknown')}</strong></div>
                <div><span>Coordinates</span><strong>${escapeHtml(summary.detectedColumns?.lat || '—')} / ${escapeHtml(summary.detectedColumns?.lon || '—')}</strong></div>
            </div>
            <div class="import-summary-warnings">
                <h6>Warnings</h6>
                ${warningList}
            </div>
        </div>
    `;

    const dismiss = document.getElementById('dismissImportSummary');
    if (dismiss) dismiss.addEventListener('click', () => renderImportSummary(null));
}

function renderToc() {
    const tocContent = document.getElementById('tocContent');
    if (!tocContent) return;
    tocContent.innerHTML = '';

    const prefs = getWorkspacePreferences();
    const useHierarchy = prefs.groupTocLayers !== false && typeof state.getTocLayerHierarchy === 'function';
    const tocEntries = useHierarchy
        ? state.getTocLayerHierarchy()
        : tocLayers.map((layer) => ({
            id: state.ensureStableId(layer),
            layer,
            info: state.getLayerInfo(layer),
            parentLayerId: null,
            depth: 0,
            childIds: [],
            hasChildren: false,
            collapsed: false,
            hiddenByCollapsedAncestor: false,
        }));

    tocEntries.forEach((entry) => {
        const layer = entry.layer;
        const stableId = entry.id || state.ensureStableId(layer);
        const info = entry.info || state.getLayerInfo(layer);
        const history = getLayerHistorySummary(layer);
        const sourceBadge = getLayerSourceBadge(layer);
        const menuOpen = openLayerMenuId === stableId;

        const isActive = state.getActiveLayerId() === stableId;
        const visualState = getLayerSelectionVisualState({ isSelected: false, isActive });
        const featureSelection = getLayerSelectionFeatureIds({
            featureIds: state.getSelectedFeatureIds(stableId),
            totalFeatureCount: info?.geometry?.featureCount || 0,
        });

        const itemClasses = [
            'layer-message',
            ...visualState.tocClasses,
            menuOpen ? 'menu-open' : '',
            entry.depth > 0 ? 'layer-message-child' : '',
            entry.hasChildren ? 'layer-message-parent' : '',
            entry.hiddenByCollapsedAncestor ? 'hidden' : '',
        ].filter(Boolean).join(' ');

        const item = document.createElement('div');
        item.className = itemClasses;
        item.id = `message-${stableId}`;
        item.dataset.layerId = stableId;
        if (entry.parentLayerId) {
            item.dataset.parentLayerId = entry.parentLayerId;
        }
        if (entry.depth > 0) {
            item.dataset.depth = String(entry.depth);
            item.style.marginLeft = `${Math.min(entry.depth, 3) * 14}px`;
            item.style.borderLeft = '2px solid rgba(56, 189, 248, 0.35)';
        }
        item.tabIndex = 0;
        item.setAttribute('aria-label', `Layer ${getLayerLabel(layer, info?.label)}`);

        const row = document.createElement('div');
        row.className = 'layer-row';

        const left = document.createElement('div');
        left.className = 'layer-row-main';

        if (entry.hasChildren) {
            const groupToggle = document.createElement('button');
            groupToggle.type = 'button';
            groupToggle.className = 'layer-group-toggle';
            groupToggle.setAttribute(
                'aria-label',
                `${entry.collapsed ? 'Expand' : 'Collapse'} derived layers for ${getLayerLabel(layer, info?.label)}`
            );
            groupToggle.setAttribute('aria-expanded', entry.collapsed ? 'false' : 'true');
            groupToggle.title = entry.collapsed ? 'Show derived layers' : 'Hide derived layers';
            groupToggle.innerHTML = `<i class="fas fa-chevron-${entry.collapsed ? 'right' : 'down'}"></i>`;
            groupToggle.addEventListener('click', (event) => {
                event.stopPropagation();
                state.toggleLayerGroupCollapsed(stableId);
                renderToc();
            });
            left.appendChild(groupToggle);
        }

        const textWrap = document.createElement('div');
        textWrap.className = 'layer-text';

        const title = document.createElement('div');
        title.className = 'layer-title';
        title.textContent = getLayerLabel(layer, info?.label);
        title.title = `${getLayerLabel(layer, info?.label)} · ${stableId}`;
        title.addEventListener('dblclick', (event) => {
            event.stopPropagation();
            beginRenameLayer(layer, title);
        });

        const meta = document.createElement('div');
        meta.className = 'layer-meta';
        meta.textContent = [
            visualState.label,
            featureSelection.summary,
            info?.geometry?.label || getGeometryLabel(info?.geometryType),
            sourceBadge.label,
        ].filter(Boolean).join(' · ');

        const badges = document.createElement('div');
        badges.className = 'layer-badges';

        const sourceEl = document.createElement('span');
        sourceEl.className = `layer-badge source-${sourceBadge.tone}`;
        sourceEl.textContent = sourceBadge.label;

        const typeEl = document.createElement('span');
        typeEl.className = 'layer-badge layer-badge-type';
        typeEl.textContent = getGeometryLabel(info?.geometryType);

        badges.appendChild(sourceEl);
        badges.appendChild(typeEl);

        if (entry.hasChildren) {
            const groupBadge = document.createElement('span');
            groupBadge.className = 'layer-badge layer-badge-group';
            groupBadge.textContent = `${entry.childIds.length} derived`;
            badges.appendChild(groupBadge);
        }

        const comparisonMeta = getComparisonSummaryMeta(
            info?.metadata?.comparison || info?.provenance?.metadata?.comparison
        );
        if (comparisonMeta) {
            const compBadge = document.createElement('span');
            compBadge.className = 'layer-badge layer-badge-comparison';
            compBadge.textContent = comparisonMeta.overlapBadgeText;
            compBadge.title = `${comparisonMeta.overlapBadgeText} (${comparisonMeta.deltaBadgeText})`;
            badges.appendChild(compBadge);
        }

        const groupMeta = getGroupSummaryMeta(
            info?.metadata?.result || info?.provenance?.metadata?.result
        );
        if (groupMeta) {
            const grpBadge = document.createElement('span');
            grpBadge.className = 'layer-badge layer-badge-comparison';
            grpBadge.textContent = groupMeta.badgeText;
            grpBadge.title = `${groupMeta.groupCount} group(s), ${groupMeta.ungroupedCount} ungrouped`;
            badges.appendChild(grpBadge);
        }

        textWrap.appendChild(title);
        textWrap.appendChild(meta);
        textWrap.appendChild(badges);
        if (state.getSelectedFeatureIds(stableId).length) {
            textWrap.appendChild(createClearFeatureSelectionButton(stableId, state, refreshSidebarState));
        }

        const symbology = state.getLayerSymbology(layer);
        const styleLegend = symbology && createStyleLegend(
            symbology, drawStyleGuard.getDomain(layer, symbology, info?.geojson), info?.geometry?.type || info?.geometryType
        );
        if (styleLegend) textWrap.appendChild(styleLegend);

        if (comparisonMeta) {
            const legendBar = document.createElement('div');
            legendBar.className = 'layer-comparison-legend';
            legendBar.setAttribute('aria-label', symbology ? 'Comparison selection controls' : 'Comparison diff legend');

            comparisonMeta.legendItems.forEach((legendItem) => {
                const pill = document.createElement('button');
                pill.type = 'button';
                pill.className = `comparison-legend-pill ${legendItem.present ? '' : 'is-empty'}`.trim();
                pill.dataset.comparisonRole = legendItem.role;
                pill.title = `${legendItem.label}: ${legendItem.areaSqm.toLocaleString()} m² (click to isolate)`;
                if (!symbology) {
                    const swatch = document.createElement('span');
                    swatch.className = 'comparison-swatch';
                    swatch.style.backgroundColor = legendItem.color;
                    pill.appendChild(swatch);
                }
                const label = document.createElement('span');
                label.textContent = legendItem.shortLabel;
                pill.appendChild(label);
                pill.addEventListener('click', (event) => {
                    event.stopPropagation();
                    selectComparisonRoleFeatures(layer, legendItem.role);
                });
                legendBar.appendChild(pill);
            });

            const deltaEl = document.createElement('span');
            deltaEl.className = 'comparison-delta-tag';
            deltaEl.textContent = comparisonMeta.deltaBadgeText;
            legendBar.appendChild(deltaEl);

            textWrap.appendChild(legendBar);
        } else if (groupMeta && groupMeta.legendItems.length) {
            const legendBar = document.createElement('div');
            legendBar.className = 'layer-comparison-legend';
            legendBar.setAttribute('aria-label', symbology ? 'Group selection controls' : 'Group symbology legend');

            groupMeta.legendItems.forEach((item) => {
                const pill = document.createElement('button');
                pill.type = 'button';
                pill.className = 'comparison-legend-pill';
                pill.dataset.groupId = item.groupId;
                pill.title = `${item.label}: ${item.featureCount} feature(s) (click to isolate)`;
                if (!symbology) {
                    const swatch = document.createElement('span');
                    swatch.className = 'comparison-swatch';
                    swatch.style.backgroundColor = item.color;
                    pill.appendChild(swatch);
                }
                const label = document.createElement('span');
                label.textContent = `${item.label} (${item.featureCount})`;
                pill.appendChild(label);
                pill.addEventListener('click', (event) => {
                    event.stopPropagation();
                    selectGroupFeatures(layer, item.groupId);
                });
                legendBar.appendChild(pill);
            });

            textWrap.appendChild(legendBar);
        }

        left.appendChild(textWrap);

        const menuWrap = document.createElement('div');
        const visibilityButton = document.createElement('button');
        visibilityButton.type = 'button';
        visibilityButton.className = 'layer-visibility-toggle';
        const isVisible = state.isLayerVisible(layer);
        visibilityButton.setAttribute('aria-label', `${isVisible ? 'Hide' : 'Show'} ${getLayerLabel(layer, info?.label)}`);
        visibilityButton.setAttribute('aria-pressed', isVisible ? 'true' : 'false');
        visibilityButton.title = isVisible ? 'Hide layer' : 'Show layer';
        visibilityButton.innerHTML = `<i class="fas fa-eye${isVisible ? '' : '-slash'}"></i>`;
        visibilityButton.addEventListener('click', (event) => {
            event.stopPropagation();
            state.setLayerVisibility(layer, !state.isLayerVisible(layer));
            refreshSidebarState();
            recordWorkspaceHistory('Toggle visibility');
        });

        menuWrap.className = 'layer-menu-wrap';
        menuWrap.addEventListener('click', (event) => event.stopPropagation());

        const menuButton = document.createElement('button');
        menuButton.type = 'button';
        menuButton.className = 'layer-menu-trigger';
        menuButton.setAttribute('aria-label', `Open actions for ${getLayerLabel(layer, info?.label)}`);
        menuButton.setAttribute('aria-haspopup', 'menu');
        menuButton.setAttribute('aria-expanded', menuOpen ? 'true' : 'false');
        menuButton.innerHTML = '<i class="fa-solid fa-ellipsis"></i>';
        menuButton.addEventListener('click', () => toggleLayerMenu(stableId));

        const menu = document.createElement('div');
        menu.className = `layer-menu ${menuOpen ? 'open' : ''}`;
        menu.setAttribute('role', 'menu');

        const metaSection = document.createElement('div');
        metaSection.className = 'layer-menu-section layer-menu-details';
        metaSection.innerHTML = `
            <div class="layer-menu-label">${escapeHtml(info?.geometry?.label || getGeometryLabel(info?.geometryType))} · ${escapeHtml(sourceBadge.label)}</div>
            <div class="layer-menu-meta">${escapeHtml(history.length ? history.join(' → ') : (info?.geometry?.type || info?.geometryType || 'Layer'))}</div>
            <div class="layer-menu-id">${escapeHtml(stableId)}</div>
        `;

        const actionList = document.createElement('div');
        actionList.className = 'layer-menu-section layer-menu-actions';
        actionList.appendChild(createActionButton('fas fa-magnifying-glass-location', 'Zoom to layer', () => {
            closeLayerMenu();
            zoomToLayer(layer);
        }));
        actionList.appendChild(createActionButton('fas fa-pen', 'Rename layer', () => {
            closeLayerMenu();
            beginRenameLayer(layer, title);
        }));
        const styleAction = createActionButton('fas fa-palette', 'Style layer', () => {
            if (drawStyleGuard.isEditing()) return;
            closeLayerMenu();
            openLayerStyleEditor({
                layer,
                layerName: getLayerLabel(layer, info?.label),
                state,
                onChange: () => {
                    bindAllLayerSelectionInteractions();
                    refreshSidebarState();
                    recordWorkspaceHistory('Style layer');
                },
            });
        });
        styleAction.disabled = drawStyleGuard.isEditing();
        if (styleAction.disabled) styleAction.title = 'Finish editing geometries before changing layer style';
        actionList.appendChild(styleAction);
        actionList.appendChild(createActionButton('fas fa-table', 'View attributes', () => {
            closeLayerMenu();
            state.setActiveLayerId(stableId);
            refreshSidebarState();
        }));
        actionList.appendChild(createActionButton('fas fa-circle-info', 'Layer properties', () => {
            closeLayerMenu();
            openLayerProperties(layer);
        }));
        if (typeof state.getLayerWorkflowExpression === 'function' && state.getLayerWorkflowExpression(layer)) {
            actionList.appendChild(createActionButton('fas fa-play', 'Replay recipe on active layer', () => {
                closeLayerMenu();
                replayLayerWorkflowOnActiveLayer(layer);
            }));
        }
        actionList.appendChild(createActionButton('fas fa-trash', 'Remove layer', () => {
            closeLayerMenu();
            removeLayerWithGuard(layer);
        }));

        menu.appendChild(metaSection);
        menu.appendChild(actionList);
        menuWrap.appendChild(menuButton);
        menuWrap.appendChild(menu);

        row.appendChild(left);
        row.appendChild(visibilityButton);
        row.appendChild(menuWrap);
        item.appendChild(row);

        item.addEventListener('click', () => {
            state.setActiveLayerId(stableId);
            refreshSidebarState();
        });

        item.addEventListener('keydown', (event) => {
            if (event.target !== item) return;
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            state.setActiveLayerId(stableId);
            refreshSidebarState();
        });

        tocContent.appendChild(item);
    });
}

function refreshSidebarState() {
    renderToc();
    updateSelectionSummary();
    renderAttributeView();
    syncMapSelectionHighlights();
}

function addToolHistoryEntry(layer, entry) {
    state.ensureToolHistory(layer, entry);
}

function setSelectedToolDocsLink(tool) {
    const docsLink = document.getElementById('selectedToolDocsLink');
    if (!docsLink) return;

    if (!tool) {
        docsLink.classList.add('hidden');
        docsLink.setAttribute('href', '#');
        docsLink.setAttribute('aria-label', 'Selected tool documentation');
        docsLink.setAttribute('title', 'Open selected tool documentation');
        return;
    }

    docsLink.href = `/tool-docs/${encodeURIComponent(tool.constructor.name)}.html`;
    docsLink.classList.remove('hidden');
    docsLink.setAttribute('aria-label', `${tool.name} documentation`);
    docsLink.setAttribute('title', `${tool.name} documentation`);
}

document.getElementById('backButton').addEventListener('click', function() {
    document.getElementById('toolSelection').style.display = 'block';
    document.getElementById('toolDetails').classList.add('hidden');
    setSelectedToolDocsLink(null);
    const statusMessage = document.getElementById('statusMessageText');
    statusMessage.textContent = '';
    document.getElementById('statusMessage').style.display = 'none';
});

// Function to get a tool instance by name
function getToolByName(name) {
    return loadedTools[name] || null;
}

// Function to update the DataContent div
function updateDataContent() {
    let content = document.getElementById('DataContent');
    // Ensure every layer has a stable id persisted into feature.properties.__id
    try {
        tocLayers.forEach((l) => state.ensureStableId(l));
    } catch (e) {
        // best-effort
    }

    let geoJsonData = JSON.stringify(drawnItems.toGeoJSON(), null, 2);
    content.innerHTML = `<code class="language-json">${Prism.highlight(geoJsonData, Prism.languages.json, 'json')}</code>`;

    const toolElement = document.getElementById('toolName');
    const toolDetails = document.getElementById('toolDetails');
    const isToolDetailsOpen = !toolDetails || !toolDetails.classList.contains('hidden');
    if (toolElement && isToolDetailsOpen) {
        let toolname = toolElement.getAttribute('tool');
        let tool = getToolByName(toolname);
        if (tool) {
            const preservedParams = typeof tool.collectParamsFromDOM === 'function'
                ? tool.collectParamsFromDOM()
                : {};
            tool.renderUI(preservedParams);
        }
    }

    refreshSidebarState();
    recordWorkspaceHistory();
}

document.addEventListener('spatial-workbench:tool-complete', function () {
    bindAllLayerSelectionInteractions();
    updateDataContent();
});

document.addEventListener('spatial-workbench:settings-updated', function (event) {
    const prefs = event?.detail || getWorkspacePreferences();
    addCartoBasemap(runtimeCartoKey, prefs.basemap);
    if (map && typeof map.setView === 'function' && Number.isFinite(prefs.defaultLat) && Number.isFinite(prefs.defaultLng)) {
        map.setView([prefs.defaultLat, prefs.defaultLng], prefs.defaultZoom || 7);
    }
    refreshSidebarState();
    recordWorkspaceHistory();
});

// Event listeners remain the same...
map.on(L.Draw.Event.CREATED, function (e) {
    let type = e.layerType,
        layer = e.layer;
    
    drawnItems.addLayer(layer);

    // Assign a stable id immediately.
    const stableId = state.registerLayer(layer);
    bindLayerSelectionInteraction(layer);
    addToolHistoryEntry(layer, {
        name: 'Draw',
        timestamp: new Date().toISOString(),
        geometryType: type,
    });

    if (!tocLayers.includes(layer)) tocLayers.push(layer);

    refreshSidebarState();
    updateDataContent();
});

map.on('draw:edited', function (e) {
    var layers = e.layers;
    layers.eachLayer(function (layer) {
        const stableId = state.registerLayer(layer);
        bindLayerSelectionInteraction(layer);
        addToolHistoryEntry(layer, {
            name: 'Edit',
            timestamp: new Date().toISOString(),
            layerId: stableId,
        });
        if (!tocLayers.includes(layer)) tocLayers.push(layer);
    });
    updateDataContent();
});

map.on('draw:deleted', function (e) {
    state.handleDrawDeleted(e.layers);
    updateDataContent();
});

map.on('layeradd', function (e) {
    let layer = e.layer;
    // Bind selection/popup interaction to any layer with a feature property
    if (layer.hasOwnProperty('feature') && layer.feature) {
        if (layer.feature.toolMetadata) {
            state.registerLayer(layer, layer?.feature?.properties?.__id);
            if (!tocLayers.includes(layer)) tocLayers.push(layer);
            const importSummary = layer.feature?.properties?.importSummary;
            if (importSummary) renderImportSummary(importSummary);
            refreshSidebarState();
        }
        bindLayerSelectionInteraction(layer);
    }
});

// Load tools dynamically and store them in the loadedTools object
let activePlannedWorkflow = null;

function openAskTheMapModal() {
    const modalEl = document.getElementById('askTheMapModal');
    if (!modalEl) return;
    if (typeof bootstrap !== 'undefined' && bootstrap.Modal) {
        const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
        modal.show();
    } else {
        modalEl.classList.add('show');
        modalEl.style.display = 'block';
    }
    const inputEl = document.getElementById('askTheMapInput');
    if (inputEl) {
        setTimeout(() => inputEl.focus(), 120);
    }
}

function renderAskTheMapPlanPreview(plan) {
    const previewEl = document.getElementById('askTheMapPreview');
    const summaryEl = document.getElementById('askTheMapSummary');
    const stepsEl = document.getElementById('askTheMapStepsList');
    const symEl = document.getElementById('askTheMapSymbologyNote');
    const editorEl = document.getElementById('askTheMapRecipeEditor');
    const runBtn = document.getElementById('askTheMapRunBtn');
    const copyBtn = document.getElementById('askTheMapCopyBtn');

    if (!plan) {
        if (previewEl) previewEl.hidden = true;
        if (runBtn) runBtn.disabled = true;
        if (copyBtn) copyBtn.disabled = true;
        return;
    }

    if (previewEl) previewEl.hidden = false;
    if (summaryEl) summaryEl.textContent = plan.summary;
    if (stepsEl) {
        const items = formatStepPreviewItems(plan.expression);
        stepsEl.innerHTML = items.map((item) => `
            <li class="ask-map-step-item">
                <div><span class="ask-map-step-tool">${escapeHtml(item.tool)}</span> <span class="text-muted">(${escapeHtml(item.id)})</span></div>
                <div class="text-light mt-1">${item.paramPairs.map((pair) => pair.includes('$ref(') ? `<span class="ask-map-ref-badge">${escapeHtml(pair)}</span>` : escapeHtml(pair)).join(' · ') || 'No parameters'}</div>
            </li>
        `).join('');
    }
    if (symEl) {
        if (plan.symbology) {
            symEl.hidden = false;
            symEl.textContent = `Symbology (swb.style.v1): ${plan.symbology.mode || 'single'}${plan.symbology.field ? ` by "${plan.symbology.field}"` : ''}${plan.symbology.palette ? ` (${plan.symbology.palette})` : ''}`;
        } else {
            symEl.hidden = true;
        }
    }
    if (editorEl) {
        editorEl.value = JSON.stringify(plan.expression, null, 2);
    }
    if (runBtn) runBtn.disabled = false;
    if (copyBtn) copyBtn.disabled = false;
}

async function generateAskTheMapPlan(promptText) {
    const statusEl = document.getElementById('askTheMapStatus');
    const generateBtn = document.getElementById('askTheMapGenerateBtn');
    const trimmed = String(promptText || '').trim();
    if (!trimmed) return;

    if (statusEl) {
        statusEl.className = 'small mb-2 text-info';
        statusEl.textContent = 'Planning workflow against active layers and tool schemas...';
    }
    if (generateBtn) generateBtn.disabled = true;

    try {
        const listed = state.listLayers();
        const catalogLayers = listed.map((entry) => {
            const layerObj = state.getLayer(entry.id);
            const geojson = layerObj && typeof layerObj.toGeoJSON === 'function' ? layerObj.toGeoJSON() : null;
            return {
                id: entry.id,
                label: entry.label,
                geometryType: entry.geometryType,
                geojson,
            };
        });
        const workspaceCatalog = buildWorkspaceCatalogForPlanner({
            layers: catalogLayers,
            activeLayerId: state.getActiveLayerId(),
            selectedFeatureIds: state.getSelectedFeatureIds ? state.getSelectedFeatureIds() : [],
        });
        const toolCatalog = buildPlannerToolCatalog(toolSpecs);
        const { systemPrompt, userPrompt } = buildAskTheMapPrompts({
            userPrompt: trimmed,
            workspaceCatalog,
            toolCatalog,
        });

        const provider = getSavedProvider();
        const model = getSavedModel(provider);
        const apiKey = typeof localStorage !== 'undefined' ? (localStorage.getItem(STORAGE_KEYS.apiKey) || '') : '';
        const headers = { 'Content-Type': 'application/json' };
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

        const response = await fetch('/api/ai_structured', {
            method: 'POST',
            headers,
            body: JSON.stringify({
                systemPrompt,
                userPrompt,
                provider,
                model,
                temperature: 0.1,
                maxTokens: 1600,
            }),
        });
        const payload = await response.json();
        if (!response.ok || payload?.ok === false) {
            throw new Error(payload?.error || `Planner request failed (${response.status})`);
        }

        const validated = parseAndValidatePlannerResponse(payload, {
            allowedToolKeys: toolCatalog.map((t) => t.key),
        });
        if (!validated.ok) {
            throw new Error(validated.error);
        }

        activePlannedWorkflow = validated;
        renderAskTheMapPlanPreview(validated);
        if (statusEl) {
            statusEl.className = 'small mb-2 text-success';
            statusEl.textContent = `Plan ready (${validated.expression.steps.length} step${validated.expression.steps.length === 1 ? '' : 's'}). Review or edit JSON, then click Run Plan.`;
        }
    } catch (error) {
        activePlannedWorkflow = null;
        renderAskTheMapPlanPreview(null);
        if (statusEl) {
            statusEl.className = 'small mb-2 text-danger';
            statusEl.textContent = error.message || 'Failed to generate workflow plan.';
        }
    } finally {
        if (generateBtn) generateBtn.disabled = false;
    }
}

async function runAskTheMapPlan() {
    if (!activePlannedWorkflow) return;
    const statusEl = document.getElementById('askTheMapStatus');
    const editorEl = document.getElementById('askTheMapRecipeEditor');
    const runBtn = document.getElementById('askTheMapRunBtn');

    let expressionToRun = activePlannedWorkflow.expression;
    if (editorEl && editorEl.value.trim()) {
        try {
            const edited = JSON.parse(editorEl.value);
            const revalidated = parseAndValidatePlannerResponse({ expression: edited }, {
                allowedToolKeys: buildPlannerToolCatalog(toolSpecs).map((t) => t.key),
            });
            if (!revalidated.ok) {
                throw new Error(revalidated.error);
            }
            expressionToRun = revalidated.expression;
        } catch (err) {
            if (statusEl) {
                statusEl.className = 'small mb-2 text-danger';
                statusEl.textContent = `Invalid recipe JSON: ${err.message}`;
            }
            return;
        }
    }

    if (runBtn) runBtn.disabled = true;
    if (statusEl) {
        statusEl.className = 'small mb-2 text-info';
        statusEl.textContent = 'Running planned workflow...';
    }

    try {
        let lastAddedLayerId = null;
        const replayResult = await replayToolHistory({
            expression: expressionToRun,
            execute: async ({ tool: toolKey, params }) => {
                const toolInstance = Object.values(loadedTools).find((t) => t?.constructor?.name === toolKey || t?.name === toolKey);
                if (!toolInstance) {
                    return { ok: false, error: `Tool not loaded: ${toolKey}` };
                }
                const out = await toolInstance.run(params, {
                    state: state.getState(),
                    getLayer: state.getLayer,
                    listLayers: state.listLayers,
                    applyResult: state.applyResult,
                    setSelectedFeatureIds: state.setSelectedFeatureIds,
                });
                const addedIds = Array.isArray(out?.added) ? out.added : [];
                if (addedIds.length) {
                    lastAddedLayerId = addedIds[addedIds.length - 1];
                }
                return {
                    ok: out !== false && toolInstance.getStatus()?.code === 0,
                    output: out || null,
                    state: {
                        added: addedIds.map((id) => ({ id })),
                    },
                };
            },
        });

        if (!replayResult.ok) {
            throw new Error(`Step "${replayResult.failedStep || 'unknown'}" failed during execution.`);
        }

        if (activePlannedWorkflow.symbology && lastAddedLayerId && typeof state.setLayerSymbology === 'function') {
            try {
                state.setLayerSymbology(lastAddedLayerId, activePlannedWorkflow.symbology);
            } catch (_) {
                // Keep output layer even if optional symbology could not be applied
            }
        }

        if (typeof recordHistorySnapshot === 'function') {
            recordHistorySnapshot('Ask the Map workflow');
        }
        if (typeof updateGeoJSONView === 'function') {
            updateGeoJSONView();
        }
        if (statusEl) {
            statusEl.className = 'small mb-2 text-success';
            statusEl.textContent = `Completed ${replayResult.steps.length} step(s).`;
        }
        const modalEl = document.getElementById('askTheMapModal');
        if (modalEl && typeof bootstrap !== 'undefined' && bootstrap.Modal) {
            const modal = bootstrap.Modal.getInstance(modalEl);
            if (modal) modal.hide();
        }
    } catch (error) {
        if (statusEl) {
            statusEl.className = 'small mb-2 text-danger';
            statusEl.textContent = error.message || 'Workflow execution failed.';
        }
    } finally {
        if (runBtn) runBtn.disabled = false;
    }
}

document.addEventListener('DOMContentLoaded', () => {
    for (const tool of instantiateTools()) {
        loadedTools[tool.constructor.name] = tool;
    }
    renderToolList(Object.values(loadedTools));

    // Render AI Settings panel
    const aiSettingsContent = document.getElementById('aiSettingsContent');
    if (aiSettingsContent) renderAISettings(aiSettingsContent);

    // Wire up AI Settings back button
    const aiSettingsBack = document.getElementById('aiSettingsBack');
    if (aiSettingsBack) {
        aiSettingsBack.addEventListener('click', () => {
            document.getElementById('aiSettingsPanel').classList.add('hidden');
            document.getElementById('toolSelection').style.display = 'block';
        });
    }

    const zoomSelectionButton = document.getElementById('zoomSelectionButton');
    if (zoomSelectionButton) {
        zoomSelectionButton.addEventListener('click', () => zoomToSelection());
    }

    const undoButton = document.getElementById('undoButton');
    if (undoButton) {
        undoButton.addEventListener('click', () => performUndo());
    }

    const redoButton = document.getElementById('redoButton');
    if (redoButton) {
        redoButton.addEventListener('click', () => performRedo());
    }
    syncHistoryButtons();

    const shareWorkspaceButton = document.getElementById('shareWorkspaceButton');
    if (shareWorkspaceButton) {
        shareWorkspaceButton.addEventListener('click', () => shareCurrentWorkspace());
    }

    const askTheMapButton = document.getElementById('askTheMapButton');
    if (askTheMapButton) {
        askTheMapButton.addEventListener('click', () => openAskTheMapModal());
    }
    const askTheMapForm = document.getElementById('askTheMapForm');
    if (askTheMapForm) {
        askTheMapForm.addEventListener('submit', (event) => {
            event.preventDefault();
            const inputEl = document.getElementById('askTheMapInput');
            generateAskTheMapPlan(inputEl ? inputEl.value : '');
        });
    }
    const askTheMapRunBtn = document.getElementById('askTheMapRunBtn');
    if (askTheMapRunBtn) {
        askTheMapRunBtn.addEventListener('click', () => runAskTheMapPlan());
    }
    const askTheMapCopyBtn = document.getElementById('askTheMapCopyBtn');
    if (askTheMapCopyBtn) {
        askTheMapCopyBtn.addEventListener('click', async () => {
            const editorEl = document.getElementById('askTheMapRecipeEditor');
            const statusEl = document.getElementById('askTheMapStatus');
            const jsonText = editorEl?.value || (activePlannedWorkflow ? JSON.stringify(activePlannedWorkflow.expression, null, 2) : '');
            if (!jsonText) return;
            try {
                if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                    await navigator.clipboard.writeText(jsonText);
                }
                if (statusEl) {
                    statusEl.className = 'small mb-2 text-success';
                    statusEl.textContent = 'Recipe JSON copied to clipboard.';
                }
            } catch (_) {
                if (statusEl) {
                    statusEl.className = 'small mb-2 text-warning';
                    statusEl.textContent = 'Copy from the editable JSON box above.';
                }
            }
        });
    }

    Array.from(document.querySelectorAll('[data-map-interaction-mode]')).forEach((button) => {
        button.addEventListener('click', () => {
            setActiveMapInteractionMode(button.dataset.mapInteractionMode);
        });
    });
    setActiveMapInteractionMode(activeMapInteractionMode);

    const measureHud = document.getElementById('measureHud');
    if (measureHud && L.DomEvent && typeof L.DomEvent.disableClickPropagation === 'function') {
        L.DomEvent.disableClickPropagation(measureHud);
    }
    const measureUndoBtn = document.getElementById('measureUndoBtn');
    if (measureUndoBtn) {
        measureUndoBtn.addEventListener('click', () => {
            measurePoints.pop();
            renderMeasurePreviewAndHud();
        });
    }
    const measureClearBtn = document.getElementById('measureClearBtn');
    if (measureClearBtn) {
        measureClearBtn.addEventListener('click', () => clearMeasureSketch());
    }
    const measureSaveLayerBtn = document.getElementById('measureSaveLayerBtn');
    if (measureSaveLayerBtn) {
        measureSaveLayerBtn.addEventListener('click', () => saveMeasureSketchAsLayer());
    }
    if (map && typeof map.on === 'function') {
        map.on('click', (e) => {
            if (!shouldMeasureForMapInteractionMode(activeMapInteractionMode)) return;
            if (!e?.latlng) return;
            measurePoints.push([Number(e.latlng.lng), Number(e.latlng.lat)]);
            renderMeasurePreviewAndHud();
        });
    }

    const handleAttributeLayerChange = (event) => {
        setActiveAttributeLayerId(event.target.value || null);
        renderAttributeView();
    };

    const attributeLayerSelect = document.getElementById('attributeLayerSelect');
    if (attributeLayerSelect) {
        attributeLayerSelect.addEventListener('change', handleAttributeLayerChange);
    }

    const desktopAttributeLayerSelect = document.getElementById('desktopAttributeLayerSelect');
    if (desktopAttributeLayerSelect) {
        desktopAttributeLayerSelect.addEventListener('change', handleAttributeLayerChange);
    }

    Array.from(document.querySelectorAll('[data-attribute-mode]')).forEach((button) => {
        button.addEventListener('click', () => {
            setActiveAttributeMode(button.dataset.attributeMode);
            syncAttributeModeButtons();
            renderAttributeView();
        });
    });

    const desktopAttributeDrawer = document.getElementById('desktopAttributeDrawer');
    const desktopAttributeDrawerToggle = document.getElementById('desktopAttributeDrawerToggle');
    initializeDesktopAttributeDrawer(desktopAttributeDrawer, desktopAttributeDrawerToggle, map, {
        defaultOpen: false,
    });

    updateSelectionSummary();
    renderImportSummary(null);
    renderAttributeView();
    bindAllLayerSelectionInteractions();
    syncMapSelectionHighlights();
});

function renderToolList(tools) {
    const toolContainer = document.getElementById('toolSelection');
    tools.forEach(tool => {
        const toolDiv = document.createElement('div');
        toolDiv.className = 'tool';

        const toolHeader = document.createElement('div');
        toolHeader.className = 'tool-header';

        const toolName = document.createElement('div');
        toolName.className = 'tool-title';
        toolName.textContent = tool.name;

        toolHeader.appendChild(toolName);
        toolDiv.appendChild(toolHeader);

        toolDiv.addEventListener('click', () => {
            const toolNameElement = document.getElementById('toolName');
            if (toolNameElement) {
                toolNameElement.setAttribute('tool', tool.constructor.name);
                setSelectedToolDocsLink(tool);
                tool.renderUI();
            } else {
                console.error("Element with ID 'toolName' not found.");
            }
        });
        toolContainer.appendChild(toolDiv);
    });

    // Add consolidated Settings entry at the bottom (#63)
    const settingsDiv = document.createElement('div');
    settingsDiv.className = 'tool ai-settings-trigger';
    settingsDiv.innerHTML = '<i class="fas fa-sliders me-2"></i>Settings';
    settingsDiv.addEventListener('click', () => {
        document.getElementById('toolSelection').style.display = 'none';
        document.getElementById('aiSettingsPanel').classList.remove('hidden');
    });
    toolContainer.appendChild(settingsDiv);
}

document.addEventListener('click', (event) => {
    if (!event.target.closest('.layer-menu-wrap')) {
        closeLayerMenu();
    }
});

document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
        closeLayerMenu();
        return;
    }
    if (shouldOpenAskTheMapShortcut(event)) {
        event.preventDefault();
        openAskTheMapModal();
        return;
    }
    const action = shouldHandleUndoRedoShortcut(event);
    if (action === 'undo') {
        event.preventDefault();
        performUndo();
    } else if (action === 'redo') {
        event.preventDefault();
        performRedo();
    }
});

document.addEventListener('DOMContentLoaded', async () => {
    const hydrated = await hydrateWorkspaceFromHash();
    if (!hydrated) {
        updateDataContent();
    }
});

// Export these before any requires to avoid circular dependencies
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        map,
        drawnItems,
        tocLayers,
        zoomToLayer,
        zoomToSelection,
        openLayerProperties,
        renderImportSummary,
        updateDataContent,
        performUndo,
        performRedo,
        recordWorkspaceHistory,
    };
}
