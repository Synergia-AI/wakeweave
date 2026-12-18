// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { test } = require('node:test');
const { inspect } = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { installDeployProfile, installedDeployProfile } = require('../../../core/contracts/deploy-profile.js');
const { deployProfile: example } = require('../../../deploy/profiles/example/index.cjs');
const { deployProfile: docker } = require('../../../deploy/profiles/example/docker.cjs');
if (!installedDeployProfile()) installDeployProfile(example);
const { supervise } = require('../../../apps/supervisor/processes.cjs');
const { callChatChain } = require('../../../providers/openai-compatible/provider-chat-json.js');
const { streamChat } = require('../../../providers/openai-compatible/provider-chat-stream.js');
const { dumpRejectedRequest, providerResponseError } = require('../../../providers/openai-compatible/provider-http-diagnostics.js');
const { requestFoldCandidate } = require('../../../providers/helpers/fold-request.js');
const { createEventProviderCall } = require('../../../providers/helpers/event-card-provider.js');
const { createStatusCardProvider } = require('../../../providers/helpers/status-card-provider.js');
const { isQuotaExhausted } = require('../../../providers/helpers/helper-quota-store.js');
const { backgroundProviderStations } = require('../../../providers/routing/provider-stations.js');

const key = 'fake-error-echo-key-573';
const userText = 'sample user text echoed by the upstream';
const message = `quota exhausted: ${key} ${userText}`;
const payload = { error: { message, code: key, type: userText } };
const station = 'sample-station';
const provider = { name: station, url: 'https://fixture.invalid/v1/chat/completions', apiKey: key, model: 'demo' };
const messages = [{ role: 'user', content: userText }];

test('供应商 JSON、SSE、折叠和事件卡异常进入监督日志时只含固定投影', async t => {
  const profile = installedDeployProfile();
  const original = profile.providerDiagnostics;
  profile.providerDiagnostics = undefined;
  t.after(() => { profile.providerDiagnostics = original; });
  let response = () => Response.json(payload, { status: 429 });
  t.mock.method(globalThis, 'fetch', async () => response());
  const output = [];
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(),
    kill() { this.emit('close'); } });
  const supervisor = supervise({ name: 'engine', launch: () => child, log: line => output.push(line) });
  supervisor.start();
  t.after(() => supervisor.stop());
  t.after(() => { child.stdout.end(); child.stderr.end(); });
  const log = line => child.stdout.write(line + '\n');
  const port = { providers: [provider], order: () => [0], maxAttempts: 1, timeoutMs: 1000, log,
    logUsage() {}, onExhausted(error) { throw error; } };

  const rejected = async (run, status) => assert.rejects(run, error => {
    assert.equal(isQuotaExhausted(error), true);
    assert.match(error.message, new RegExp(`^station=${station} kind=[a-z_]+ status=${status} request=[a-z0-9-]+$`, 'u'));
    log(error.stack);
    return true;
  });
  await rejected(callChatChain(messages, null, null, {}, port), 429);
  await rejected(requestFoldCandidate({ provider, model: 'demo', messages, requestTimeoutMs: 1000 }), 429);
  const event = createEventProviderCall({ station, apiKey: key, endpoint: provider.url, fetchImpl: () => response(), log });
  await rejected(event(messages), 429);
  response = () => new Response('data: ' + JSON.stringify(payload) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  await rejected(streamChat(messages, null, null, null, {}, port), 200);
  const statusStation = backgroundProviderStations[0];
  const statusCard = createStatusCardProvider({
    env: { [statusStation.keyEnv]: key, [statusStation.urlEnv]: provider.url },
    config: { foldModelChain: [`${statusStation.name}:demo`] },
    request: () => response(), log, parseProposalText: assert.fail,
  });
  const quotaStore = { admission: () => ({ allowed: true }) };
  const malformed = new SyntaxError(`${key} ${userText}`);
  response = () => ({ ok: true, status: 200, json: async () => { throw malformed; } });
  await assert.rejects(statusCard.generate(messages, { quotaStore }), error => {
    assert.equal(error.code, 'STATUS_RESPONSE_NON_JSON');
    assert.equal(error.cause, undefined);
    log(inspect(error));
    return true;
  });
  response = () => Response.json({ choices: [{ finish_reason: `${key} ${userText}`, message: { content: '' } }] });
  await assert.rejects(statusCard.generate(messages, { quotaStore }), /kind=bad_response status=200 request=/u);
  await nextTurn();
  const logs = output.join('\n');
  assert.match(logs, /\[engine\] \[provider\].*station=sample-station kind=rate_limited status=429 request=/u);
  assert.match(logs, /\[engine\] \[event-provider\] event-1 failed status=429 station=sample-station .*request=event-1/u);
  assert.match(logs, /stream.*station=sample-station kind=bad_response status=200 request=/u);
  assert(!logs.includes(key));
  assert(!logs.includes(userText));
});

