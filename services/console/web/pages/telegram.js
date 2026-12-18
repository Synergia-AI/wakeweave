// SPDX-License-Identifier: AGPL-3.0-only
import { errorText } from '../api.js';
import { field, node, notice, section, submit } from '../components/ui.js';

export async function telegramPage({ api, t }) {
  const owner = node('input', { inputmode: 'numeric', pattern: '[1-9][0-9]*', required: true });
  const save = submit(t('action.save'));
  const feedback = notice();
  try {
    owner.value = (await api.request('/telegram')).ownerId;
  } catch (error) {
    if (error.code !== 'config_invalid' || error.field !== 'privateUserIds') throw error;
    feedback.show(errorText(error, t), 'error');
  }
  const form = node('form', {}, node('div', { class: 'fields' }, field(t('setup.ownerId'), owner)),
    node('div', { class: 'row' }, save), feedback.root);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (save.disabled) return;
    save.disabled = true;
    try {
      await api.request('/telegram', { method: 'PUT', body: { ownerId: owner.value } });
      feedback.show(t('setup.telegramOwnerSaved'), 'success');
    } catch (error) {
      feedback.show(errorText(error, t), 'error');
    } finally {
      save.disabled = false;
    }
  });
  return node('div', { class: 'page' }, node('h1', {}, t('nav.telegram')),
    section(t('setup.ownerId'), form, node('p', {}, t('telegram.reloadHelp')),
      node('a', { href: '#status' }, t('nav.status'))));
}
