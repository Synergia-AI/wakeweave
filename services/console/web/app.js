// SPDX-License-Identifier: AGPL-3.0-only
import { createApi, errorText } from './api.js';
import { browserPreference, loadTranslator, selectLocale } from './i18n.js';
import { resolveRoute } from './router.js';
import { button, node, notice } from './components/ui.js';
import { authPage } from './pages/auth.js';
import { setupPage } from './pages/setup.js';
import { agyPage } from './pages/agy.js';
import { stationsPage } from './pages/stations.js';
import { chainsPage } from './pages/chains.js';
import { botLimitsPage } from './pages/bot-limits.js';
import { personaPage } from './pages/persona.js';
import { statusPage } from './pages/status.js';
import { telegramPage } from './pages/telegram.js';

const header = document.querySelector('#header');
const main = document.querySelector('#main');
const pages = { setup: setupPage, telegram: telegramPage, stations: stationsPage, chains: chainsPage, botLimits: botLimitsPage,
  persona: personaPage, status: statusPage, agy: agyPage };
let preferredLocale = browserPreference();
const ctx = {
  api: createApi({ onUnauthorized }),
  render,
  syncSession,
  navigate,
  async chooseLocale(locale) {
    await setLocale(locale);
    preferredLocale = locale;
    browserPreference(locale);
  },
};

async function setLocale(locale) {
  if (locale === ctx.locale) return;
  ctx.t = await loadTranslator(locale);
  ctx.locale = locale;
  document.documentElement.lang = locale;
  document.title = ctx.t('app.title');
}

async function syncSession() {
  const session = await ctx.api.request('/session');
  await setLocale(selectLocale(preferredLocale ?? session.locale, navigator.language));
  ctx.session = session;
}

function navigate(route) {
  if (location.hash === `#${route}`) render();
  else location.hash = route;
}

function onUnauthorized() {
  if (!ctx.session?.authenticated) return;
  ctx.session = { ...ctx.session, authenticated: false, sessionType: 'guest' };
  navigate('login');
}

let pageLifetime;
async function render() {
  pageLifetime?.abort();
  pageLifetime = new AbortController();
  const { signal } = pageLifetime;
  const { t, session } = ctx;
  const route = resolveRoute(location.hash, session);
  if (location.hash !== `#${route}`) {
    history.replaceState(null, '', `#${route}`);
  }
  const links = Object.keys(pages).filter(name => (name !== 'setup' || !session.setupComplete)
    && (name !== 'telegram' || session.setupComplete)
    && (name !== 'botLimits' || session.botLimitsEnabled));
  const nav = session.authenticated && session.passwordSet
    ? node('nav', { 'aria-label': t('app.navigation') }, ...links.map(name =>
      node('a', { href: `#${name}`, 'aria-current': name === route ? 'page' : null }, t(`nav.${name}`))))
    : null;
  header.replaceChildren(node('div', { class: 'topbar' }, node('span', { class: 'brand' }, t('app.title')), nav));
  main.setAttribute('aria-busy', 'true');
  main.replaceChildren(node('p', { role: 'status' }, t('app.loading')));
  try {
    const page = await (pages[route]?.(ctx, { signal }) ?? authPage(ctx, route));
    if (signal.aborted) return;
    main.replaceChildren(page);
  } catch (error) {
    if (signal.aborted) return;
    const feedback = notice();
    main.replaceChildren(feedback.root, button(t('app.reload'), render));
    feedback.show(errorText(error, t), 'error');
  }
  main.setAttribute('aria-busy', 'false');
  main.focus();
}

async function start() {
  try {
    await syncSession();
    window.addEventListener('hashchange', render);
    render();
  } catch (error) {
    main.setAttribute('aria-busy', 'false');
    try {
      await setLocale(selectLocale(undefined, navigator.language));
    } catch {
      // 语言包也未加载时，入口仍能提供重试。
    }
    main.replaceChildren(node('p', { role: 'alert' },
      ctx.t ? errorText(error, ctx.t) : 'Unable to load the console.'),
    button(ctx.t ? ctx.t('app.reload') : 'Reload', start));
  }
}
start();
