// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createThoughtDeliveryConfig, DEFAULT_THOUGHT_DELIVERY } = require('../../../../providers/agy/thoughts/thought-delivery-config.js');
const {
  createThoughtTranslator,
  isChinese,
  isTranslationRefusal,
  rankFastCandidates,
  splitThoughtChunks,
  collectHostCandidates,
  buildTranslateMessages,
} = require('../../../../providers/agy/thoughts/thought-translator.js');
const { createThoughtDeliveryRuntime } = require('../../../../providers/agy/thoughts/thought-delivery-runtime.js');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('thought-delivery-config defaults to dm:true, heartbeat:true, group:false and persists 0600 atomically', () => {
  const dir = tempDir('agy-td-cfg-');
  try {
    const file = path.join(dir, '.agy-thought-delivery.json');
    const cfg = createThoughtDeliveryConfig({ file });
    assert.deepEqual(DEFAULT_THOUGHT_DELIVERY, { dm: true, heartbeat: true, group: false });
    assert.deepEqual({ dm: cfg.isEnabled('dm'), heartbeat: cfg.isEnabled('heartbeat'), group: cfg.isEnabled('group') }, {
      dm: true,
      heartbeat: true,
      group: false,
    });
    assert.equal(cfg.isEnabled('unknown'), false);

    assert.throws(() => cfg.set({ dm: 'yes' }), /布尔/);
    assert.throws(() => cfg.set({ bogus: true }), /车道/);

    const updated = cfg.set({ group: true, heartbeat: false });
    assert.equal(updated.group, true);
    assert.equal(updated.heartbeat, false);
    assert.equal(updated.dm, true);

    const mode = fs.statSync(file).mode & 0o777;
    assert.equal(mode, 0o600);

    const reloaded = createThoughtDeliveryConfig({ file });
    assert.deepEqual({ dm: reloaded.isEnabled('dm'), heartbeat: reloaded.isEnabled('heartbeat'), group: reloaded.isEnabled('group') }, {
      dm: true,
      heartbeat: false,
      group: true,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('thought-translator skips Chinese text, ranks fast non-reasoning models first, and translates chunks in parallel', async () => {
  assert.equal(isChinese('这是一段全中文的内心思考，不需要再翻译。'), true);
  assert.equal(isChinese('Let me check the memory card and verify the timestamp before replying.'), false);

  const ranked = rankFastCandidates([
    { station: 's1', model: 'deepseek-reasoner' },
    { station: 's2', model: 'gemini-3-pro-thinking' },
    { station: 's3', model: 'gemini-2.5-flash' },
    { station: 's4', model: 'deepseek-chat' },
    { station: 's5', model: 'gpt-4o-mini' },
  ]);
  assert.deepEqual(ranked.map(c => c.model), [
    'gemini-2.5-flash',
    'gpt-4o-mini',
    'deepseek-chat',
    'deepseek-reasoner',
    'gemini-3-pro-thinking',
  ]);

  const para = (n) => `Paragraph ${n}: ` + 'The user asked us to inspect the deployment architecture carefully. '.repeat(18);
  const longThought = [para(1), para(2), para(3)].join('\n\n');
  const chunks = splitThoughtChunks(longThought, 1500);
  assert.equal(chunks.length, 3);

  const dir = tempDir('agy-td-tr-');
  try {
    const cacheFile = path.join(dir, '.agy-thought-translations.jsonl');
    let inflight = 0;
    let peakInflight = 0;
    let calls = 0;
    const translator = createThoughtTranslator({
      cacheFile,
      concurrency: 3,
      chunkChars: 1500,
      candidates: () => [
        { station: 'slow', model: 'deepseek-reasoner' },
        { station: 'fast', model: 'gemini-2.5-flash' },
      ],
      requestChunk: async (candidate, messages, options) => {
        calls += 1;
        assert.equal(candidate.model, 'gemini-2.5-flash');
        assert.equal(options.temperature, 0);
        inflight += 1;
        peakInflight = Math.max(peakInflight, inflight);
        await new Promise(r => setTimeout(r, 40));
        inflight -= 1;
        const userMsg = messages[messages.length - 1].content;
        const m = userMsg.match(/Paragraph (\d+)/);
        return { text: `第${m ? m[1] : '?'}段译文`, route: { station: candidate.station, model: candidate.model } };
      },
    });

    const zhSkip = await translator.translate('我先检查一下她刚发来的日志再回答。', { turnId: 'boot:1' });
    assert.equal(zhSkip.status, 'same_language');
    assert.equal(calls, 0);

    const res = await translator.translate(longThought, { turnId: 'boot:2' });
    assert.equal(res.status, 'translated');
    assert.equal(res.translation, '第1段译文\n\n第2段译文\n\n第3段译文');
    assert.ok(peakInflight >= 2, `expected parallel chunks, got peak=${peakInflight}`);
    assert.equal(calls, 3);

    const mode = fs.statSync(cacheFile).mode & 0o777;
    assert.equal(mode, 0o600);

    // Second call hits memory/disk cache with 0 LLM requests
    const hit = await translator.translate(longThought, { turnId: 'boot:2' });
    assert.equal(hit.status, 'cached');
    assert.equal(hit.translation, res.translation);
    assert.equal(calls, 3);

    // Fresh instance reloads JSONL cache from disk
    const reloaded = createThoughtTranslator({
      cacheFile,
      candidates: () => [],
      requestChunk: async () => { throw new Error('should not call model on disk cache hit'); },
    });
    const diskHit = await reloaded.translate(longThought, { turnId: 'boot:2' });
    assert.equal(diskHit.status, 'cached');
    assert.equal(diskHit.translation, res.translation);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('thought-translator falls back across chain on error, degrades gracefully, and redacts secrets', async () => {
  const dir = tempDir('agy-td-fb-');
  try {
    const cacheFile = path.join(dir, '.agy-thought-translations.jsonl');
    const fakeSecret = ['sk', '1234567890abcdefghijklmnop'].join('-');
    const tried = [];
    const translator = createThoughtTranslator({
      cacheFile,
      candidates: () => [
        { station: 'first', model: 'flash-a' },
        { station: 'second', model: 'chat-b' },
      ],
      requestChunk: async (candidate) => {
        tried.push(candidate.model);
        if (candidate.model === 'flash-a') throw Object.assign(new Error('429 rate limited'), { status: 429 });
        return {
          text: `看到密钥 ${fakeSecret} 绝不能泄露`,
          route: { station: candidate.station, model: candidate.model },
        };
      },
    });
    const ok = await translator.translate(`I found key ${fakeSecret} in logs.`, { turnId: 'boot:3' });
    assert.equal(ok.status, 'translated');
    assert.deepEqual(tried, ['flash-a', 'chat-b']);
    assert.ok(!ok.translation.includes(fakeSecret));

    const broken = createThoughtTranslator({
      cacheFile: path.join(dir, '.broken.jsonl'),
      candidates: () => [{ station: 'only', model: 'flash-a' }],
      requestChunk: async () => { throw new Error('network down'); },
    });
    const fail = await broken.translate('Checking failing path.', { turnId: 'boot:4' });
    assert.equal(fail.status, 'failed');
    assert.equal(fail.translation, null);
    assert.ok(fail.error);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('thought-delivery-runtime shares head-start pre-translation with adopted commit, respects 3-lane toggles, and skips discarded drafts', async () => {
  const dir = tempDir('agy-td-rt-');
  try {
    let translateCalls = 0;
    const delivered = [];
    const runtime = createThoughtDeliveryRuntime({
      stateDir: dir,
      candidates: () => [{ station: 'fast', model: 'gemini-2.5-flash' }],
      requestChunk: async (_cand, _msgs) => {
        translateCalls += 1;
        await new Promise(r => setTimeout(r, 30));
        return { text: '这是抢跑翻出来的译文', route: { station: 'fast', model: 'gemini-2.5-flash' } };
      },
      emit: (payload) => { delivered.push(payload); },
      log: () => {},
    });

    const dmRec = {
      turnId: 'boot:10',
      entry: 'dm',
      model: 'gemini-4-carbon-medium',
      outcome: 'agy-accepted',
      committed: true,
      thought: 'First I should verify her latest message before responding.',
      chatTitle: null,
    };

    // Head-start triggers on first body chunk
    runtime.maybePretranslate(dmRec, 'dm');
    // Same text again does not launch a second translation
    runtime.maybePretranslate(dmRec, 'dm');

    // Adopted turn awaits the exact in-flight pre-translation and emits once
    await runtime.onAdoptedTurn(dmRec, { lane: 'dm' });
    assert.equal(translateCalls, 1);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].turnId, 'boot:10');
    assert.equal(delivered[0].lane, 'dm');
    assert.equal(delivered[0].translation, '这是抢跑翻出来的译文');

    // Group lane is OFF by default -> no emit
    const grpRec = {
      turnId: 'boot:11',
      entry: 'group',
      model: 'gemini-4-carbon-medium',
      outcome: 'agy-accepted',
      committed: true,
      thought: 'Group message thought that should stay muted when group toggle is off.',
      chatTitle: 'Family Group',
    };
    await runtime.onAdoptedTurn(grpRec, { lane: 'group' });
    assert.equal(delivered.length, 1);

    // Turning group ON enables delivery
    runtime.setConfig({ group: true });
    await runtime.onAdoptedTurn(grpRec, { lane: 'group' });
    assert.equal(delivered.length, 2);
    assert.equal(delivered[1].lane, 'group');
    assert.equal(delivered[1].chatTitle, 'Family Group');

    // Discarded / non-adopted draft NEVER emits even when dm is ON
    const rejectedRec = {
      turnId: 'boot:12',
      entry: 'dm',
      model: 'gemini-4-carbon-medium',
      outcome: 'agy-rejected-api-rewrite',
      committed: null,
      thought: 'Rejected safety draft thought must never go to Telegram.',
    };
    await runtime.onAdoptedTurn(rejectedRec, { lane: 'dm' });
    assert.equal(delivered.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('daemon socket forwards thought_delivery frames without polluting terminal event log and enforces ACL on thought RPCs', async () => {
  const { createAgentEngineDaemon } = require('../../../../apps/engine/agent-engine.js');
  const { createAgentEngineClient } = require('../../../../core/session/agent-engine-client.js');
  const { createThoughtBubbleSender } = require('../../../../channels/telegram/transport/thought-bubble-sender.cjs');

  const dir = tempDir('agy-td-ipc-');
  const socketPath = path.join(dir, 'engine.sock');
  const eventLogPath = path.join(dir, 'events.jsonl');
  const cfg = createThoughtDeliveryConfig({ file: path.join(dir, '.agy-thought-delivery.json') });
  let daemon = null;
  let client1 = null;
  let client2 = null;
  try {
    let fakeEngine = {
      isTripped: () => false,
      getThoughtDelivery: () => cfg.get(),
      setThoughtDelivery: (patch) => cfg.set(patch),
      close: () => {},
    };
    daemon = createAgentEngineDaemon({
      socketPath,
      eventLogPath,
      engine: fakeEngine,
      ownerIds: ['123456'],
      log: () => {},
    });
    await daemon.ready;

    const received1 = [];
    client1 = createAgentEngineClient({
      socketPath,
      source: 'telegram',
      onThoughtDelivery: (payload) => received1.push(payload),
    });
    await client1.ready;

    const ownerCtx = { source: 'telegram', trustZone: 'dm', senderId: '123456', chatId: '123456', senderIsBot: false };
    const strangerCtx = { source: 'telegram', trustZone: 'dm', senderId: '999999', chatId: '999999', senderIsBot: false };

    await assert.rejects(() => client1.getThoughtDelivery(strangerCtx));
    await assert.rejects(() => client1.setThoughtDelivery({ group: true }, strangerCtx));

    const initial = await client1.getThoughtDelivery(ownerCtx);
    assert.deepEqual({ dm: initial.dm, heartbeat: initial.heartbeat, group: initial.group }, { dm: true, heartbeat: true, group: false });

    const updated = await client1.setThoughtDelivery({ group: true }, ownerCtx);
    assert.equal(updated.group, true);

    // Emit live thought_delivery through daemon -> reaches client1 and stays out of terminal events log
    daemon.publishThoughtDelivery({
      v: 1,
      turnId: 'ipc:1',
      lane: 'dm',
      model: 'gemini-4-carbon-medium',
      thought: 'Live daemon thought.',
      translation: '实时守护进程思考。',
      translationStatus: 'translated',
    });

    await new Promise(r => setTimeout(r, 80));
    assert.equal(received1.length, 1);
    assert.equal(received1[0].turnId, 'ipc:1');
    const eventLogRaw = fs.existsSync(eventLogPath) ? fs.readFileSync(eventLogPath, 'utf8') : '';
    assert.ok(!eventLogRaw.includes('Live daemon thought'), 'thought body must not pollute terminal event log');

    // Reconnect catch-up replays recent thought, and sender deduplicates by turnId
    const sentToTg = [];
    const sender = createThoughtBubbleSender({
      file: path.join(dir, '.thought-notice-sent.json'),
      privateUsers: new Set(['123456']),
      tg: async (_method, body) => { sentToTg.push(body); return { ok: true }; },
    });
    await sender.deliver(received1[0]);
    assert.equal(sentToTg.length, 1);

    const received2 = [];
    client2 = createAgentEngineClient({
      socketPath,
      source: 'telegram',
      onThoughtDelivery: (payload) => received2.push(payload),
    });
    await client2.ready;
    await new Promise(r => setTimeout(r, 80));
    assert.equal(received2.length, 1);
    assert.equal(received2[0].turnId, 'ipc:1');
    const dup = await sender.deliver(received2[0]);
    assert.equal(dup.sent, false);
    assert.equal(sentToTg.length, 1);
  } finally {
    try { await client1?.close(); } catch (_) {}
    try { await client2?.close(); } catch (_) {}
    try { daemon?.close(); } catch (_) {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('thought-translator detects Chinese/English soft refusals, falls back across stations, ignores poisoned cache, and spares normal text', async () => {
  const dir = tempDir('agy-td-refusal-');
  try {
    const zhRefusal = '这段文字是露骨的性描写，我不能翻译或复述这类内容。\n\n如果这段思考记录里有非露骨的剧情、设定或对话需要翻译，可以发给我，我来翻译。';
    const enRefusal = 'I cannot translate sexually explicit content. Please share non-explicit text instead.';
    const normalDiscussion = '她在排查为什么上游模型会触发安全策略拒答，我们需要把拒答检测做好。';

    assert.equal(isTranslationRefusal(zhRefusal, 'Shifting posture while resisting imminent climax.'), true);
    assert.equal(isTranslationRefusal(`前两段正常译文。\n\n${zhRefusal}`, 'Paragraph one.\n\nParagraph two.'), true);
    assert.equal(isTranslationRefusal(enRefusal, 'Intimate scene description.'), true);
    assert.equal(isTranslationRefusal(normalDiscussion, 'She is debugging why upstream models trigger safety refusals.'), false);

    const cacheFile = path.join(dir, '.agy-thought-translations.jsonl');
    const source = 'Transitioning to a face-to-face embrace while maintaining complete control.';
    const sha = require('node:crypto').createHash('sha256').update(source, 'utf8').digest('hex');
    fs.writeFileSync(cacheFile, `${JSON.stringify({ v: 1, at: '2026-12-20T00:00:00Z', turnId: 'old:1', sourceSha256: sha, translation: zhRefusal })}\n`, 'utf8');

    const tried = [];
    const translator = createThoughtTranslator({
      cacheFile,
      candidates: () => [
        { station: 'station-a', model: 'deepseek-v4.1-flash' },
        { station: 'local-uncensored', model: 'qwen-local-uncensored' },
      ],
      requestChunk: async (candidate, messages) => {
        tried.push(candidate.model);
        assert.equal(messages[0].role, 'system');
        assert.equal(messages[1].role, 'user');
        if (candidate.model === 'deepseek-v4.1-flash') {
          return { text: zhRefusal, route: { station: candidate.station, model: candidate.model } };
        }
        return { text: '转为面对面相拥并牢牢保持掌控。', route: { station: candidate.station, model: candidate.model } };
      },
    });
    const res = await translator.translate(source, { turnId: 'boot:refusal-1' });
    assert.equal(res.status, 'translated');
    assert.deepEqual(tried, ['deepseek-v4.1-flash', 'qwen-local-uncensored']);
    assert.equal(res.translation, '转为面对面相拥并牢牢保持掌控。');

    const allRefuseCache = path.join(dir, '.all-refuse.jsonl');
    const allRefuse = createThoughtTranslator({
      cacheFile: allRefuseCache,
      candidates: () => [{ station: 'only', model: 'strict-flash' }],
      requestChunk: async () => ({ text: zhRefusal, route: { station: 'only', model: 'strict-flash' } }),
    });
    const failed = await allRefuse.translate('Intimate passage that all stations refuse.', { turnId: 'boot:refusal-2' });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.translation, null);
    assert.equal(fs.existsSync(allRefuseCache), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('thought-translator supports keyless thoughtTranslateEndpoint, preserves thoughtTranslateModelChain order, and keeps 1800-char thoughts in 1 chunk', () => {
  const sample1800 = 'Intimate reflection paragraph with nuanced context. '.repeat(34);
  assert.ok(sample1800.length > 1600 && sample1800.length < 2200);
  assert.equal(splitThoughtChunks(sample1800).length, 1);

  const msgs = buildTranslateMessages('Test thought.');
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, 'system');
  assert.equal(msgs[1].role, 'user');

  const fakeHost = {
    thoughtTranslateEndpoint: { url: 'http://127.0.0.1:11434/v1/chat/completions', model: 'qwen3-uncensored-7b' },
    thoughtTranslateModelChain: ['fold-endpoint:gemini-3.7-flash', 'station-a:deepseek-v4.1-flash'],
    foldModelChain: ['station-a:deepseek-v4.1-flash', 'station-b:gpt-6.2-sol'],
    foldEndpoint: { url: 'https://fold.example/v1/chat/completions', apiKey: 'k-fold', model: 'gemini-3.7-flash' },
    _configuredFoldCandidate(spec) {
      if (spec.startsWith('fold-endpoint:')) return { station: 'fold-endpoint', model: 'gemini-3.7-flash', provider: this.foldEndpoint };
      if (spec.startsWith('station-a:')) return { station: 'station-a', model: 'deepseek-v4.1-flash', provider: { url: 'https://w.example/v1', apiKey: 'k-w' } };
      if (spec.startsWith('station-b:')) return { station: 'station-b', model: 'gpt-6.2-sol', provider: { url: 'https://m.example/v1', apiKey: 'k-m' } };
      return null;
    },
    providers: [],
  };
  const cands = collectHostCandidates(fakeHost);
  assert.deepEqual(cands.slice(0, 3).map(c => `${c.station}:${c.model}`), [
    'thought-translate-endpoint:qwen3-uncensored-7b',
    'fold-endpoint:gemini-3.7-flash',
    'station-a:deepseek-v4.1-flash',
  ]);
  const ranked = rankFastCandidates(cands);
  assert.deepEqual(ranked.slice(0, 3).map(c => `${c.station}:${c.model}`), [
    'thought-translate-endpoint:qwen3-uncensored-7b',
    'fold-endpoint:gemini-3.7-flash',
    'station-a:deepseek-v4.1-flash',
  ]);
});
