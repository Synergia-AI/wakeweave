// SPDX-License-Identifier: AGPL-3.0-only
import { ApiError, errorText } from '../api.js';
import { field, node, notice, select, submit } from '../components/ui.js';

export function authPage(ctx, route) {
  const { api, t } = ctx;
  const mode = route === 'login' ? 'login' : ctx.session.sessionType === 'claim' ? 'password' : 'claim';
  const heading = t(`auth.${mode}`);
  const credential = node('input', {
    type: 'password', required: true,
    minlength: mode === 'password' ? 12 : null,
    autocomplete: mode === 'claim' ? 'off' : mode === 'password' ? 'new-password' : 'current-password',
  });
  const feedback = notice();
  const label = mode === 'claim' ? 'auth.code' : 'auth.passwordLabel';
  const help = mode === 'claim' ? node('p', { class: 'muted' },
    t('auth.claimHelp'), node('code', {}, '<root>/console/setup-code'), t('auth.claimSuffix'))
    : mode === 'password' ? node('p', { class: 'muted' }, t('auth.passwordHelp')) : null;
  const action = submit(heading);
  const form = node('form', { class: 'panel' }, help, field(t(label), credential), action, feedback.root);
  const endpoints = { claim: '/setup/claim', login: '/auth/login', password: '/auth/password' };
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (action.disabled) return;
    feedback.show();
    const value = credential.value;
    credential.value = '';
    action.disabled = true;
    try {
      await ctx.syncSession();
      await api.request(endpoints[mode], {
        method: 'POST', body: { [mode === 'claim' ? 'code' : 'password']: value },
      });
      await ctx.syncSession();
      ctx.render();
    } catch (error) {
      const retry = error.details?.retryAfterSec;
      if (error.code === 'rate_limited' && Number.isFinite(retry) && retry > 0) {
        const deadline = Date.now() + retry * 1000;
        const update = () => {
          if (!form.isConnected) return;
          const seconds = Math.ceil((deadline - Date.now()) / 1000);
          if (seconds <= 0) {
            action.disabled = false;
            feedback.show();
            return;
          }
          feedback.show(errorText(new ApiError('rate_limited', { retryAfterSec: seconds }), t), 'error');
          setTimeout(update, 1000);
        };
        update();
      } else if (mode === 'password' && ctx.session.sessionType !== 'claim') {
        ctx.render();
      } else {
        action.disabled = false;
        feedback.show(errorText(error, t), 'error');
        credential.focus();
      }
    }
  });
  const language = select([['zh-CN', '简体中文'], ['en', 'English']], ctx.locale);
  language.addEventListener('change', async () => {
    language.disabled = true;
    try {
      await ctx.chooseLocale(language.value);
      ctx.render();
    } catch (error) {
      language.value = ctx.locale;
      language.disabled = false;
      feedback.show(errorText(error, t), 'error');
      language.focus();
    }
  });
  return node('div', { class: 'page narrow' }, node('h1', {}, heading),
    field(t('preferences.language'), language), form);
}
