// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { analyzeJavaScript } = require('../../../apps/scripts/refactor/javascript-source.cjs');
const { openDatabase, SCHEMA_VERSION } = require('../../../services/coord/database.cjs');

const root = path.resolve(__dirname, '../../..');

function scratch(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'release-runtime-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('发布运行时能初始化、提交并重新读取协调 SQLite 库', t => {
  const database = path.join(scratch(t), 'coord.sqlite');
  const { db, sql } = openDatabase(database);
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    sql('BEGIN IMMEDIATE');
    db.prepare('UPDATE flow_state SET revision = ? WHERE id = 1').run(17);
    sql('COMMIT');
  } finally {
    db.close();
  }
  const reopened = openDatabase(database).db;
  try {
    assert.equal(reopened.prepare('SELECT v FROM meta WHERE k = ?').get('schema').v, String(SCHEMA_VERSION));
    assert.equal(reopened.prepare('SELECT revision FROM flow_state WHERE id = 1').get().revision, 17);
  } finally {
    reopened.close();
  }
});

test('发布运行时的内嵌 Acorn 能通过维护解析器解析 CJS 和 ESM', () => {
  const cjs = analyzeJavaScript('module.exports = value?.name;', 'sample.cjs');
  assert.equal(cjs.ast.body[0].expression.right.type, 'ChainExpression');
  const esm = analyzeJavaScript('export const value = await Promise.resolve(1);', 'sample.mjs');
  assert.equal(esm.ast.body[0].declaration.declarations[0].init.type, 'AwaitExpression');
});

test('发布运行时用容器档案启动真实桥，并从合成模型接到应答', t => {
  const directory = scratch(t);
  const persona = 'example';
  const profile = path.join(root, 'deploy/profiles/example/docker.cjs');
  fs.writeFileSync(path.join(directory, '.env'),
    `WORKDIR=${directory}\nBOT_TOKEN=fixture\nNEWAPI_KEY=fixture\nNEWAPI_URL=https://model.invalid\n`);
  fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify({
    privateUserIds: ['7'], engineMode: 'inprocess', backendMode: 'openrouter',
    model: 'fixture-model', privateStreaming: false, heartbeatEnabled: false, memoryHub: false,
  }));
  const input = '发布运行时启动探针';
  const reply = '发布运行时模型应答';
  const preload = path.join(directory, 'model.cjs');
  fs.writeFileSync(preload, `
    const assert = require('node:assert/strict');
    const lifecycle = require(process.cwd() + '/apps/bridge/bridge-lifecycle.cjs');
    const create = lifecycle.createBridgeLifecycle;
    let requested = false;
    // 只在测试进程内核对原文，让同长度的错答也能使探针失败。
    lifecycle.createBridgeLifecycle = () => {
      const bridge = create();
      const start = bridge.start;
      bridge.start = options => start({
        ...options,
        async askAgent(...args) {
          const answer = await options.askAgent(...args);
          assert.ok(requested);
          assert.ok(answer === ${JSON.stringify(reply)});
          require('node:fs').writeFileSync(__dirname + '/verified', 'ok');
          return answer;
        },
      });
      return bridge;
    };
    globalThis.fetch = async (url, options) => {
      assert.equal(String(url), 'https://model.invalid/v1/chat/completions');
      assert.equal(options.method, 'POST');
      const request = JSON.parse(options.body);
      assert.equal(request.model, 'fixture-model');
      assert.ok(JSON.stringify(request.messages.at(-1).content).includes(${JSON.stringify(input)}));
      requested = true;
      return Response.json({ choices: [{ message: { content: ${JSON.stringify(reply)} }, finish_reason: 'stop' }] });
    };
  `);
  const result = spawnSync(process.execPath, ['--require', preload, 'apps/bridge/bridge.js', '--test', input], {
    cwd: root, encoding: 'utf8', timeout: 30_000,
    env: {
      HOME: directory, TMPDIR: directory, PATH: path.dirname(process.execPath),
      AGENT_DEPLOY_ROOT: directory, AGENT_PERSONA_PACK: persona, AGENT_DEPLOY_PROFILE: profile,
      ...(process.env.OPENSSL_CONF ? { OPENSSL_CONF: process.env.OPENSSL_CONF } : {}),
    },
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout);
  assert.equal(fs.readFileSync(path.join(directory, 'verified'), 'utf8'), 'ok');
  const logs = result.stdout + result.stderr;
  assert.ok(!logs.includes(reply) && !logs.includes(input), '测试日志包含请求或应答原文');
  assert.match(logs, /\[response-contract\] dm_natural_text_v1 first_pass=1 repair_attempts=0 success=1/u);
  const timeline = JSON.parse(/\[provider-timeline\] (.+)/u.exec(logs)[1]);
  assert.equal(timeline.outcome, 'success');
  assert.equal(timeline.attempts[0].outcome, 'accepted');
  assert.equal(timeline.attempts[0].httpStatus, 200);
  assert.ok(result.stdout.trimEnd().endsWith(`测试回复已生成，字符数=${reply.length}`));
});
