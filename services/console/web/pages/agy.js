// SPDX-License-Identifier: AGPL-3.0-only
import { errorText } from '../api.js';
import { enrollmentContent } from '../components/agy-enrollment.js';
import { button, node, notice, section } from '../components/ui.js';
import { switchIntent } from '../state/agy.js';

function usageView(account, t, locale) {
  const groups = account.usage?.groups ?? [];
  const formatDate = time => new Date(time).toLocaleString(locale);
  const percentage = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const quotas = groups.flatMap(group => group.buckets.map(bucket => node('li', {},
    t('agy.quota', {
      group: group.name || t('agy.unknown'),
      window: bucket.window === 'weekly' ? t('agy.weekly') : bucket.window === '5h' ? t('agy.fiveHours')
        : bucket.window || t('agy.unknown'),
      remaining: bucket.remaining === null ? t('agy.unknown') : percentage.format(bucket.remaining),
    }),
    bucket.resetAt ? node('span', { class: 'muted' }, ` ${t('agy.resets', { time: formatDate(bucket.resetAt) })}`) : null)));
  return node('div', { class: 'stack' },
    node('p', { class: 'muted' }, t('agy.usageAt', { time: account.usageAt ? formatDate(account.usageAt) : t('agy.unknown') })),
    quotas.length ? node('ul', {}, ...quotas) : node('p', { class: 'muted' }, t('agy.noUsage')));
}

async function agyContent(ctx, { signal }) {
  const { api, t, locale } = ctx;
  const overview = await api.request('/agy');
  if (!overview.available) {
    const reason = overview.reason === 'engine-unavailable' ? 'agy.engineUnavailable'
      : overview.reason === 'pool-disabled' ? 'agy.poolDisabled' : 'agy.unavailable';
    return section(t('agy.accounts'), node('div', { class: 'stack' },
      node('p', { role: 'status' }, t(reason)),
      node('div', { class: 'row' }, button(t('app.reload'), () => ctx.render()),
        node('a', { href: ctx.session.setupComplete ? '#status' : '#setup' },
          t(ctx.session.setupComplete ? 'nav.status' : 'nav.setup')))));
  }
  let accounts = overview.accounts;
  let armed = null;
  let busy = false;
  let refreshId = 0;

  const feedback = notice();
  const list = node('div', { class: 'stack' });
  const refresh = button(t('agy.refresh'), () => mutate(refresh, '/agy/usage/refresh', { method: 'POST' },
    'agy.refreshing', 'agy.refreshed', 'agy.refreshFailed'));
  const rows = new Map();

  function updateButtons() {
    refresh.disabled = busy || !overview.available || !accounts.some(account => account.active);
    for (const [id, { select, cancel, label }] of rows) {
      select.textContent = t(armed === id ? 'agy.confirmSwitch' : 'agy.switch', { label });
      select.disabled = busy;
      cancel.hidden = armed !== id;
      cancel.disabled = busy;
    }
  }

  function renderAccounts() {
    rows.clear();
    if (!accounts.length) {
      list.replaceChildren(node('p', { class: 'muted' }, t('agy.empty')));
    } else {
      list.replaceChildren(node('ul', { class: 'station-list' }, ...accounts.map(account => {
        const { id, label, active } = account;
        let controls;
        if (!active) {
          const select = button('', () => {
            const intent = switchIntent(armed, id);
            armed = intent.armed;
            updateButtons();
            if (intent.accountId) mutate(select, '/agy/active', { method: 'PUT', body: { accountId: intent.accountId } },
              'agy.switching', 'agy.switched', 'agy.switchFailed');
          });
          const cancel = button(t('action.cancel'), () => {
            armed = null;
            updateButtons();
            select.focus();
          });
          rows.set(id, { select, cancel, label });
          controls = node('div', { class: 'row' }, select, cancel);
        }
        return node('li', {}, node('div', { class: 'stack' },
          node('p', {}, node('strong', {}, label), ` · ${t(active ? 'agy.active' : 'agy.inactive')}`),
          usageView(account, t, locale), controls));
      })));
    }
    updateButtons();
  }

  async function reloadAccounts() {
    const id = ++refreshId;
    const state = await api.request('/agy');
    if (signal.aborted || id !== refreshId) return;
    if (!state.available) throw new Error('unavailable');
    const focused = document.activeElement;
    const focusedRow = [...rows.entries()].find(([, row]) => row.select === focused || row.cancel === focused);
    accounts = state.accounts;
    renderAccounts();
    if (focusedRow) (rows.get(focusedRow[0])?.select ?? refresh).focus();
  }

  async function mutate(control, path, options, pending, success, failure) {
    if (busy || signal.aborted) return;
    const restoreFocus = document.activeElement === control;
    busy = true;
    armed = null;
    updateButtons();
    feedback.show(t(pending));
    try {
      const result = await api.request(path, options);
      if (signal.aborted) return;
      if (result.state !== 'unavailable') await reloadAccounts();
      if (signal.aborted) return;
      feedback.show(t(result.state === 'unavailable' ? 'agy.unavailable' : success),
        result.state === 'unavailable' ? 'error' : 'success');
    } catch (error) {
      if (!signal.aborted) {
        const message = error.message === 'unavailable' ? t('agy.unavailable')
          : error.code === 'verify_failed' || error.code === 'conflict' ? t(failure) : errorText(error, t);
        feedback.show(message, 'error');
      }
    } finally {
      if (!signal.aborted) {
        busy = false;
        updateButtons();
        if (restoreFocus && (document.activeElement === document.body || document.activeElement === control)) {
          const replacement = rows.get(options.body?.accountId)?.select ?? refresh;
          (control.isConnected ? control : replacement).focus();
        }
      }
    }
  }

  renderAccounts();
  let doneId = overview.enrollment?.state === 'done' ? overview.enrollment.id : null;
  return node('div', { class: 'stack' },
    section(t('agy.accounts'), list, node('div', { class: 'row' }, refresh), feedback.root),
    enrollmentContent(ctx, { signal, overview, onDone(id) {
      if (id === doneId) return;
      doneId = id;
      reloadAccounts().catch(() => {
        if (!signal.aborted) feedback.show(t('agy.reloadFailed'), 'error');
      });
    } }));
}

export async function agyPage(ctx, scope) {
  return node('div', { class: 'page' }, node('h1', {}, ctx.t('nav.agy')), await agyContent(ctx, scope));
}
