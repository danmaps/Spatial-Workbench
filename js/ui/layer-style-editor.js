const { PALETTES, RAMPS, DEFAULTS, FALLBACK_COLOR, rampColor } = require('./layer-symbology');
const { normalizeToFeatures } = require('./attribute-view');

const COLOR_PRESETS = Object.freeze([
  '#38bdf8',
  '#3388ff',
  '#60a5fa',
  '#2dd4bf',
  '#34d399',
  '#facc15',
  '#f59e0b',
  '#fb923c',
  '#fb7185',
  '#ec4899',
  '#a78bfa',
  '#f8fafc',
]);

function clampByte(value) {
  const num = Math.round(Number(value));
  if (!Number.isFinite(num) || num < 0 || num > 255) return null;
  return num;
}

function toHexByte(num) {
  return num.toString(16).padStart(2, '0');
}

function parseColorInput(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;

  const shortHex = /^#?([0-9a-f]{3})$/i.exec(text);
  if (shortHex) {
    const [r, g, b] = shortHex[1].toLowerCase().split('');
    return { hex: `#${r}${r}${g}${g}${b}${b}`, alpha: null };
  }

  const fullHex = /^#?([0-9a-f]{6})$/i.exec(text);
  if (fullHex) {
    return { hex: `#${fullHex[1].toLowerCase()}`, alpha: null };
  }

  const rgbaMatch = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(text);
  if (rgbaMatch) {
    const r = clampByte(rgbaMatch[1]);
    const g = clampByte(rgbaMatch[2]);
    const b = clampByte(rgbaMatch[3]);
    if (r === null || g === null || b === null) return null;
    let alpha = null;
    if (rgbaMatch[4] !== undefined) {
      const parsedAlpha = Number(rgbaMatch[4]);
      if (!Number.isFinite(parsedAlpha) || parsedAlpha < 0 || parsedAlpha > 1) return null;
      alpha = Number(parsedAlpha.toFixed(2));
    }
    return { hex: `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`, alpha };
  }

  return null;
}

function createColorPickerField({ name, initialHex, opacityInput = null }) {
  const wrapper = document.createElement('div');
  wrapper.className = 'layer-style-color-picker';

  const inputRow = document.createElement('div');
  inputRow.className = 'layer-style-color-input-row';

  const preview = document.createElement('span');
  preview.className = 'layer-style-color-preview';
  preview.style.backgroundColor = initialHex;

  const textInput = document.createElement('input');
  textInput.type = 'text';
  textInput.name = name;
  textInput.className = 'layer-style-color-text';
  textInput.value = initialHex;
  textInput.placeholder = '#38bdf8 or rgba(...)';
  textInput.setAttribute('autocomplete', 'off');
  textInput.setAttribute('spellcheck', 'false');

  const nativeInput = document.createElement('input');
  nativeInput.type = 'color';
  nativeInput.className = 'layer-style-native-color';
  nativeInput.value = initialHex;
  nativeInput.title = 'Custom color picker';
  nativeInput.setAttribute('aria-label', `Custom ${name} picker`);

  inputRow.append(preview, textInput, nativeInput);

  const swatchGrid = document.createElement('div');
  swatchGrid.className = 'layer-style-swatch-grid';
  swatchGrid.setAttribute('role', 'group');
  swatchGrid.setAttribute('aria-label', `${name} presets`);

  const swatchButtons = COLOR_PRESETS.map((hex) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'layer-style-color-swatch';
    btn.dataset.color = hex;
    btn.title = hex;
    btn.setAttribute('aria-label', `Select color ${hex}`);
    btn.style.backgroundColor = hex;
    swatchGrid.appendChild(btn);
    return btn;
  });

  function syncVisuals(hex) {
    const normalized = hex.toLowerCase();
    preview.style.backgroundColor = normalized;
    nativeInput.value = normalized;
    swatchButtons.forEach((btn) => {
      const active = btn.dataset.color.toLowerCase() === normalized;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  swatchButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const hex = btn.dataset.color;
      textInput.value = hex;
      syncVisuals(hex);
    });
  });

  nativeInput.addEventListener('input', () => {
    textInput.value = nativeInput.value;
    syncVisuals(nativeInput.value);
  });

  const handleTextUpdate = () => {
    const parsed = parseColorInput(textInput.value);
    if (!parsed) return;
    syncVisuals(parsed.hex);
    if (parsed.alpha !== null && opacityInput) {
      opacityInput.value = String(parsed.alpha);
    }
  };
  textInput.addEventListener('input', handleTextUpdate);
  textInput.addEventListener('change', () => {
    const parsed = parseColorInput(textInput.value);
    if (!parsed) return;
    textInput.value = parsed.hex;
    syncVisuals(parsed.hex);
    if (parsed.alpha !== null && opacityInput) {
      opacityInput.value = String(parsed.alpha);
    }
  });

  syncVisuals(initialHex);
  wrapper.append(inputRow, swatchGrid);
  return { wrapper, textInput };
}

