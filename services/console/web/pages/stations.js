// SPDX-License-Identifier: AGPL-3.0-only
import { errorText } from '../api.js';
import { button, field, node, notice, section, submit } from '../components/ui.js';
import { beginVerification, findAddedStation, keyHint, verificationResult } from '../state/stations.js';
import { stationAddressEditor } from './station-address-editor.js';

const kinds = new Set(['auth', 'not_found', 'rate_limited', 'timeout', 'network', 'bad_response']);
const endpoint = id => `/stations/${encodeURIComponent(id)}`;

function verificationMessage(state, t) {
  if (state.phase === 'needs_probe_model') {
    return t(state.kind === 'auth' ? 'station.probeListAccess' : 'station.probeNeeded');
  }
  return state.error ? errorText(state.error, t)
    : t(kinds.has(state.kind) ? `station.reason.${state.kind}` : 'error.verify_failed');
}

function reportVerification(feedback, state, t) {
  switch (state.phase) {
    case 'verifying': feedback.show(t('station.verifying')); break;
    case 'success': feedback.show(t('station.verified'), 'success'); break;
    case 'needs_probe_model':
    case 'failed':
      feedback.show(verificationMessage(state, t), 'error');
      break;
  }
}

export async function stationContent({ api, t }) {
  let { stations } = await api.request('/stations');
  const list = node('ul', { class: 'station-list stack' });
  const feedback = notice();
  let busy = false;

  const label = node('input', { required: true });
  const baseUrl = node('input', { type: 'url', required: true, placeholder: 'https://api.example.com/v1' });
  const key = node('input', { type: 'password', required: true, autocomplete: 'off' });
  const probeModel = node('input');
  const addButton = submit(t('station.add'));
  const addForm = node('form', {},
    node('div', { class: 'fields' }, field(t('station.name'), label), field(t('station.address'), baseUrl),
      field(t('station.key'), key), field(t('station.optionalModel'), probeModel)),
    node('div', { class: 'row' }, addButton));

  async function verify(action, { fallbackStation, newLabel, editingAddressId, changingKey = false } = {}) {
    busy = true;
    addButton.disabled = true;
    reportVerification(feedback, beginVerification(), t);
    try {
      let state;
      try {
        state = verificationResult(await action());
      } catch (error) {
        state = verificationResult(undefined, error);
      }
      if ((editingAddressId || changingKey) && state.phase !== 'success') {
        reportVerification(feedback, state, t);
        return state;
      }
      const before = stations;
      try {
        ({ stations } = await api.request('/stations'));
      } catch (error) {
        if (state.station) {
          stations = [...before.filter(station => station.id !== state.station.id), state.station];
        } else if (state.phase === 'needs_probe_model') {
          feedback.show(t('station.reloadForProbe'), 'error');
          return state;
        } else if (state.error) {
          reportVerification(feedback, state, t);
          return state;
        } else {
          feedback.show(errorText(error, t), 'error');
          return state;
        }
      }
      const pending = state.phase === 'needs_probe_model'
        ? state.station ?? fallbackStation ?? findAddedStation(before, stations, newLabel ?? '') : null;
      renderList(pending?.id);
      if (editingAddressId) list.querySelector(`[data-address-editor="${editingAddressId}"]`)?.focus();
      reportVerification(feedback, state, t);
      if (state.phase === 'needs_probe_model' && !pending) {
        feedback.show(t('station.reloadForProbe'), 'error');
      }
      return state;
    } finally {
      busy = false;
      addButton.disabled = false;
    }
  }

  addForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    const body = { label: label.value.trim(), baseUrl: baseUrl.value.trim(), apiKey: key.value };
    key.value = '';
    if (probeModel.value.trim()) body.probeModel = probeModel.value.trim();
    const state = await verify(() => api.request('/stations', { method: 'POST', body }), { newLabel: body.label });
    if (state.station || state.phase === 'needs_probe_model') addForm.reset();
    if (state.phase === 'success') label.focus();
  });

  function renderList(pendingId) {
    const rows = stations.map(station => stationRow(station, pendingId === station.id));
    list.replaceChildren(...rows);
    list.hidden = !rows.length;
    empty.hidden = rows.length > 0;
    if (pendingId) list.querySelector('[data-pending-probe]')?.focus();
  }

  function stationRow(station, requestedProbe) {
    const { id, status, verification, lastVerification } = station;
    const slot = node('div');
    const meta = (name, value) => node('div', {}, node('dt', {}, t(name)), node('dd', {}, value));
    const method = verification?.method;
    const methodText = ['models', 'tiny-request'].includes(method) ? t(`station.method.${method}`) : '—';
    const statusKey = ['ok', 'failed', 'unverified'].includes(status) ? status : 'unverified';

    function openEditor(mode, focus = true) {
      if (busy && focus) return;
      const changingKey = mode === 'key';
      const replacement = node('input', { type: 'password', required: true, autocomplete: 'off' });
      const last = lastVerification ?? verification;
      const needsModel = !changingKey && (requestedProbe || last?.needsProbeModel || last?.error?.kind === 'needs_probe_model');
      const model = node('input', { required: needsModel, 'data-pending-probe': requestedProbe });
      const modelField = field(t(needsModel ? 'station.probeModel' : 'station.optionalModel'), model);
      const action = submit(t(changingKey ? 'station.saveKey' : 'station.verify'));
      const form = node('form', {}, node('div', { class: 'fields' },
        changingKey ? field(t('station.key'), replacement) : null,
        modelField),
      node('div', { class: 'row' }, action, button(t('action.cancel'), () => {
        slot.replaceChildren();
        (changingKey ? changeKey : reverify).focus();
      })));
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (busy) return;
        const body = {};
        if (changingKey) {
          body.apiKey = replacement.value;
          replacement.value = '';
        }
        if (model.value.trim()) body.probeModel = model.value.trim();
        action.disabled = true;
        const options = { method: changingKey ? 'PATCH' : 'POST', body };
        const state = await verify(() => api.request(changingKey ? endpoint(id) : `${endpoint(id)}/verify`, options),
          { fallbackStation: station, changingKey });
        action.disabled = false;
        if (changingKey && state.phase === 'needs_probe_model') {
          model.required = true;
          modelField.children[0].textContent = t('station.probeModel');
          model.focus();
        } else if (changingKey && state.phase === 'failed') {
          replacement.focus();
        }
      });
      slot.replaceChildren(form);
      if (focus) (changingKey ? replacement : model).focus();
    }

    const reverify = button(t('station.reverify'), () => openEditor('probe'));
    const changeKey = button(t('station.changeKey'), () => openEditor('key'));
    const changeAddress = button(t('station.changeAddress'), () => {
      if (busy) return;
      const editor = stationAddressEditor({ baseUrl: station.baseUrl, t, isBusy: () => busy,
        save: body => verify(() => api.request(endpoint(id), { method: 'PATCH', body }), { editingAddressId: id }),
        close: () => {
          slot.replaceChildren();
          changeAddress.focus();
        },
      });
      slot.replaceChildren(editor.form);
      editor.focus();
    }, { 'data-address-editor': id });
    const remove = button(t('action.delete'), async () => {
      if (busy) return;
      busy = true;
      remove.disabled = true;
      feedback.show();
      try {
        await api.request(endpoint(id), { method: 'DELETE' });
        stations = stations.filter(item => item.id !== id);
        renderList();
        feedback.show(t('station.deleted'), 'success');
        label.focus();
      } catch (error) {
        feedback.show(errorText(error, t), 'error');
      } finally {
        busy = false;
        remove.disabled = false;
      }
    }, { class: 'danger' });

    if (requestedProbe) openEditor('probe', false);
    return node('li', { class: 'stack' },
      node('div', { class: 'row' }, node('h3', {}, station.label),
        node('span', { class: `badge ${statusKey}` }, t(`station.status.${statusKey}`))),
      node('p', { class: 'address' }, station.baseUrl),
      node('dl', { class: 'station-meta' },
        meta('station.keyHint', keyHint(station.keyHint) || '—'), meta('station.method', methodText),
        meta('station.modelCount', String(station.models?.length ?? 0))),
      lastVerification && node('p', { class: 'muted' }, t('station.lastVerification', {
        reason: verificationMessage(verificationResult({ verification: lastVerification }), t),
      })),
      station.source === 'builtin' ? node('p', { class: 'muted' }, t('station.builtin'))
        : node('div', { class: 'row' }, reverify, changeAddress, changeKey, remove),
      slot);
  }

  const empty = node('p', { class: 'muted' }, t('station.empty'));
  renderList();
  return node('div', { class: 'stack' }, section(t('station.addTitle'), addForm),
    feedback.root, section(t('station.list'), empty, list));
}

export async function stationsPage(ctx) {
  return node('div', { class: 'page' }, node('h1', {}, ctx.t('nav.stations')), await stationContent(ctx));
}
