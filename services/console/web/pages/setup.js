// SPDX-License-Identifier: AGPL-3.0-only
import { errorText } from '../api.js';
import { stepsBar } from '../components/steps.js';
import { button, field, node, notice, section, select, submit } from '../components/ui.js';
import { currentStep, moveStep, stepStatus } from '../state/setup.js';
import { chainContent } from './chains.js';
import { personaContent } from './persona.js';
import { stationContent } from './stations.js';
import { restartText } from './status.js';

function telegramContent({ api, t }) {
  const token = node('input', { type: 'password', required: true, autocomplete: 'off' });
  const owner = node('input', { inputmode: 'numeric', pattern: '[0-9]+', required: true });
  const save = submit(t('setup.checkTelegram'));
  const feedback = notice();
  const form = node('form', {},
    node('div', { class: 'fields' }, field(t('setup.botToken'), token), field(t('setup.ownerId'), owner)),
    node('div', { class: 'row' }, save), feedback.root);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (save.disabled) return;
    const body = { botToken: token.value, ownerId: owner.value };
    token.value = '';
    save.disabled = true;
    feedback.show(t('setup.checkingTelegram'));
    try {
      const { bot } = await api.request('/setup/telegram', { method: 'PUT', body });
      feedback.show(`${t('setup.telegramSaved', { username: bot.username ?? bot.id })} ${t('setup.telegramOwnerSaved')}`, 'success');
    } catch (error) {
      feedback.show(errorText(error, t), 'error');
    } finally {
      save.disabled = false;
    }
  });
  return section(t('setup.telegram'), form);
}

function finishContent(ctx, state) {
  const menu = select([['sync', ctx.t('setup.syncMenu')], ['keep', ctx.t('setup.keepMenu')]],
    state.syncCommandMenu === false ? 'keep' : 'sync');
  const { api, t } = ctx;
  const feedback = notice();
  const status = node('a', { href: '#status', hidden: true }, t('nav.status'));
  const telegram = node('a', { href: '#telegram', hidden: true }, t('nav.telegram'));
  const agy = node('a', { href: '#agy', hidden: true }, t('nav.agy'));
  const finish = button(t('setup.finishAction'), async () => {
    finish.disabled = true;
    feedback.show();
    try {
      if (ctx.locale !== ctx.session.locale) {
        await api.request('/preferences', { method: 'PUT', body: { locale: ctx.locale } });
        ctx.session = { ...ctx.session, locale: ctx.locale };
      }
      const result = await api.request('/setup/finish', { method: 'POST', body: { syncCommandMenu: menu.value === 'sync' } });
      feedback.show(restartText(result, t), result.restarted ? 'success' : 'info');
      status.hidden = false;
      telegram.hidden = false;
      agy.hidden = false;
      status.focus();
      ctx.session = { ...ctx.session, setupComplete: true };
    } catch (error) {
      feedback.show(errorText(error, t), 'error');
      finish.disabled = false;
    }
  }, { class: 'primary' });
  return section(t('setup.finish'), node('div', { class: 'stack' },
    node('p', {}, t('setup.botWarning')), field(t('setup.menu'), menu),
    feedback.root, node('div', { class: 'row' }, finish, status, telegram, agy)));
}

export async function setupPage(ctx, { signal }) {
  const { api, t } = ctx;
  let state = await api.request('/setup/state');
  const step = currentStep(state);
  const content = node('div', { class: 'stack' });
  const page = node('div', { class: 'page' }, node('h1', {}, t('nav.setup')), content);
  const sections = {
    telegram: () => telegramContent(ctx),
    stations: () => stationContent(ctx),
    chains: () => chainContent(ctx),
    persona: () => personaContent(ctx),
    agy: () => section(t('setup.agy'), node('p', {}, t('setup.agyAfter'))),
    finish: () => finishContent(ctx, state),
  };
  let stepLifetime;

  async function renderStep(target) {
    const lifetime = new AbortController();
    const stepSignal = AbortSignal.any([signal, lifetime.signal]);
    const isAgy = target === 'agy';
    let moving = false;
    const feedback = notice();
    const back = button(t('setup.back'), () => move('back'), { disabled: target === 'telegram' });
    const next = button(t('setup.next'), () => move('next'), {
      class: 'primary', hidden: target === 'finish',
    });
    function updateNavigation() {
      next.disabled = moving;
      back.disabled = moving || target === 'telegram';
    }
    async function move(direction) {
      if (moving || stepSignal.aborted) return;
      moving = true;
      updateNavigation();
      feedback.show();
      try {
        state = await api.request('/setup/state');
        if (stepSignal.aborted) return;
        if (isAgy && direction === 'next' && stepStatus(state, 'agy') === 'todo') {
          const result = await api.request('/setup/agy', {
            method: 'POST', body: { skip: true },
          });
          if (stepSignal.aborted) return;
          state = result;
        }
        const destination = moveStep(state, target, direction);
        if (destination === target) {
          feedback.show(t('setup.completeFirst'), 'error');
        } else {
          await renderStep(destination);
          if (!signal.aborted) content.querySelector('[aria-current="step"]').focus();
        }
      } catch (error) {
        if (!stepSignal.aborted) feedback.show(errorText(error, t), 'error');
      } finally {
        moving = false;
        updateNavigation();
      }
    }

    const view = await sections[target]();
    if (stepSignal.aborted) return;
    stepLifetime?.abort();
    stepLifetime = lifetime;
    updateNavigation();
    const stepBar = stepsBar(t, state, target);
    stepBar.querySelector('[aria-current="step"]').tabIndex = -1;
    content.replaceChildren(stepBar, view, feedback.root, node('div', { class: 'row' }, back, next));
  }

  if (step === 'finish' && stepStatus(state, 'finish') === 'done') {
    return node('div', { class: 'page' }, node('h1', {}, t('nav.setup')),
      section(t('setup.completed'), node('div', { class: 'row' },
        node('a', { href: '#status' }, t('nav.status')), node('a', { href: '#telegram' }, t('nav.telegram')))));
  }
  await renderStep(step);
  return page;
}
