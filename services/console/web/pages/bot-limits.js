// SPDX-License-Identifier: AGPL-3.0-only
import { errorText } from '../api.js';
import { field, node, notice, section, submit } from '../components/ui.js';

function groupLabels(source, own) {
  const groups = new Map(source.groups.map(({ chatId, title }) => [String(chatId), title]));
  for (const id of Object.keys(own.groups ?? {})) {
    if (!groups.has(id)) groups.set(id, null);
  }
  return groups;
}

export async function botLimitsPage({ api, t }) {
  const source = await api.request('/bot-limits');
  const heading = node('h1', {}, t('nav.botLimits'));
  const feedback = notice();
  const content = node('div', { class: 'stack' });

  function render(current) {
    const own = Object.hasOwn(current.people, current.person) ? current.people[current.person] : {};
    const cells = [];
    const groups = groupLabels(current, own);
    function limitInput(value) {
      return node('input', {
        type: 'number', min: 0, max: current.maxLimit, step: 1, value,
        'aria-describedby': 'bot-limits-help', placeholder: t('botLimits.inherit'),
      });
    }
    function cell(label, value, target) {
      const input = limitInput(value);
      cells.push({ input, value: value ?? null, target });
      return field(label, input);
    }
    const newId = node('input', { type: 'text', autocomplete: 'off' });
    const newLimit = limitInput();
    const save = submit(t('action.save'));
    const controls = node('fieldset', { class: 'stack' },
      section(t('botLimits.defaults'), node('div', { class: 'fields' },
        cell(t('botLimits.global'), current.familyDefault, {}),
        cell(t('botLimits.member', { person: current.person }), own.default, { person: current.person }))),
      section(t('botLimits.groups'),
        node('div', { class: 'fields' }, ...[...groups].map(([id, title]) =>
          cell(title && title !== id ? t('botLimits.groupLabel', { title, id }) : id,
            Object.hasOwn(own.groups ?? {}, id) ? own.groups[id] : undefined, { person: current.person, chatId: id }))),
        node('div', { class: 'fields' }, field(t('botLimits.newGroupId'), newId), field(t('botLimits.newGroupLimit'), newLimit))),
      node('div', { class: 'row' }, save));
    const form = node('form', {}, controls);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (controls.disabled || !form.reportValidity()) return;
      const changes = cells.flatMap(({ input, value, target }) => {
        const next = input.value === '' ? null : input.valueAsNumber;
        return next === value ? [] : [{ ...target, value: next }];
      });
      const chatId = newId.value.trim();
      if (chatId || newLimit.value !== '') {
        if (!chatId || newLimit.value === '' || groups.has(chatId)) {
          feedback.show(t(groups.has(chatId) ? 'botLimits.duplicate' : 'botLimits.newGroupRequired'), 'error');
          (chatId && !groups.has(chatId) ? newLimit : newId).focus();
          return;
        }
        changes.push({ person: current.person, chatId, value: newLimit.valueAsNumber });
      }
      if (!changes.length) {
        feedback.show(t('botLimits.noChanges'));
        return;
      }
      feedback.show();
      controls.disabled = true;
      try {
        const latest = await api.request('/bot-limits', {
          method: 'PATCH', body: { expectedRevision: current.revision, changes },
        });
        render(latest).focus();
        feedback.show(t('botLimits.saved'), 'success');
      } catch (error) {
        if (error.code === 'bot_limits_conflict' && error.details?.latest) render(error.details.latest).focus();
        feedback.show(errorText(error, t), 'error');
      } finally {
        controls.disabled = false;
      }
    });
    content.replaceChildren(form);
    if (current.status === 'unconfigured') {
      content.prepend(node('p', { role: 'status' }, t('botLimits.unconfigured')));
    }
    return save;
  }

  render(source);
  return node('div', { class: 'page' }, heading,
    node('p', { id: 'bot-limits-help' }, t('botLimits.help', { max: source.maxLimit })),
    node('p', { class: 'muted' }, t('botLimits.timing')), feedback.root, content);
}
