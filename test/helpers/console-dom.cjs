// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { setTimeout: pause } = require('node:timers/promises');

function installConsoleDom(t, client) {
  const document = {};
  function element(tag) {
    const classes = new Set();
    return {
      tag, children: [], attrs: {}, listeners: {}, value: '', disabled: false, hidden: false, isConnected: true,
      classList: { add: token => classes.add(token), remove: token => classes.delete(token) },
      setAttribute(name, value) {
        this.attrs[name] = String(value);
        if (name === 'hidden' || name === 'disabled') this[name] = true;
      },
      removeAttribute(name) {
        delete this.attrs[name];
        if (name === 'hidden' || name === 'disabled') this[name] = false;
      },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      addEventListener(name, listener) { this.listeners[name] = listener; },
      focus() { document.activeElement = this; },
      contains(child) { return Boolean(find(this, item => item === child)); },
      querySelector(selector) {
        const attr = /^\[([^=\]]+)(?:="([^"]+)")?\]$/u.exec(selector);
        return find(this, item => attr
          ? attr[2] === undefined ? Object.hasOwn(item.attrs, attr[1]) : item.attrs[attr[1]] === attr[2]
          : item.tag === selector);
      },
      get textContent() { return this.children.map(child => child?.textContent ?? child).join(''); },
      set textContent(value) { this.children = [String(value)]; },
    };
  }

  function find(root, match) {
    if (!root || typeof root !== 'object') return;
    if (match(root)) return root;
    for (const child of root.children) {
      const found = find(child, match);
      if (found) return found;
    }
  }

  const header = element('header');
  const main = element('main');
  const browserStorage = new Map();
  const windowEvents = {};
  let hash = '';
  Object.assign(document, { createElement: element, body: main, documentElement: element('html'),
    querySelector: selector => selector === '#main' ? main : header });
  const globals = {
    document,
    navigator: { language: 'en-US' },
    window: { addEventListener(name, listener) { windowEvents[name] = listener; } },
    location: {
      get hash() { return hash; },
      set hash(value) {
        hash = '#' + value.replace(/^#/u, '');
        queueMicrotask(() => windowEvents.hashchange());
      },
    },
    history: { replaceState(_state, _unused, value) { hash = value; } },
    localStorage: { getItem: key => browserStorage.get(key) ?? null,
      setItem: (key, value) => browserStorage.set(key, value) },
    async fetch(url, options) {
      if (url instanceof URL) {
        const resource = '/i18n/' + url.pathname.split('/').at(-1);
        const reply = await client.send('GET', resource, { raw: true });
        return Response.json(reply.body, { status: reply.status });
      }
      const route = url.replace(/^\/api\/v1/u, '');
      const response = await client.send(options.method, route, { body: options.body && JSON.parse(options.body),
        headers: Object.fromEntries(Object.entries(options.headers).map(([key, value]) => [key.toLowerCase(), value])) });
      return new Response(response.text || null, { status: response.status, headers: response.headers });
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
  }

  async function waitFor(tag, text) {
    for (let attempt = 0; attempt < 300; attempt++) {
      const item = find(main, node => node.tag === tag && node.textContent === text);
      if (item && main.attrs['aria-busy'] !== 'true') return item;
      await pause(10);
    }
    assert.fail(`页面缺少 ${tag}：${text}。当前文本：${main.textContent}`);
  }

  function control(tag, scope = main) {
    const item = find(scope, node => node.tag === tag);
    assert.ok(item, tag);
    return item;
  }

  return { document, main, waitFor, control, go: route => { globals.location.hash = route; },
    async click(text) {
      const item = await waitFor('button', text);
      assert.equal(item.disabled, false);
      assert.equal(item.hidden, false);
      await item.listeners.click();
    },
    submit(form = control('form')) { return form.listeners.submit({ preventDefault() {} }); },
  };
}

module.exports = { installConsoleDom };
