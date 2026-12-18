// SPDX-License-Identifier: AGPL-3.0-only
import { errorText } from '../api.js';
import { chainEditor } from '../components/chain-editor.js';
import { button, field, node, notice, section, submit } from '../components/ui.js';
import { availableStations, chainDraft, chainPayload, validateChains } from '../state/chains.js';

export async function chainContent({ api, t }) {
  const content = node('div', { class: 'stack' });
  async function load() {
    const [{ stations }, source] = await Promise.all([
      api.request('/stations'), api.request('/chains'),
    ]);
    content.replaceChildren(editor(stations, chainDraft(source)));
  }

  function editor(stations, draft) {
    const feedback = notice();
    const timeout = node('input', { type: 'number', min: 1, step: 1, required: true, value: draft.slowTimeoutMs });
    const controls = (name, max, showTitle) => chainEditor({
      t, stations, max, showTitle, title: t(`chain.${name}`), getEntries: () => draft[name],
      setEntries: entries => { draft[name] = entries; },
    });
    const save = submit(t('action.save'));
    const reload = button(t('chain.reload'), async () => {
      reload.disabled = true;
      try {
        await load();
        content.querySelector('select, input')?.focus();
      } catch (error) {
        feedback.show(errorText(error, t), 'error');
        reload.disabled = false;
      }
    }, { hidden: true });
    const form = node('form', {},
      availableStations(stations).length ? null : node('p', { class: 'muted' }, t('chain.noStations')),
      section(t('chain.main'), controls('main', 8, false)),
      section(t('chain.group'), node('div', { class: 'stack' },
        controls('primary', 1), controls('fallback'), field(t('chain.timeout'), timeout))),
      section(t('chain.background'), controls('background', undefined, false)),
      feedback.root, node('div', { class: 'row' }, save, reload));
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled) return;
      draft.slowTimeoutMs = timeout.value;
      const problem = validateChains(draft, stations);
      if (problem) {
        feedback.show(t(problem), 'error');
        return;
      }
      feedback.show();
      save.disabled = true;
      try {
        const { revision } = await api.request('/chains', { method: 'PUT', body: chainPayload(draft) });
        draft.revision = revision;
        feedback.show(t('chain.saved'), 'success');
        save.disabled = false;
      } catch (error) {
        feedback.show(errorText(error, t), 'error');
        reload.hidden = error.code !== 'conflict';
        save.disabled = error.code === 'conflict';
        if (!reload.hidden) reload.focus();
      }
    });
    return form;
  }

  await load();
  return content;
}

export async function chainsPage(ctx) {
  return node('div', { class: 'page' }, node('h1', {}, ctx.t('nav.chains')), await chainContent(ctx));
}
