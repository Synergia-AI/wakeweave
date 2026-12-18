// SPDX-License-Identifier: AGPL-3.0-only
import { errorText } from '../api.js';
import { acceptsCode, loginHref, pollDelay, shouldPoll } from '../state/agy.js';
import { button, field, node, notice, section, submit } from './ui.js';

const reasons = new Set([
  'helper-unreachable', 'login-start-failed', 'login-url-timeout', 'screen-unrecognized',
  'code-rejected', 'credentials-incomplete', 'main-account', 'duplicate', 'enroll-failed',
  'pool-write-failed', 'pool-conflict', 'engine-restarted', 'expired', 'cancelled', 'internal',
]);

export function enrollmentContent({ api, t, locale }, { signal, overview, onDone }) {
  let enrollment = overview.enrollment;
  let busy = false;
  let generation = 0;
  let timer;
  let delay = 0;

  const feedback = notice();
  const progress = node('p', { role: 'status' });
  const expiry = node('p', { class: 'muted' });
  const link = node('a', { target: '_blank', rel: 'noopener noreferrer' }, t('agy.login'));
  const code = node('input', { type: 'password', required: true, autocomplete: 'off', maxlength: 8192 });
  const send = submit(t('agy.submit'));
  const form = node('form', { class: 'stack' }, field(t('agy.code'), code),
    node('div', { class: 'row' }, send));
  const start = button(t('agy.add'), begin, { class: 'primary' });
  const cancel = button(t('action.cancel'), () => act(() => api.request(path(), { method: 'DELETE' }), cancel));
  const root = section(t('agy.enrollment'), node('div', { class: 'stack' }, progress, expiry, link, form,
    node('div', { class: 'row' }, start, cancel), feedback.root));
  const path = () => `/agy/enrollments/${encodeURIComponent(enrollment.id)}`;

  function render() {
    const pending = shouldPoll(enrollment);
    const waiting = acceptsCode(enrollment);
    const href = loginHref(enrollment);
    const state = enrollment?.state;
    const reason = enrollment?.error?.reason;
    const message = state === 'failed' && reasons.has(reason) ? t(`agy.reason.${reason}`)
      : state ? t(`agy.state.${state}`) : '';
    if (progress.textContent !== message) progress.textContent = message;
    const date = Date.parse(enrollment?.expiresAt);
    expiry.hidden = !pending || !Number.isFinite(date);
    if (!expiry.hidden) expiry.textContent = t('agy.expires', { time: new Date(date).toLocaleString(locale) });
    start.hidden = pending;
    cancel.hidden = !pending;
    link.hidden = !href;
    if (href) link.href = href;
    else link.removeAttribute('href');
    form.hidden = !waiting;
    start.disabled = busy || !overview.available;
    cancel.disabled = busy;
    send.disabled = busy;
    code.disabled = busy;
    if (!waiting) code.value = '';
  }

  function update(next) {
    const previous = enrollment;
    const focused = document.activeElement;
    enrollment = next;
    render();
    if (!busy && !acceptsCode(next) && (focused === link || form.contains(focused))) {
      (shouldPoll(next) ? cancel : start).focus();
    } else if (!busy && focused === cancel && !shouldPoll(next)) {
      start.focus();
    }
    if (next?.state === 'done' && (previous?.state !== 'done' || previous?.id !== next.id)) onDone(next.id);
    return previous?.id !== next?.id || previous?.state !== next?.state;
  }

  function schedule(progressed) {
    clearTimeout(timer);
    if (signal.aborted || !shouldPoll(enrollment)) return;
    delay = pollDelay(delay, progressed);
    timer = setTimeout(poll, delay);
  }

  async function poll() {
    const turn = generation;
    let progressed = false;
    try {
      const next = await api.request(path());
      if (signal.aborted || generation !== turn) return;
      if (next.state === 'unavailable') feedback.show(t('agy.unavailable'), 'error');
      else {
        feedback.show();
        progressed = update(next);
      }
    } catch (error) {
      if (signal.aborted || generation !== turn) return;
      if (error.code === 'not_found') update(null);
      feedback.show(error.code === 'not_found' ? t('agy.missing') : errorText(error, t), 'error');
    }
    schedule(progressed);
  }

  async function act(run, control) {
    if (busy || signal.aborted) return;
    const focused = document.activeElement === control || document.activeElement === code;
    generation += 1;
    clearTimeout(timer);
    busy = true;
    feedback.show();
    render();
    try {
      const next = await run();
      if (signal.aborted) return;
      if (next.state === 'unavailable') feedback.show(t('agy.unavailable'), 'error');
      else update(next);
    } catch (error) {
      if (signal.aborted) return;
      if (error.code === 'not_found') update(null);
      const message = error.code === 'not_found' ? t('agy.missing')
        : control === send && error.code === 'invalid' ? t('agy.invalidCode') : errorText(error, t);
      feedback.show(message, 'error');
    } finally {
      if (!signal.aborted) {
        busy = false;
        render();
        schedule(true);
        if (focused && (document.activeElement === document.body || document.activeElement === control)) {
          const target = acceptsCode(enrollment) ? (control === send ? code : link.hidden ? code : link)
            : shouldPoll(enrollment) ? cancel : start;
          target.focus();
        }
      }
    }
  }

  function begin() {
    return act(async () => {
      try {
        return await api.request('/agy/enrollments', { method: 'POST' });
      } catch (error) {
        if (error.code !== 'conflict' || signal.aborted) throw error;
        const current = await api.request('/agy');
        if (!current.enrollment) throw error;
        return current.enrollment;
      }
    }, start);
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (busy || !acceptsCode(enrollment)) return;
    const body = { code: code.value };
    code.value = '';
    act(() => api.request(`${path()}/code`, { method: 'POST', body }), send);
  });

  signal.addEventListener('abort', () => {
    clearTimeout(timer);
    code.value = '';
  }, { once: true });
  render();
  if (!signal.aborted && enrollment?.state === 'done') onDone(enrollment.id);
  schedule(true);
  return root;
}