function getStyleFields(geojson) {
  const categorical = new Set();
  const numeric = new Set();
  normalizeToFeatures(geojson).forEach((feature) => {
    Object.entries(feature.properties || {}).forEach(([key, value]) => {
      if (key.startsWith('__')) return;
      if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
        categorical.add(key);
      }
      if (typeof value === 'number' && Number.isFinite(value)) numeric.add(key);
    });
  });
  const sorted = (values) => Array.from(values).sort((a, b) => a.localeCompare(b));
  return { categorical: sorted(categorical), graduated: sorted(numeric) };
}

function addOption(select, value, label) {
  const option = document.createElement('option');
  option.value = value;
  option.textContent = label;
  select.appendChild(option);
}

function createStyleLegend(spec, domain = {}, geometryType = '') {
  if (!spec) return null;
  const paint = { ...DEFAULTS.paint, ...spec.paint };
  const isLine = /LineString/i.test(geometryType);
  const legend = document.createElement('div');
  legend.className = 'layer-style-legend';
  legend.setAttribute('aria-label', 'Layer style legend');
  const addItem = (label, color) => {
    const item = document.createElement('span');
    item.className = 'layer-style-legend-item';
    const swatch = document.createElement('span');
    swatch.className = 'layer-style-swatch';
    if (Array.isArray(color)) swatch.style.background = `linear-gradient(to right, ${color.join(', ')})`;
    else swatch.style.backgroundColor = color;
    swatch.style.opacity = String(isLine ? paint.opacity : paint.fillOpacity);
    const text = document.createElement('span');
    text.textContent = label;
    item.append(swatch, text);
    legend.appendChild(item);
  };
  if (spec.mode === 'categorical') {
    (domain.categories || []).forEach((category) => addItem(category.label, category.color));
  } else if (spec.mode === 'graduated') {
    const ramp = RAMPS[spec.ramp] || RAMPS.blue;
    if (Number.isFinite(domain.min) && Number.isFinite(domain.max)) {
      addItem(`${domain.min} – ${domain.max}`, domain.min === domain.max ? rampColor(ramp, 0.5) : ramp);
    }
  } else {
    addItem('Single symbol', isLine ? paint.color : paint.fillColor);
  }
  if (domain.fallbackUsed) addItem('No data / other', spec.fallbackColor || FALLBACK_COLOR);
  return legend;
}

function closeLayerStyleEditor() {
  const dialog = document.getElementById('layerStyleEditor');
  if (!dialog) return;
  if (typeof dialog.close === 'function' && dialog.open) dialog.close();
  dialog.remove();
}

