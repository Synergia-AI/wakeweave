// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../../..');
const selection = 'deploy/selection.example.json';
const companions = require('../../../deploy/profiles/example/companions.json');
const examplePack = 'persona/example';
const exampleProfile = 'deploy/profiles/example';

function copy(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(path.join(root, source), target, { recursive: true });
}

test('仅有示例资料的检出能离线安装并组装一个群聊回合', (t) => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-example-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const files = [
    examplePack, exampleProfile, 'deploy/install-profile', 'channels/telegram/transport/bot-api-origin.cjs',
    'core/config/deploy-root.js', 'core/config/deployment-environment.cjs',
    'core/config/deployment-environment-aliases.cjs', 'core/contracts', 'core/history/legacy-group-history-view.js',
    'core/turn/group-prompt-text.js', 'core/turn/group-packaging.js', 'channels/telegram/group/group-prompt.js',
    'apps/shared/deployment-selection.js', 'apps/shared/install-agent-deploy-profile.js',
    'apps/shared/install-agent-persona-pack.js',
  ];
  for (const file of files) copy(file, path.join(scratch, file));
  copy(selection, path.join(scratch, 'deploy/local/selection.json'));

  // 子进程从本地选择文件读取配置，隔离主测试套预加载的档案和环境。
  const env = {
    PATH: process.env.PATH,
    HOME: scratch,
    TMPDIR: scratch,
    OPENSSL_CONF: process.env.OPENSSL_CONF || '/dev/null',
  };
  const run = (...args) => execFileSync(process.execPath, args, { cwd: scratch, env, encoding: 'utf8' });
  const units = 'deploy/local/units';
  run('deploy/install-profile', '--units-dir', units);
  for (const [file, source] of Object.entries(companions)) {
    const target = source.startsWith('units/') ? path.join(units, source.slice(6)) : file;
    assert.deepEqual(
      fs.readFileSync(path.join(scratch, target)),
      fs.readFileSync(path.join(root, exampleProfile, source)),
      target,
    );
  }

  const output = run('-e', `
    const pack = require('./apps/shared/install-agent-persona-pack.js');
    const profile = require('./apps/shared/install-agent-deploy-profile.js');
    const { buildGroupBatchRequest } = require('./channels/telegram/group/group-prompt.js');
    const { groupModeSystemRules } = require('./core/turn/group-prompt-text.js');
    const { owner, agent, family } = pack.section('names');
    const text = '你好，' + agent;
    const request = buildGroupBatchRequest([{ messageId: 7, senderName: owner, text, sentAt: new Date(0).toISOString() }]);
    const topics = require('./persona/example').examplePersonaTopics;
    process.stdout.write(JSON.stringify({
      owner, agent, family, topics: topics.filter(name => Object.keys(pack.section(name)).length),
      profile, prompt: request.modelText, history: request.historyText,
      rules: groupModeSystemRules(), targets: request.targetMessageIds, text,
    }));
  `);
  const result = JSON.parse(output);
  const { personaPack, examplePersonaTopics } = require('../../../persona/example');
  const { deployProfile } = require('../../../deploy/profiles/example/index.cjs');
  assert.deepEqual([result.owner, result.agent, result.family],
    ['owner', 'agent', 'family'].map(name => personaPack.section('names')[name]));
  assert.deepEqual(result.topics, examplePersonaTopics);
  assert.deepEqual(result.profile, {
    ...deployProfile,
    paths: { ...deployProfile.paths, telegramBotLimitsFile: path.join(scratch, 'bot-limits.json') },
  });
  assert.deepEqual(result.targets, [7]);
  assert.ok(result.prompt.includes(result.family) && result.prompt.includes(result.text));
  assert.ok(result.history.includes(result.text));
  assert.ok(result.rules.includes(result.owner));
});

function entryCandidates(name) {
  return fs.readdirSync(root).filter(file => file.endsWith(`-${name}.js`));
}

