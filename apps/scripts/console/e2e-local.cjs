// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { checkedPath, verifyPublicLock } = require('../export/agent-public-lock.cjs');
const { codeRoot } = require('../../../core/config/deploy-root.js');
const { modelPeer, telegramPeer, listenPeer } = require('../fixtures/console-e2e-peers.cjs');
const { fixtureCredential } = require('../fixtures/openai-model-api.cjs');

const botToken = ['9001', 'offline-bot-fixture'].join(':');
const password = 'offline-wizard-password';
const owner = 321789;
const reply = '装机链路已打通。';
const message = '请确认你收到这条合成消息。';

const freshMessage = '请核对收信就绪后的第二条合成消息。';
const freshReply = '第二条合成消息已收到。';

function turnReply(request) {
  const last = request.messages.findLast(item => item.role === 'user');
  return JSON.stringify(last?.content ?? '').includes(freshMessage) ? freshReply : reply;
}

async function verifyPrivateTurns({ model, telegram, tier, step, waitFor, startBridge }) {
  async function verify(input, expected, firstRequest) {
    await waitFor(() => telegram.messages.some(item => item.chat_id == owner && item.text === expected), 45_000);
    const request = model.requests.slice(firstRequest).find(item => JSON.stringify(item.messages).includes(input));
    assert.equal(request?.model, tier.model);
    assert(JSON.stringify(request.messages).includes('测试主人'), '引擎未读到向导激活的人格');
  }
  telegram.deliver(owner, message);
  await startBridge();
  await step('首启积压消息收到模型回复', () => verify(message, reply, 0));
  await step('主人发消息并收到模型回复', async () => {
    const firstRequest = model.requests.length;
    telegram.deliver(owner, freshMessage);
    await verify(freshMessage, freshReply, firstRequest);
  });
}

function consoleClient(base, secrets) {
  let cookie;
  let csrf;
  return async (method, route, body) => {
    const response = await fetch(base + '/api/v1' + route, {
      method, signal: AbortSignal.timeout(15_000), body: body === undefined ? undefined : JSON.stringify(body),
      headers: { ...(cookie && { cookie }), ...(csrf && { 'X-Console-CSRF': csrf }),
        'Content-Type': 'application/json' },
    });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0];
    const text = await response.text();
    for (const secret of secrets) assert(!text.includes(secret), 'HTTP 响应回显了凭据');
    const data = JSON.parse(text);
    assert.equal(response.status, 200, `${method} ${route} ${data.error?.code || ''}`);
    if (route === '/session') csrf = data.csrfToken;
    return data;
  };
}

function startProcess(name, entry, project, root, env, secrets) {
  const child = spawn(process.execPath, ['--require',
    path.join(project, 'apps/scripts/fixtures/loopback-only.cjs'), path.join(project, entry)],
  { env, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  let failure;
  let credentialLeak = false;
  let closed = false;
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on('line', line => {
      for (const secret of secrets) {
        if (!line.includes(secret)) continue;
        credentialLeak = true;
        line = line.replaceAll(secret, '[redacted]');
      }
      const oldCodeLog = /Console setup code: [a-f0-9]{48}/u;
      if (oldCodeLog.test(line)) credentialLeak = true;
      lines.push(line.replace(oldCodeLog, 'Console setup code: [redacted]'));
      if (lines.length > 60) lines.shift();
    });
  }
  child.on('error', error => { failure = error.code || error.message; });
  const done = new Promise(resolve => child.once('close', (code, signal) => {
    closed = true;
    failure ??= signal || String(code);
    resolve();
  }));
  return {
    name, lines,
    get credentialLeak() { return credentialLeak; },
    check() { if (failure) throw Error(`${name} 已退出（${failure}）`); },
    async stop() {
      if (closed) return;
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 12_000);
      try { await done; } finally { clearTimeout(timer); }
    },
  };
}