test('历史档案开启原文也仅输出分类，私有额度判断仍生效', async t => {
  const profile = installedDeployProfile();
  const original = profile.providerDiagnostics;
  profile.providerDiagnostics = { rawErrors: true };
  t.after(() => { profile.providerDiagnostics = original; });
  const lines = [];
  const event = createEventProviderCall({ station, apiKey: key, endpoint: provider.url,
    fetchImpl: () => Response.json(payload, { status: 429 }), log: line => lines.push(line) });
  await assert.rejects(event(messages), error => {
    assert.equal(isQuotaExhausted(error), true);
    assert(!inspect(error).includes(key));
    assert.match(error.message, /kind=rate_limited status=429/);
    return true;
  });
  assert.match(lines.join(' '), /kind=rate_limited status=429/);
  for (const marker of [userText, key]) assert(!lines.join(' ').includes(marker));
});

test('公开示例默认只投影错误，显式开启后才写入私有、有界、脱敏的 4xx 诊断', async t => {
  assert.notEqual(example.providerDiagnostics?.rawErrors, true);
  assert.notEqual(docker.providerDiagnostics?.rawErrors, true);
  const profile = installedDeployProfile();
  const original = profile.providerDiagnostics;
  const env = process.env.AGENT_DUMP_400_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-diagnostics-'));
  t.after(() => {
    profile.providerDiagnostics = original;
    if (env === undefined) delete process.env.AGENT_DUMP_400_DIR;
    else process.env.AGENT_DUMP_400_DIR = env;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  profile.providerDiagnostics = docker.providerDiagnostics;
  process.env.AGENT_DUMP_400_DIR = '';
  assert.notEqual(providerResponseError({ station, status: 400, message }).message, message);
  dumpRejectedRequest('default', 400, '{}', {});
  assert.deepEqual(fs.readdirSync(dir), []);

  process.env.AGENT_DUMP_400_DIR = dir;
  const output = path.join(dir, 'provider-rejections');
  const authKey = 'unformatted-fake-auth-value';
  const fieldKey = 'arbitrary-fake-field-value';
  const body = { error: { message: `upstream says ${key} and ${authKey} but explains the error`,
    Authorization: { value: fieldKey }, nested: [{ token: fieldKey }, { key: fieldKey }],
    detail: 'Authorization: Basic short-fake-value' } };
  t.mock.method(globalThis, 'fetch', async () => Response.json(body, { status: 400 }));
  const port = { providers: [{ ...provider, extraHeaders: { 'x-api-key': authKey } }],
    order: () => [0], maxAttempts: 1, timeoutMs: 1000, log() {}, logUsage() {}, onExhausted(error) { throw error; } };
  await assert.rejects(callChatChain(messages, null, null, {}, port), /kind=request_rejected status=400/u);
  const first = fs.readdirSync(output);
  assert.equal(first.length, 1);
  const file = path.join(output, first[0]);
  assert.equal(fs.statSync(output).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const saved = fs.readFileSync(file, 'utf8');
  assert(!saved.includes('explains the error'));
  assert(!saved.includes(userText));
  for (const secret of [key, authKey, fieldKey, 'short-fake-value']) assert(!saved.includes(secret));
  assert.match(JSON.parse(saved).response.sha256, /^[a-f0-9]{64}$/);

  dumpRejectedRequest('oversize', 400, '{}', { message: 'a'.repeat(64 * 1024) });
  assert.deepEqual(fs.readdirSync(output), first);
  const expired = new Date(Date.now() - 25 * 60 * 60 * 1000);
  fs.utimesSync(file, expired, expired);
  for (let i = 0; i < 40; i++) dumpRejectedRequest('fixture', 401, '{"key":"field-value"}', {});
  const entries = fs.readdirSync(output);
  assert.equal(entries.length, 16);
  const records = entries.map(name => fs.readFileSync(path.join(output, name)));
  assert(records.every(record => record.length <= 64 * 1024 && !record.includes(userText)));
  assert(records.reduce((sum, record) => sum + record.length, 0) <= 1024 * 1024);
});

test('历史档案也仅保存拒绝请求的大小和摘要', async t => {
  const profile = installedDeployProfile();
  const original = profile.providerDiagnostics;
  const env = process.env.AGENT_DUMP_400_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-diagnostics-'));
  t.after(() => {
    profile.providerDiagnostics = original;
    if (env === undefined) delete process.env.AGENT_DUMP_400_DIR;
    else process.env.AGENT_DUMP_400_DIR = env;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  profile.providerDiagnostics = { rawErrors: true };
  process.env.AGENT_DUMP_400_DIR = dir;
  const response = { error: { message }, body: 'a'.repeat(3000) };
  let request;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    request = JSON.parse(options.body);
    return Response.json(response, { status: 403 });
  });
  const port = { providers: [provider], order: () => [0], maxAttempts: 1, timeoutMs: 1000,
    log() {}, logUsage() {}, onExhausted(error) { throw error; } };
  await assert.rejects(callChatChain(messages, null, null, {}, port), /kind=auth status=403/);
  const folder = path.join(dir, 'provider-rejections');
  const files = fs.readdirSync(folder);
  assert.equal(files.length, 1);
  const file = path.join(folder, files[0]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const saved = fs.readFileSync(file, 'utf8');
  assert(!saved.includes(userText) && !saved.includes(key));
  assert.equal(JSON.parse(saved).request.bytes, Buffer.byteLength(JSON.stringify(request)));
});

test('跨进程的配额暂停保留类别，异常与时间线不带正文', t => {
  const { serializeEngineError, deserializeEngineError } = require('../../../core/contracts/engine-error-contract.js');
  const { classifyDurableError } = require('../../../core/durable/durable-error-policy.js');
  const { recordTimeline } = require('../../../providers/routing/provider-usage-log.js');
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'timeline-'));
  t.after(() => tmp.remove());
  const file = path.join(tmp.path, 'timeline');
  const wire = serializeEngineError(providerResponseError({ station, status: 402, message }));
  const result = classifyDurableError(deserializeEngineError(wire));
  assert.equal(result.category, 'provider_quota');
  assert.equal(result.action, 'pause');
  const logs = [];
  recordTimeline({ notes: [{ text: userText }] }, 'failed', 402, {}, file, line => logs.push(line));
  const line = fs.readFileSync(file, 'utf8');
  assert.equal(JSON.parse(line).notes[0].textChars, userText.length);
  for (const marker of [key, userText]) assert(!JSON.stringify([logs, wire, line]).includes(marker));
});

test('本地固定诊断逐字保留，附加原文和未知模式不能随诊断传出', () => {
  const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
  for (const text of [
    '当前引擎不支持分车道切换', '当前引擎不支持切主回复后端', '当前引擎不支持换 agy 模型',
    '主模型不能为空', 'heartbeat_management_acl_rejected', 'cursor 必须是正整数',
    'contentSha256 不匹配', 'summaryHistoryCoverageSha256 不匹配',
    'experience_source_invalid', 'experience_drive_invalid', 'experience_text_invalid', 'experience_lists_invalid',
    'experience_delta_invalid', 'experience_thought_invalid', 'experience_invalid',
    'backendMode=agy 没有可写的历史', 'backendMode=acp-diagnostic 无法提供群聊 no-tools 硬隔离，已 fail-closed',
  ]) {
    assert.equal(diagnosticError(new Error(text)), text);
    assert.equal(diagnosticError(new Error(text + ' 合成正文')), '操作失败');
  }
  assert.equal(diagnosticError(new Error('backendMode=unknown 没有可写的历史')), '操作失败');
});
