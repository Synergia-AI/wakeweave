// SPDX-License-Identifier: AGPL-3.0-only
export function node(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === true) element.setAttribute(name, '');
    else if (value !== false && value != null) element.setAttribute(name, value);
  }
  element.append(...children.filter(child => child != null));
  return element;
}

export function button(label, action, attrs = {}) {
  const control = node('button', { type: 'button', ...attrs }, label);
  control.addEventListener('click', action);
  return control;
}

export function submit(label) {
  return node('button', { type: 'submit', class: 'primary' }, label);
}

export function field(label, control) {
  return node('label', { class: 'field' }, node('span', {}, label), control);
}

export function select(options, value, attrs = {}) {
  const control = node('select', attrs,
    ...options.map(([id, label]) => node('option', { value: id }, label)));
  control.value = value;
  return control;
}

export function notice() {
  const root = node('div', { class: 'notices' });
  const status = node('p', { role: 'status' });
  const alert = node('p', { role: 'alert' });
  root.append(status, alert);
  return {
    root,
    show(message = '', tone = 'info') {
      status.className = `notice ${tone}`;
      alert.className = 'notice error';
      status.textContent = tone === 'error' ? '' : message;
      alert.textContent = tone === 'error' ? message : '';
    },
  };
}

export function section(title, ...content) {
  return node('section', { class: 'panel' }, node('h2', {}, title), ...content);
}