function envFor(root, base, modelUrl) {
  return {
    PATH: process.env.PATH,
    HOME: root,
    ...(process.env.OPENSSL_CONF && { OPENSSL_CONF: process.env.OPENSSL_CONF }),
    AGENT_DEPLOY_ROOT: root,
    AGENT_DEPLOY_PROFILE: path.join(root, 'profile.cjs'),
    AGENT_DEPLOY_SELECTION_FILE: path.join(root, 'selection.json'),
    CONSOLE_TELEGRAM_API_BASE: base,
    ...(base && modelUrl && {
      FIXTURE_LOOPBACK_PORTS: [base, modelUrl].map(value => new URL(value).port).join(','),
    }),
  };
}

function prepare(root, project, telegram) {
  const profile = path.join(project, 'deploy/profiles/example/index.cjs');
  fs.writeFileSync(path.join(root, 'profile.cjs'), `
const { deployProfile } = require(${JSON.stringify(profile)});
module.exports = { deployProfile: { ...deployProfile,
  endpoints: { ...deployProfile.endpoints, telegramApi: process.env.CONSOLE_TELEGRAM_API_BASE },
  modelOutbound: { allowHosts: ['127.0.0.1'] },
  console: { port: 0, telegramApiBase: process.env.CONSOLE_TELEGRAM_API_BASE },
} };
`, { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'selection.json'), '{"personaPack":"example"}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(root, '.env'), `WORKDIR=${root}\nTELEGRAM_API_BASE=${telegram}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    engineMode: 'daemon', backendMode: 'openrouter', privateStreaming: false, memoryHub: false,
    heartbeatEnabled: false, privateUserIds: [], allowedGroups: {},
  }), { mode: 0o600 });
}

function stagePublicTree(project) {
  const source = codeRoot();
  const lock = path.join(source, 'public-export.lock.json');
  if (fs.existsSync(lock)) {
    verifyPublicLock(source);
    const { files } = JSON.parse(fs.readFileSync(lock, 'utf8'));
    for (const { path: relative, mode } of files) {
      const output = checkedPath(project, relative);
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.copyFileSync(checkedPath(source, relative), output);
      fs.chmodSync(output, Number.parseInt(mode, 8));
    }
    fs.copyFileSync(lock, path.join(project, path.basename(lock)));
    verifyPublicLock(project);
  } else {
    throw new Error('缺少 public-export.lock.json，请获取完整的公开源码包。');
  }
  execFileSync(process.execPath, [path.join(project, 'deploy/install-profile')], {
    env: { ...envFor(path.dirname(project)), AGENT_DEPLOY_PROFILE: 'example' }, cwd: project, timeout: 30_000,
  });
}

async function runWizard({ api, step, root, modelUrl, secretValues }) {
  await step('领取并设口令', async () => {
    assert.equal((await api('GET', '/session')).sessionType, 'guest');
    const code = fs.readFileSync(path.join(root, 'console/setup-code'), 'utf8').trim();
    secretValues.push(code);
    await api('POST', '/setup/claim', { code });
    assert.equal((await api('GET', '/session')).sessionType, 'claim');
    await api('POST', '/auth/password', { password });
    assert.equal((await api('GET', '/session')).sessionType, 'admin');
  });
  await step('验证 Telegram', async () => {
    assert.equal((await api('PUT', '/setup/telegram', { botToken, ownerId: String(owner) })).bot.username, 'sample_bot');
  });
  const tier = await step('添加并验证模型站', async () => {
    const { station, verification } = await api('POST', '/stations', {
      label: 'Offline Demo', baseUrl: modelUrl + '/models/v1', apiKey: fixtureCredential,
    });
    assert.equal(verification.method, 'models');
    return { station: station.id, model: 'model-one' };
  });
  await step('保存三条链', async () => {
    const { revision } = await api('GET', '/chains');
    await api('PUT', '/chains', { expectedRevision: revision, main: [tier], background: [tier],
      group: { primary: tier, fallback: [], slowTimeoutMs: 5000 } });
    const saved = await api('GET', '/chains');
    assert.deepEqual([saved.main[0], saved.group.primary, saved.background[0]], [tier, tier, tier]);
  });
  await step('复制人格并完成向导', async () => {
    await api('POST', '/persona', { id: 'offline-demo', fromPack: 'example', names: { owner: '测试主人' } });
    await api('PUT', '/persona/active', { id: 'offline-demo' });
    assert.equal((await api('GET', '/persona')).active, 'offline-demo');
    // AGY 是可选步，必须明确跳过或加号后才能完成。
    await api('POST', '/setup/agy', { skip: true });
    await api('POST', '/setup/finish');
    assert.equal((await api('GET', '/session')).setupComplete, true);
  });
  return tier;
}

