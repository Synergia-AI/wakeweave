// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { execFile } = require('node:child_process');
const path = require('node:path');
const { createSupervisorControl } = require('./supervisor.cjs');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const states = new Set(['running', 'stopped', 'unknown']);

function command(value) {
  if (!Array.isArray(value) || !value.length || value.some(arg => typeof arg !== 'string' || arg.includes('\0'))
      || !path.isAbsolute(value[0])) throw new Error('引擎命令需要绝对路径和固定参数');
  return [...value];
}

function normalize(state, since) {
  const timestamp = typeof since === 'string' ? Date.parse(since) : NaN;
  return { state: states.has(state) ? state : 'unknown',
    since: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null };
}

function engineCommands({ adapter, unit, target, restart, status }) {
  if (adapter === 'command') {
    return { restart: command(restart), status: status == null ? null : command(status),
      parse: output => {
        const { state, since } = JSON.parse(output);
        return normalize(state, since);
      } };
  }
  if (adapter === 'systemd' && typeof unit === 'string' && /^[a-zA-Z0-9_.@:-]+\.service$/u.test(unit)
      && !unit.startsWith('-')) {
    const file = '/usr/bin/systemctl';
    return {
      restart: [file, 'restart', '--', unit],
      status: [file, 'show', '--property=ActiveState', '--property=ActiveEnterTimestamp', '--', unit],
      parse: output => {
        const state = /^ActiveState=(.*)$/mu.exec(output)?.[1];
        const since = /^ActiveEnterTimestamp=(.*)$/mu.exec(output)?.[1];
        return normalize(state === 'active' ? 'running' : state === 'inactive' || state === 'failed' ? 'stopped' : 'unknown',
          state === 'active' ? since : null);
      },
    };
  }
  if (adapter === 'launchd' && typeof target === 'string'
      && /^(?:system|(?:gui|user)\/\d+)\/[a-zA-Z0-9_.-]+$/u.test(target)) {
    return { restart: ['/bin/launchctl', 'kickstart', '-k', target], status: ['/bin/launchctl', 'print', target],
      parse: output => {
        const state = /^\s*state = (.+)$/mu.exec(output)?.[1]?.trim();
        return normalize(state === 'running' ? 'running' : state === 'not running' ? 'stopped' : 'unknown');
      } };
  }
  throw new Error('引擎控制档案无效');
}

function createEngineControl(config = {}, run = exec) {
  const adapter = config.adapter ?? 'none';
  if (adapter === 'none') {
    return {
      status: async () => ({ state: 'unknown', since: null, adapter }),
      restart: async () => ({ restarted: false, instructions: 'Restart the engine using your deployment service manager.' }),
    };
  }
  if (adapter === 'supervisor') {
    const control = createSupervisorControl(config.socketPath);
    return {
      async status() {
        const { state, since, receiving } = await control.status();
        return { ...normalize(state, since), adapter, ...(typeof receiving === 'boolean' && { receiving }) };
      },
      restart: control.restart,
    };
  }
  const commands = engineCommands({ ...config, adapter });
  const execute = ([file, ...args]) => run(file, args, { timeout: 30_000, maxBuffer: 64 * 1024, shell: false });
  return {
    async status() {
      let status = normalize();
      if (commands.status) {
        try {
          status = commands.parse((await execute(commands.status)).stdout);
        } catch {
          // 状态未知时不把宿主命令的输出带进 HTTP。
        }
      }
      return { ...status, adapter };
    },
    async restart() {
      await execute(commands.restart);
      return { restarted: true };
    },
  };
}

module.exports = { createEngineControl };