const publicRoots = [
  'README.md', 'README.en.md', 'LICENSE', 'package.json', '.github/workflows/verify.yml',
  'bridge.js', ...['engine', 'terminal', 'event-worker', 'memory-worker'].flatMap(name => entryCandidates(name)),
  ...entryCandidates('status-worker'), 'agy-tools-mcp-shim.cjs', 'docs/guide', 'apps/bridge', 'apps/engine', 'apps/shared',
  'apps/terminal', 'apps/workers', 'channels', 'core', 'deploy/install-profile',
  'deploy/deployment-selection.sh', exampleProfile, selection,
  'heartbeat', 'memory', examplePack, 'providers', 'safety', 'services', 'shared', 'tools',
];

// 记下实现目录或选择值的直接引用。共用装配器名称、协议字段与历史资料路径另有各自的契约。
function privateReferences(source) {
  const found = [];
  const implementationPath = /(?:^|[^\w-])(?:persona|deploy\/profiles)\/([\w-]+)(?=\/|[\s`'"]|$)/gm;
  for (const [, name] of source.matchAll(implementationPath)) {
    if (!['example', 'handover'].includes(name)) found.push(name);
  }
  const selectionValue = /(?:AGENT_PERSONA_PACK|AGENT_DEPLOY_PROFILE|["']personaPack["']|["']deployProfile["'])\s*[:=]\s*["']?([\w-]+)(?=["'\s,]|$)/g;
  for (const [, name] of source.matchAll(selectionValue)) {
    if (name !== 'example') found.push(name);
  }
  return found;
}

function* candidateFiles(relative) {
  const absolute = path.join(root, relative);
  const stat = fs.lstatSync(absolute);
  if (stat.isFile()) {
    yield relative;
  } else if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(absolute)) {
      if (['node_modules', '__pycache__'].includes(entry) || entry.startsWith('.')) continue;
      if (/^deploy-profile\.(?:sh|cjs)$/.test(entry) && Object.hasOwn(companions, path.join(relative, entry))) continue;
      if (path.join(relative, entry) === 'services/coord/deploy/units') continue;
      yield* candidateFiles(path.join(relative, entry));
    }
  }
}

test('公开候选的运行源码、示例和指南只直接引用示例选择', () => {
  const invalid = ['../../persona/' + 'local-pack/', 'deploy/profiles/' + 'local-profile/',
    'AGENT_PERSONA_PACK=' + 'local-pack', '"deployProfile": ' + '"local-profile"'];
  for (const source of invalid) assert.equal(privateReferences(source).length, 1);
  const problems = [];
  for (const file of publicRoots.flatMap(entry => [...candidateFiles(entry)])) {
    const contents = fs.readFileSync(path.join(root, file));
    if (!contents.includes(0) && privateReferences(contents.toString('utf8')).length) problems.push(file);
  }
  assert.deepEqual(problems, [], '公开候选文件包含具体的非示例部署选择');
});

test('原生示例未指定 TELEGRAM_API_BASE 时，桥和控制台 getMe 同源', async () => {
  const { createTelegramPort } = require('../../../services/console/server/telegram.cjs');
  const { deployProfile } = require('../../../deploy/profiles/example/index.cjs');
  const bridge = execFileSync(process.execPath, ['-e', `
    require('./apps/shared/install-agent-deploy-profile.js');
    const { normalizeTelegramApiBase } = require('./channels/telegram/transport/telegram-api-base.cjs');
    process.stdout.write(normalizeTelegramApiBase(process.env.TELEGRAM_API_BASE));
  `], { cwd: root, env: { AGENT_DEPLOY_PROFILE: 'example', OPENSSL_CONF: '/dev/null' }, encoding: 'utf8' });
  let request;
  const port = createTelegramPort({
    baseUrl: deployProfile.console.telegramApiBase,
    fetchImpl: async url => {
      request = url;
      return { ok: false };
    },
  });
  await port.getMe('fixture');
  assert.equal(request.pathname, '/botfixture/getMe');
  assert.equal(bridge, request.origin);
});
