// SPDX-License-Identifier: AGPL-3.0-only
import { setupSteps, stepStatus } from '../state/setup.js';
import { node } from './ui.js';

export function stepsBar(t, state, current) {
  return node('ol', { class: 'steps', 'aria-label': t('setup.progress') },
    ...setupSteps.filter(id => id !== 'agy' || current === 'agy').map(id => {
      const status = stepStatus(state, id);
      return node('li', {
        'aria-current': id === current ? 'step' : null,
        'data-done': status === 'done',
      }, status === 'done' ? node('span', { 'aria-hidden': 'true' }, '✓ ') : null,
      t(`setup.${id}`), status === 'done' ? node('span', { class: 'visually-hidden' }, t('setup.done')) : null);
    }));
}
