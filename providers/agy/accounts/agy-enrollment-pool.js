// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const { normalizePoolList, normalizeAccountsConfig } = require('../executor/agy-main-config.js');
const { AgyAccountSwitcher } = require('./agy-account-switch.js');

function configuredAccounts(config) {
  const accounts = config?.agyMain?.accounts;
  if (config?.agyMain?.enabled !== true || accounts?.enabled !== true || !Array.isArray(accounts.pool)) {
    throw new Error('配置里的 agy 号池未启用或名单无效。');
  }
  return accounts;
}

function createEnrollmentPool({ configStore, executor }) {
  function checkFile(rosterFile) {
    if (rosterFile && fs.realpathSync(rosterFile) !== fs.realpathSync(configStore.file)) {
      throw new Error('号池读取的配置与引擎写入的配置不是同一个文件。');
    }
  }

  function ids() {
    const accounts = configuredAccounts(configStore.read());
    checkFile(executor.accounts?.roster.file || accounts.configFile);
    return normalizePoolList(accounts.pool).map(({ id }) => id);
  }

  return {
    ids,
    add(accountId, label) {
      const result = configStore.update((config) => {
        const accounts = configuredAccounts(config);
        checkFile(executor.accounts?.roster.file || accounts.configFile);
        const entries = normalizePoolList(accounts.pool);
        const index = entries.findIndex(({ id }) => id === accountId);
        const previous = index < 0 ? entries.at(-1) : entries[index - 1];
        const position = previous ? `排在 ${previous.id} 后面` : '是池里第一个号';
        if (index < 0) {
          const account = { id: accountId, label };
          const roster = executor.accounts?.roster;
          if (roster && !roster.accepts([...entries, account])) {
            throw Object.assign(new Error('配置删改了运行中的号池名单。'), { code: 'CONFIG_CONFLICT' });
          }
          accounts.pool.push(account);
        }
        return { unchanged: index >= 0, position, accounts };
      });
      // 空池启动时原本没有换号器。第一号落盘后才建立，仍由 roster 收进运行中的号池。
      const existing = executor.accounts;
      const normalized = existing ? null : normalizeAccountsConfig(result.accounts);
      const switcher = existing || AgyAccountSwitcher.forExecutor(executor, {
        ...normalized, pool: [], configFile: configStore.file,
      });
      try {
        switcher.roster.check({ force: true });
        if (!switcher.roster.has(accountId) || !ids().includes(accountId)) {
          throw new Error('名单已经写入，引擎尚未读到这个号。');
        }
        if (!existing) executor.accounts = switcher;
      } catch (error) {
        if (!existing) switcher.stop();
        throw error;
      }
      return result.position;
    },
  };
}

module.exports = { createEnrollmentPool };