async function main() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-e2e-'));
  const root = path.join(scratch, 'data');
  const project = path.join(scratch, 'checkout');
  const children = [];
  const peers = [];
  const secretValues = [botToken, fixtureCredential, password];
  const abort = new AbortController();
  const stop = () => abort.abort(Error('收到停止信号'));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);
  let current;
  let started;
  async function step(name, operation) {
    current = name;
    started = performance.now();
    const result = await operation();
    console.log(`✔ ${name}（${Math.round(performance.now() - started)} 毫秒）`);
    return result;
  }
  async function waitFor(check, timeout = 30_000) {
    const start = performance.now();
    while (performance.now() - start < timeout) {
      for (const child of children) child.check();
      const result = check();
      if (result) return result;
      await delay(100, undefined, { signal: abort.signal });
    }
    throw Error('等待超时');
  }
  function child(name, entry, env) {
    const process = startProcess(name, entry, project, root, env, secretValues);
    children.push(process);
    return process;
  }
  try {
    await step('准备公开快照和示例档案', async () => {
      fs.mkdirSync(root, { mode: 0o700 });
      stagePublicTree(project);
    });
    const model = modelPeer(turnReply);
    const telegram = telegramPeer(botToken);
    const [modelUrl, telegramUrl] = await step('启动两个回环夹具', async () => {
      peers.push(await listenPeer(model));
      peers.push(await listenPeer(telegram));
      prepare(root, project, peers[1].base);
      return peers.map(peer => peer.base);
    });
    const env = envFor(root, telegramUrl, modelUrl);
    const api = await step('启动真实控制台', async () => {
      const consoleProcess = child('console', 'apps/console/index.cjs', env);
      const port = await waitFor(() => consoleProcess.lines.join('\n').match(/控制台监听 HTTP 127\.0\.0\.1 端口 (\d+)/u)?.[1]);
      return consoleClient(`http://127.0.0.1:${port}`, secretValues);
    });
    const tier = await runWizard({ api, step, root, modelUrl, secretValues });
    await step('启动真实引擎', async () => {
      const engine = child('engine', 'agent-engine.js', env);
      await waitFor(() => engine.lines.some(line => line.includes('engine daemon 已启动')));
    });
    await verifyPrivateTurns({ model, telegram, tier, step, waitFor,
      startBridge: () => step('启动真实桥并确认收信', async () => {
        const bridge = child('bridge', 'bridge.js', env);
        await waitFor(() => bridge.lines.some(line => line.includes('[telegram] 已开始收信')), 45_000);
      }) });
    assert(children.every(child => !child.credentialLeak), '子进程日志回显了凭据');
  } catch (error) {
    console.error(`✘ ${current}（${Math.round(performance.now() - started)} 毫秒）：${error.message}`);
    for (const child of children) {
      let log = child.lines.slice(-12).join('\n');
      for (const secret of secretValues) log = log.replaceAll(secret, '[redacted]');
      if (log) console.error(`[${child.name}]\n${log}`);
    }
    process.exitCode = 1;
  } finally {
    await step('退出子进程并清理临时目录', async () => {
      for (const child of children.reverse()) await child.stop();
      await Promise.all(peers.map(peer => peer.close()));
      fs.rmSync(scratch, { recursive: true, force: true });
    });
    for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, stop);
  }
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { consoleClient, stagePublicTree, runWizard, botToken, verifyPrivateTurns, turnReply };
