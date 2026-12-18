// SPDX-License-Identifier: AGPL-3.0-only
import { errorText } from '../api.js';
import { button, field, node, notice, section, select, submit } from '../components/ui.js';

export function restartText(result, t) {
  if (result.restarted) return t('engine.restarted');
  // 旧向导把默认适配器的英文提示保存在完成记录里。保留自定义适配器的操作说明。
  if (result.instructions && result.instructions !== 'Restart the engine using your deployment service manager.') {
    return result.instructions;
  }
  return t('engine.manual');
}

export async function statusPage(ctx) {
  const { api, t } = ctx;
  const feedback = notice();
  const state = node('p');
  const adapter = node('p', { class: 'muted' });
  const since = node('p', { class: 'muted' });
  const memoryBackend = node('p');
  const memoryConnection = node('p', { class: 'muted' });
  const memoryWrite = node('p', { class: 'muted' });
  async function refreshMemory() {
    const status = await api.request('/memory/status').catch(() => ({}));
    const backend = ['local', 'hub'].includes(status.backend) ? status.backend : 'unknown';
    const connection = ['connected', 'unavailable', 'rejected', 'invalid_config'].includes(status.connection)
      ? status.connection : null;
    memoryBackend.textContent = t('memory.backend', { backend: t(`memory.${backend}`) });
    memoryConnection.hidden = connection === null;
    memoryConnection.textContent = connection ? t(`memory.${connection}`) : '';
    memoryWrite.hidden = backend !== 'hub';
    const capability = status.mode === 'example' && status.writable === false ? 'exampleReadOnly'
      : status.writable === true ? 'writable' : status.writable === false ? 'readOnly' : 'writeUnknown';
    memoryWrite.textContent = t(`memory.${capability}`);
  }
  async function refresh() {
    const status = await api.request('/engine/status');
    const engineState = ['running', 'stopped'].includes(status.state) ? status.state : 'unknown';
    state.textContent = t(`engine.${engineState}`);
    if (typeof status.receiving === 'boolean') {
      state.textContent += ' · ' + t(status.receiving ? 'engine.receiving' : 'engine.waiting');
    }
    adapter.textContent = t('engine.adapter', { adapter: status.adapter });
    const time = Date.parse(status.since);
    since.textContent = Number.isFinite(time)
      ? t('engine.since', { time: new Date(time).toLocaleString(ctx.locale) }) : '';
  }
  await Promise.all([refresh(), refreshMemory()]);

  let armed = false;
  const cancel = button(t('action.cancel'), () => {
    resetRestart();
    restart.focus();
  }, { hidden: true });
  const restart = button(t('engine.restart'), async () => {
    if (!armed) {
      armed = true;
      restart.textContent = t('engine.confirm');
      restart.classList.add('danger');
      cancel.hidden = false;
      return;
    }
    restart.disabled = true;
    cancel.disabled = true;
    feedback.show();
    try {
      const result = await api.request('/engine/restart', { method: 'POST' });
      feedback.show(restartText(result, t), result.restarted ? 'success' : 'info');
      try {
        await Promise.all([refresh(), refreshMemory()]);
      } catch {
        state.textContent = t('engine.unknown');
        adapter.textContent = '';
        since.textContent = '';
      }
    } catch (error) {
      feedback.show(errorText(error, t), 'error');
    } finally {
      resetRestart();
      restart.focus();
    }
  });
  function resetRestart() {
    armed = false;
    restart.textContent = t('engine.restart');
    restart.classList.remove('danger');
    restart.disabled = false;
    cancel.hidden = true;
    cancel.disabled = false;
  }

  const accountFeedback = notice();
  const logout = button(t('auth.logout'), async () => {
    logout.disabled = true;
    try {
      await api.request('/auth/logout', { method: 'POST' });
      ctx.session = { ...ctx.session, authenticated: false };
      ctx.navigate('login');
    } catch (error) {
      accountFeedback.show(errorText(error, t), 'error');
      logout.disabled = false;
    }
  });
  const language = select([['zh-CN', '简体中文'], ['en', 'English']], ctx.locale);
  const saveLocale = submit(t('action.save'));
  const preferences = node('form', {}, field(t('preferences.language'), language),
    node('div', { class: 'row' }, saveLocale));
  preferences.addEventListener('submit', async event => {
    event.preventDefault();
    if (saveLocale.disabled) return;
    saveLocale.disabled = true;
    try {
      const locale = language.value;
      await api.request('/preferences', { method: 'PUT', body: { locale } });
      await ctx.chooseLocale(locale);
      ctx.render();
    } catch (error) {
      accountFeedback.show(errorText(error, t), 'error');
      saveLocale.disabled = false;
    }
  });

  return node('div', { class: 'page' }, node('h1', {}, t('nav.status')),
    section(t('engine.title'), node('div', { class: 'stack' }, state, adapter, since, feedback.root,
      node('div', { class: 'row' }, restart, cancel))),
    section(t('memory.title'), node('div', { class: 'stack' }, memoryBackend, memoryConnection, memoryWrite)),
    section(t('preferences.title'), node('div', { class: 'stack' }, preferences, accountFeedback.root,
      node('div', { class: 'row' }, logout))));
}
