// SPDX-License-Identifier: AGPL-3.0-only
import { errorText } from '../api.js';
import { field, node, notice, section, select, submit } from '../components/ui.js';

const personaEndpoint = '/persona';
const nameFields = [
  'agent', 'agentPronoun', 'agentNickname', 'agentTitle', 'agentTitleLowercase',
  'owner', 'ownerPronoun', 'ownerNickname', 'ownerSearchNickname', 'ownerUsername',
  'family', 'peerA', 'peerANickname', 'peerB', 'peerBNickname', 'peerC', 'peerCNickname',
  'semanticExcludedAliasA', 'semanticExcludedAliasB',
];

export async function personaContent({ api, t }) {
  let persona = await api.request(personaEndpoint);
  const feedback = notice();
  const active = node('p');
  const picker = node('div');
  const id = node('input', { required: true, placeholder: 'my-agent' });
  const fields = nameFields.map(name => [name, node('input')]);
  const create = submit(t('persona.create'));
  const creation = node('form', {},
    field(t('persona.packId'), id),
    node('p', { class: 'muted' }, t('persona.copyHelp')),
    node('div', { class: 'fields' }, ...fields.map(([name, input]) => field(t(`persona.name.${name}`), input))),
    node('div', { class: 'row' }, create));
  let busy = false;

  function renderPicker(selected = persona.active) {
    active.textContent = t('persona.current', { id: persona.active ?? '—' });
    const options = persona.packs.map(pack => [pack.id,
      pack.source === 'example' ? t('persona.example', { id: pack.id }) : pack.id]);
    const control = select(options, selected, { required: true });
    const apply = submit(t('persona.activate'));
    const form = node('form', {}, field(t('persona.pack'), control),
      node('div', { class: 'row' }, apply));
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const selectedId = control.value;
      if (busy || !selectedId) return;
      busy = true;
      apply.disabled = true;
      feedback.show();
      try {
        await api.request(`${personaEndpoint}/active`, { method: 'PUT', body: { id: selectedId } });
        persona.active = selectedId;
        active.textContent = t('persona.current', { id: selectedId });
        feedback.show(t('persona.activated'), 'success');
      } catch (error) {
        feedback.show(errorText(error, t), 'error');
      } finally {
        apply.disabled = false;
        busy = false;
      }
    });
    picker.replaceChildren(form);
  }

  renderPicker();
  creation.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    create.disabled = true;
    feedback.show();
    const packId = id.value.trim();
    const names = Object.fromEntries(fields.map(([name, input]) => [name, input.value.trim()])
      .filter(([, value]) => value));
    try {
      await api.request(personaEndpoint, { method: 'POST', body: { id: packId, fromPack: 'example', names } });
      creation.reset();
      persona = await api.request(personaEndpoint);
      renderPicker(packId);
      feedback.show(t('persona.created'), 'success');
      picker.querySelector('select')?.focus();
    } catch (error) {
      feedback.show(errorText(error, t), 'error');
    } finally {
      create.disabled = false;
      busy = false;
    }
  });

  return node('div', { class: 'stack' },
    section(t('persona.selection'), node('div', { class: 'stack' }, active, picker, feedback.root)),
    section(t('persona.createTitle'), creation),
    section(t('persona.filesTitle'), node('p', {}, t('persona.files'))));
}

export async function personaPage(ctx) {
  return node('div', { class: 'page' }, node('h1', {}, ctx.t('nav.persona')), await personaContent(ctx));
}
