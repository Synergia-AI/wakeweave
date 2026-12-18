// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const path = require('node:path');
const { readJson, writeJson } = require('./files.cjs');
const { ConsoleError, invalid } = require('./errors.cjs');

function createSetup({ root, directory, stations, engine }) {
  const { createConfigJsonStore } = require('../../../core/config/config-json-store.js');
  const { parseDeploymentJson } = require('../../../core/config/deployment-json.cjs');
  const config = createConfigJsonStore(path.join(root, 'config.json'), {
    parse: bytes => parseDeploymentJson(bytes.toString('utf8')),
  });
  const file = path.join(directory, 'wizard.json');
  let marks = readJson(file);

  function save(id, value = true) {
    const next = { ...marks, [id]: value };
    writeJson(file, next);
    marks = next;
  }

  function state() {
    const steps = [
      { id: 'telegram', status: marks.telegram ? 'done' : 'todo' },
      { id: 'stations', status: stations.list().stations.some(station => station.status === 'ok') ? 'done' : 'todo' },
      { id: 'chains', status: marks.chains ? 'done' : 'todo' },
      { id: 'persona', status: marks.persona ? 'done' : 'todo' },
      { id: 'agy', status: marks.agy ?? (marks.finish ? 'skipped' : 'todo') },
      { id: 'finish', status: marks.finish ? 'done' : 'todo' },
    ];
    const current = steps.find(step => step.status === 'todo')?.id ?? null;
    return current === 'finish' ? { steps, current, syncCommandMenu: config.read().syncCommandMenu !== false }
      : { steps, current };
  }

  async function finish({ syncCommandMenu } = {}) {
    if (state().steps.some(step => step.id !== 'finish' && step.status === 'todo')) throw invalid();
    if (marks.finish) return marks.finish;
    if (syncCommandMenu !== undefined) {
      if (typeof syncCommandMenu !== 'boolean') throw invalid('syncCommandMenu');
      // 先落盘再重启，桥的首次轮询就要遵守这次选择。
      config.update(value => {
        if ((value.syncCommandMenu !== false) === syncCommandMenu) return { unchanged: true };
        value.syncCommandMenu = syncCommandMenu;
      });
    }
    const result = await engine.restart();
    save('finish', result);
    return result;
  }

  function setAgy(status) {
    if (!marks.finish && marks.agy !== 'done' && marks.agy !== status) save('agy', status);
    return state();
  }

  return { state, finish, mark: save, setAgy, complete: () => Boolean(marks.finish) };
}

function createPreferences(directory) {
  const file = path.join(directory, 'preferences.json');
  let { locale = null } = readJson(file);
  return {
    get: () => locale,
    set({ locale: requested }) {
      if (requested !== 'zh-CN' && requested !== 'en') throw invalid('locale');
      writeJson(file, { locale: requested });
      locale = requested;
      return { locale };
    },
  };
}

module.exports = { createSetup, createPreferences };
