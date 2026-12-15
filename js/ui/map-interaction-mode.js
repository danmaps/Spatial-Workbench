const MAP_INTERACTION_MODES = Object.freeze({
  SELECT: 'select',
  INSPECT: 'inspect',
  MEASURE: 'measure',
});

function normalizeMapInteractionMode(mode) {
  if (mode === MAP_INTERACTION_MODES.INSPECT) return MAP_INTERACTION_MODES.INSPECT;
  if (mode === MAP_INTERACTION_MODES.MEASURE) return MAP_INTERACTION_MODES.MEASURE;
  return MAP_INTERACTION_MODES.SELECT;
}

function shouldOpenPopupForMapInteractionMode(mode) {
  return normalizeMapInteractionMode(mode) === MAP_INTERACTION_MODES.INSPECT;
}

function shouldSelectForMapInteractionMode(mode) {
  return normalizeMapInteractionMode(mode) === MAP_INTERACTION_MODES.SELECT;
}

function shouldMeasureForMapInteractionMode(mode) {
  return normalizeMapInteractionMode(mode) === MAP_INTERACTION_MODES.MEASURE;
}

module.exports = {
  MAP_INTERACTION_MODES,
  normalizeMapInteractionMode,
  shouldOpenPopupForMapInteractionMode,
  shouldSelectForMapInteractionMode,
  shouldMeasureForMapInteractionMode,
};
