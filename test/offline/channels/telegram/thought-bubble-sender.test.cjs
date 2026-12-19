// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  formatThoughtMessages,
  createThoughtBubbleSender,
  MAX_TELEGRAM_HTML_UNITS,
} = require('../../../../channels/telegram/transport/thought-bubble-sender.cjs');
const { createThoughtCommand } = require('../../../../channels/telegram/commands/bridge-thought-command.cjs');
const { readTelegramMessageEnvelope } = require('../../../../channels/telegram/transport/private-message-admission.cjs');
const { agentCommand } = require('../../../../core/contracts/runtime-identity.cjs');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('formatThoughtMessages builds single expandable bubble for bilingual, same_language, and fallback payloads', () => {
  const bilingual = formatThoughtMessages({
    turnId: 'boot:1',
    lane: 'dm',
    model: 'gemini-4-carbon-medium',
    thought: 'Check <tag> & verify logs.',
    translation: '先检查 <tag> 并核对日志。',
    translationStatus: 'translated',
  });
  assert.equal(bilingual.length, 1);
  assert.match(bilingual[0], /^💭 思考 · 私聊/);
  assert.match(bilingual[0], /<blockquote expandable>[\s\S]*先检查 &lt;tag&gt; 并核对日志。[\s\S]*Check &lt;tag&gt; &amp; verify logs\.[\s\S]*<\/blockquote>$/);

  const zhOnly = formatThoughtMessages({
    turnId: 'boot:2',
    lane: 'heartbeat',
    thought: '先安静地看一眼她今天的状态。',
    translation: null,
    translationStatus: 'same_language',
  });
  assert.equal(zhOnly.length, 1);
  assert.match(zhOnly[0], /^💭 思考 · 心跳/);
  assert.equal((zhOnly[0].match(/先安静地看一眼她今天的状态。/g) || []).length, 1);

  const fallback = formatThoughtMessages({
    turnId: 'boot:3',
    lane: 'group',
    chatTitle: 'Family Group',
    thought: 'Fallback English thought.',
    translation: null,
    translationStatus: 'failed',
    translationError: 'timeout',
  });
  assert.equal(fallback.length, 1);
  assert.match(fallback[0], /^💭 思考 · 群·Family Group/);
  assert.match(fallback[0], /译文暂未生成/);
  assert.match(fallback[0], /Fallback English thought\./);
});

test('formatThoughtMessages splits long thoughts with ALL translation parts BEFORE original parts and preserves UTF-16 surrogate pairs', () => {
  const emojiPara = '🐍❤️💭 '.repeat(400);
  const zhLong = `译文第一段：\n${emojiPara}\n\n译文第二段：\n${'这是中文译文内容。'.repeat(280)}`;
  const enLong = `Original part 1:\n${'Checking memory & verifying context carefully <x>. '.repeat(85)}\n\nOriginal part 2:\n${emojiPara}`;
  const messages = formatThoughtMessages({
    turnId: 'boot:9',
    lane: 'dm',
    model: 'gemini-4-carbon-medium',
    thought: enLong,
    translation: zhLong,
    translationStatus: 'translated',
  });
  assert.ok(messages.length >= 3, `expected >= 3 split bubbles, got ${messages.length}`);
  const firstOriginalIdx = messages.findIndex(m => m.includes('· 原文 ('));
  const lastTranslationIdx = messages.map((m, i) => (m.includes('· 译文 (') ? i : -1)).filter(i => i >= 0).pop();
  assert.ok(lastTranslationIdx >= 0 && firstOriginalIdx > lastTranslationIdx, 'all translation parts must precede all original parts');

  for (const [idx, msg] of messages.entries()) {
    assert.ok(msg.length <= 4096, `part ${idx + 1} exceeded TG 4096 UTF-16 limit: ${msg.length}`);
    assert.ok(msg.length <= MAX_TELEGRAM_HTML_UNITS + 200);
    assert.equal(msg.isWellFormed(), true, `part ${idx + 1} broke UTF-16 surrogate pair`);
    assert.match(msg, new RegExp(`\\(${idx + 1}/${messages.length}\\)`));
    assert.match(msg, /<blockquote expandable>[\s\S]+<\/blockquote>$/);
  }
});

