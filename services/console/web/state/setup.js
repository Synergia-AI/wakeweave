// SPDX-License-Identifier: AGPL-3.0-only
export const setupSteps = ['telegram', 'stations', 'chains', 'persona', 'agy', 'finish'];

export function currentStep(state) {
  if (setupSteps.includes(state.current)) return state.current;
  return setupSteps.find(id => stepStatus(state, id) === 'todo') ?? 'finish';
}

export function stepStatus(state, id) {
  return state.steps.find(step => step.id === id)?.status ?? 'todo';
}

export function moveStep(state, from, direction) {
  const index = setupSteps.indexOf(from);
  if (index < 0) return currentStep(state);
  if (direction === 'back') return setupSteps[index - 1] ?? from;
  if (stepStatus(state, from) === 'todo') return from;
  return setupSteps[index + 1] ?? from;
}
