// SPDX-License-Identifier: AGPL-3.0-only
import { button, field, node, submit } from '../components/ui.js';

function origin(value) {
  try {
    return new URL(value.trim()).origin;
  } catch {
    return null;
  }
}

export function stationAddressEditor({ baseUrl, t, save, close, isBusy }) {
  const address = node('input', { type: 'url', required: true });
  address.value = baseUrl;
  const key = node('input', { type: 'password', autocomplete: 'off' });
  const keyField = field(t('station.newAddressKey'), key);
  const model = node('input');
  const modelField = field(t('station.optionalModel'), model);
  const action = submit(t('station.saveKey'));
  const cancel = button(t('action.cancel'), close);
  const form = node('form', {}, node('div', { class: 'fields' },
    field(t('station.address'), address), keyField, modelField), node('div', { class: 'row' }, action, cancel));

  const savedOrigin = origin(baseUrl);
  let currentOrigin = savedOrigin;
  function updateKeyField() {
    const nextOrigin = origin(address.value);
    if (nextOrigin !== currentOrigin) key.value = '';
    currentOrigin = nextOrigin;
    const needsKey = nextOrigin !== null && nextOrigin !== savedOrigin;
    key.required = needsKey;
    key.disabled = !needsKey;
    keyField.hidden = !needsKey;
  }

  function requireModel(required) {
    model.required = required;
    modelField.children[0].textContent = t(required ? 'station.probeModel' : 'station.optionalModel');
  }

  updateKeyField();
  address.addEventListener('input', () => {
    updateKeyField();
    requireModel(false);
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (isBusy()) return;
    updateKeyField();
    if (key.required && !key.value) {
      key.focus();
      return;
    }
    const body = { baseUrl: address.value.trim() };
    if (key.required) body.apiKey = key.value;
    if (model.value.trim()) body.probeModel = model.value.trim();
    key.value = '';
    action.disabled = cancel.disabled = address.disabled = model.disabled = true;
    key.disabled = true;
    let state;
    try {
      state = await save(body);
    } finally {
      action.disabled = cancel.disabled = address.disabled = model.disabled = false;
      updateKeyField();
    }
    if (state.phase === 'needs_probe_model') {
      requireModel(true);
      model.focus();
    } else if (state.phase === 'failed') {
      (key.required ? key : address).focus();
    }
  });

  return { form, focus: () => address.focus() };
}