test('thought-bubble-sender enforces private-owner-only delivery, disable_notification, and persistent turnId dedup', async () => {
  const dir = tempDir('tg-thought-send-');
  try {
    const sentCalls = [];
    const ledgerFile = path.join(dir, '.thought-notice-sent.json');
    const privateUsers = new Set(['123456']);
    const sender = createThoughtBubbleSender({
      file: ledgerFile,
      privateUsers,
      tg: async (method, body) => {
        sentCalls.push({ method, body });
        return { ok: true, result: { message_id: sentCalls.length } };
      },
      log: () => {},
    });

    // Even when lane === 'group', target MUST be owner DM (123456), never a group ID
    const r1 = await sender.deliver({
      turnId: 'boot:20',
      lane: 'group',
      chatTitle: 'Family Group',
      thought: 'Thought from group turn.',
      translation: '群聊这一轮的思考。',
      translationStatus: 'translated',
    });
    assert.equal(r1.sent, true);
    assert.equal(sentCalls.length, 1);
    assert.equal(sentCalls[0].method, 'sendMessage');
    assert.equal(sentCalls[0].body.chat_id, '123456');
    assert.equal(sentCalls[0].body.parse_mode, 'HTML');
    assert.equal(sentCalls[0].body.disable_notification, true);

    const mode = fs.statSync(ledgerFile).mode & 0o777;
    assert.equal(mode, 0o600);

    // Duplicate turnId is suppressed
    const r2 = await sender.deliver({
      turnId: 'boot:20',
      lane: 'group',
      thought: 'Thought from group turn.',
      translation: '群聊这一轮的思考。',
      translationStatus: 'translated',
    });
    assert.equal(r2.sent, false);
    assert.equal(r2.reason, 'duplicate');
    assert.equal(sentCalls.length, 1);

    // Reloaded sender remembers sent turnIds across bridge restarts
    const reloaded = createThoughtBubbleSender({
      file: ledgerFile,
      privateUsers,
      tg: async () => { throw new Error('must not resend after restart'); },
      log: () => {},
    });
    const r3 = await reloaded.deliver({ turnId: 'boot:20', lane: 'dm', thought: 'dup', translationStatus: 'same_language' });
    assert.equal(r3.sent, false);

    // Hard security guard refuses group-like / negative chat IDs even if misconfigured
    const badSender = createThoughtBubbleSender({
      file: path.join(dir, '.bad.json'),
      privateUsers: new Set(['-100999888']),
      tg: async () => { throw new Error('must never call tg for negative group chat id'); },
      log: () => {},
    });
    const blocked = await badSender.deliver({ turnId: 'boot:21', lane: 'dm', thought: 'secret', translationStatus: 'same_language' });
    assert.equal(blocked.sent, false);
    assert.equal(blocked.reason, 'non-owner-target');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('manual DM reply to a thought bubble naturally carries quoted thought into user turn context', () => {
  const envelope = readTelegramMessageEnvelope({
    message_id: 901,
    from: { id: 123456, is_bot: false, first_name: 'Owner' },
    chat: { id: 123456, type: 'private' },
    reply_to_message: {
      message_id: 900,
      from: { id: 777777, is_bot: true, first_name: 'Bot' },
      text: '💭 思考 · 私聊\n【译文】\n刚才我其实有点紧张。',
    },
    text: '你刚才为什么紧张呀？',
  }, '你刚才为什么紧张呀？');
  assert.equal(envelope.isPrivate, true);
  assert.match(envelope.rawText, /刚才我其实有点紧张/);
  assert.match(envelope.rawText, /你刚才为什么紧张呀/);
});

test('bridge-thought-command handles status, per-lane toggles, all-lane toggles, and blocks non-owner/group', async () => {
  let state = { dm: true, heartbeat: true, group: false };
  const replies = [];
  const cmd = createThoughtCommand({
    privateUsers: new Set(['123456']),
    getEngine: () => ({
      getThoughtDelivery: async () => ({ ...state }),
      setThoughtDelivery: async (patch) => {
        state = { ...state, ...patch };
        return { ...state };
      },
    }),
    buildEngineRequestContext: ({ chatId, senderId }) => ({ source: 'telegram', trustZone: 'dm', chatId, senderId, senderIsBot: false }),
    sendMessage: async (chatId, text) => { replies.push({ chatId, text }); },
  });

  const prefix = `/${agentCommand('thought')}`;
  // Non-owner or group rejected silently (returns false)
  assert.equal(await cmd(`${prefix} status`, '123456', '999999', true), false);
  assert.equal(await cmd(`${prefix} status`, '-100123', '123456', false), false);

  assert.equal(await cmd(prefix, '123456', '123456', true), true);
  assert.match(replies.at(-1).text, /私聊：开/);
  assert.match(replies.at(-1).text, /心跳：开/);
  assert.match(replies.at(-1).text, /群聊：关/);

  assert.equal(await cmd(`${prefix} group on`, '123456', '123456', true), true);
  assert.equal(state.group, true);

  assert.equal(await cmd(`${prefix} 心跳 关`, '123456', '123456', true), true);
  assert.equal(state.heartbeat, false);

  assert.equal(await cmd(`${prefix} off`, '123456', '123456', true), true);
  assert.deepEqual(state, { dm: false, heartbeat: false, group: false });

  assert.equal(await cmd(`${prefix} on`, '123456', '123456', true), true);
  assert.deepEqual(state, { dm: true, heartbeat: true, group: true });
});