function openLayerStyleEditor({ layer, layerName, state, onChange }) {
  closeLayerStyleEditor();
  const dialog = document.createElement('dialog');
  dialog.id = 'layerStyleEditor';
  dialog.className = 'layer-style-dialog';
  dialog.setAttribute('aria-labelledby', 'layerStyleTitle');
  const form = document.createElement('form');
  form.className = 'layer-style-form';
  const title = document.createElement('h2');
  title.id = 'layerStyleTitle';
  title.textContent = `Style: ${layerName}`;
  form.appendChild(title);

  const existingSpec = state.getLayerSymbology(layer) || {};
  const current = { ...DEFAULTS, ...existingSpec, paint: { ...DEFAULTS.paint, ...existingSpec.paint } };
  const fields = getStyleFields(state.getLayerInfo(layer)?.geojson);
  const controls = {};
  const rows = {};
  function addControlRow(name, labelText, element, controlRef = element) {
    const row = document.createElement(element === controlRef ? 'label' : 'div');
    row.className = 'layer-style-control';
    const caption = document.createElement('span');
    caption.textContent = labelText;
    if (element === controlRef) {
      element.name = name;
    }
    row.append(caption, element);
    rows[name] = row;
    controls[name] = controlRef;
    form.appendChild(row);
  }
  const mode = document.createElement('select');
  [['single', 'Single symbol'], ['categorical', 'Categorical'], ['graduated', 'Graduated']].forEach(([value, label]) => addOption(mode, value, label));
  mode.value = current.mode;
  addControlRow('mode', 'Mode', mode);

  const fillOpacity = document.createElement('input');
  fillOpacity.type = 'range';
  fillOpacity.min = '0';
  fillOpacity.max = '1';
  fillOpacity.step = '0.05';
  fillOpacity.value = String(current.paint.fillOpacity);

  const opacity = document.createElement('input');
  opacity.type = 'range';
  opacity.min = '0';
  opacity.max = '1';
  opacity.step = '0.05';
  opacity.value = String(current.paint.opacity);

  const fillPicker = createColorPickerField({
    name: 'fillColor',
    initialHex: current.paint.fillColor,
    opacityInput: fillOpacity,
  });
  const fillColor = fillPicker.textInput;
  addControlRow('fillColor', 'Fill color', fillPicker.wrapper, fillColor);

  const strokePicker = createColorPickerField({
    name: 'color',
    initialHex: current.paint.color,
    opacityInput: opacity,
  });
  const strokeColor = strokePicker.textInput;
  addControlRow('color', 'Stroke color', strokePicker.wrapper, strokeColor);

  const field = document.createElement('select');
  addControlRow('field', 'Field', field);
  const palette = document.createElement('select');
  Object.keys(PALETTES).forEach((key) => addOption(palette, key, key));
  palette.value = current.palette;
  addControlRow('palette', 'Palette', palette);
  const ramp = document.createElement('select');
  Object.keys(RAMPS).forEach((key) => addOption(ramp, key, key));
  ramp.value = current.ramp;
  addControlRow('ramp', 'Ramp', ramp);
  addControlRow('fillOpacity', 'Fill opacity', fillOpacity);
  addControlRow('opacity', 'Stroke opacity', opacity);
  const weight = document.createElement('input');
  weight.type = 'number';
  weight.min = '0';
  weight.max = '20';
  weight.step = 'any';
  weight.value = String(current.paint.weight);
  addControlRow('weight', 'Stroke width', weight);
  const radius = document.createElement('input');
  radius.type = 'number';
  radius.min = '0';
  radius.max = '100';
  radius.step = 'any';
  radius.value = String(current.paint.radius);
  addControlRow('radius', 'Point radius', radius);

  const note = document.createElement('p');
  note.className = 'layer-style-note';
  const error = document.createElement('p');
  error.className = 'layer-style-error';
  error.setAttribute('role', 'alert');
  form.append(note, error);
  function updateMode() {
    const selectedField = field.value || current.field;
    rows.fillColor.hidden = mode.value !== 'single';
    rows.color.hidden = mode.value !== 'single';
    rows.field.hidden = mode.value === 'single';
    rows.palette.hidden = mode.value !== 'categorical';
    rows.ramp.hidden = mode.value !== 'graduated';
    field.replaceChildren();
    addOption(field, '', 'Select a field');
    (fields[mode.value] || []).forEach((name) => addOption(field, name, name));
    if (Array.from(field.options).some((option) => option.value === selectedField)) field.value = selectedField;
    note.textContent = mode.value === 'graduated'
      ? 'Only fields with finite numeric values are available. Other values use the fallback color.'
      : mode.value === 'categorical' ? 'Missing or non-scalar values use the fallback color.' : '';
  }
  mode.addEventListener('change', updateMode);
  updateMode();

  const actions = document.createElement('div');
  actions.className = 'layer-style-actions';
  const close = () => {
    closeLayerStyleEditor();
  };
  const button = (text, type, handler) => {
    const element = document.createElement('button');
    element.type = type;
    element.className = 'btn btn-sm btn-secondary';
    element.textContent = text;
    if (handler) element.addEventListener('click', handler);
    actions.appendChild(element);
    return element;
  };
  button('Reset to automatic', 'button', () => {
    try {
      state.resetLayerSymbology(layer);
      onChange();
      close();
    } catch (err) {
      error.textContent = err.message || 'Could not reset the style.';
    }
  });
  button('Cancel', 'button', close);
  button('Apply', 'submit').className = 'btn btn-sm btn-primary';
  form.appendChild(actions);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (mode.value !== 'single' && !field.value) {
      error.textContent = 'Select a field for this style.';
      field.focus();
      return;
    }
    const parsedFill = parseColorInput(fillColor.value);
    const parsedStroke = parseColorInput(strokeColor.value);
    if (mode.value === 'single' && (!parsedFill || !parsedStroke)) {
      error.textContent = 'Enter valid #hex, rgb(), or rgba() colors.';
      (!parsedFill ? fillColor : strokeColor).focus();
      return;
    }
    if (!weight.value || !radius.value || !Number.isFinite(Number(weight.value)) || Number(weight.value) < 0 || Number(weight.value) > 20
      || !Number.isFinite(Number(radius.value)) || Number(radius.value) < 0 || Number(radius.value) > 100) {
      error.textContent = 'Stroke width must be 0–20 and point radius 0–100.';
      return;
    }
    try {
      const nextFillOpacity = parsedFill?.alpha !== null && parsedFill?.alpha !== undefined
        ? parsedFill.alpha
        : Number(fillOpacity.value);
      const nextStrokeOpacity = parsedStroke?.alpha !== null && parsedStroke?.alpha !== undefined
        ? parsedStroke.alpha
        : Number(opacity.value);
      state.setLayerSymbology(layer, {
        ...current,
        mode: mode.value, field: field.value, palette: palette.value, ramp: ramp.value,
        paint: {
          ...current.paint,
          fillColor: parsedFill ? parsedFill.hex : current.paint.fillColor,
          color: parsedStroke ? parsedStroke.hex : current.paint.color,
          fillOpacity: nextFillOpacity,
          opacity: nextStrokeOpacity,
          weight: Number(weight.value), radius: Number(radius.value),
        },
      });
      onChange();
      close();
    } catch (err) {
      error.textContent = err.message || 'Could not apply the style.';
    }
  });
  dialog.addEventListener('close', () => dialog.remove());
  dialog.appendChild(form);
  document.body.appendChild(dialog);
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  mode.focus();
  return dialog;
}

module.exports = {
  COLOR_PRESETS,
  parseColorInput,
  getStyleFields,
  createStyleLegend,
  openLayerStyleEditor,
  closeLayerStyleEditor,
};
