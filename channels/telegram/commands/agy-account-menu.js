// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
/* /model 的账号行每个账号一个按钮，支持手动切换。
 * 渲染与解析为纯函数，处理器的菜单渲染由调用方注入，避免与模型菜单循环依赖。
 * 引擎 describeModels().agyMain.accounts 缺失时不绘制账号行。
 * 按钮分别标记当前账号、模型组冷却、需要重新登录和缺少当前模型。冷却时间使用东八区。
 * 用账号 id 显示，防止配置标签里的邮箱暴露。冷却或缺模型的账号仍允许用户手动选择。
 * 账号回调为 ac|<id>，字符范围限制为小写字母、数字、下划线和连字符，最多 32 个字符。
 * 额度读数开启时另加刷新按钮。回调 ac|!usage 包含账号 id 不接受的字符，避免冲突。
 */

const { formatShanghaiClock } = require('../../../core/time/shanghai-clock-format.js');
const { formatAccountUsageLines, usageErrorText } = require('./agy-account-usage-text.js');

const ACCOUNT_PREFIX = 'ac|';
const REFRESH_USAGE_DATA = `${ACCOUNT_PREFIX}!usage`;
const ACCOUNT_ID_RE = /^[a-z0-9_-]{1,32}$/;

function parseAccountCallback(data) {
  const text = String(data ?? '');
  if (!text.startsWith(ACCOUNT_PREFIX)) return null;
  const id = text.slice(ACCOUNT_PREFIX.length);
  return ACCOUNT_ID_RE.test(id) ? id : null;
}

function isRefreshUsageCallback(data) {
  return String(data ?? '') === REFRESH_USAGE_DATA;
}

function accountsOf(agy) {
  const block = agy && agy.accounts;
  return block && Array.isArray(block.accounts) && block.accounts.length ? block : null;
}

function accountButtonText(account) {
  const marks = [];
  if (account.needsLogin) marks.push('需重新登录');
  else if (account.cooldownUntil) marks.push(`冷却到 ${formatShanghaiClock(Date.parse(account.cooldownUntil))}`);
  if (account.modelFit === false) marks.push('无此模型');
  const base = `${account.label || account.id}${marks.length ? ` · ${marks.join(' · ')}` : ''}`;
  return account.active ? `✓ ${base}` : base;
}

/** 面板上「号」那几行（一个号一行）；读数开着时再加一行「刷新额度」；没开号池返回空数组。 */
function accountRows(agy) {
  const block = accountsOf(agy);
  if (!block) return [];
  const rows = block.accounts.map((a) => [{ text: accountButtonText(a), callback_data: `${ACCOUNT_PREFIX}${a.id}` }]);
  if (block.usage && block.usage.enabled) rows.push([{ text: '刷新额度', callback_data: REFRESH_USAGE_DATA }]);
  return rows;
}

/** 面板正文里关于号和额度的几行（见 agy-account-usage-text.js）；没开号池返回空数组。 */
function formatAccountLines(agy, now = Date.now()) {
  if (!accountsOf(agy)) return [];
  return formatAccountUsageLines(agy, now);
}

/**
 * 点了「号」那一行的按钮。引擎会等回合和换窗结束再换（最久两分钟），先答一声免得按钮一直转圈；
 * 结果（成功或失败的原因）都写在原地重画的面板状态行里。
 */
function createAccountCallbackHandler({ engine, tg, buildEngineRequestContext, render }) {
  return async function handleAccountCallback(cbq) {
    const chatId = cbq?.message?.chat?.id;
    const messageId = cbq?.message?.message_id;
    const answer = (text, alert = false) => tg('answerCallbackQuery', {
      callback_query_id: cbq.id, text: text || undefined, show_alert: alert,
    }).catch(() => {});
    const requestContext = buildEngineRequestContext({ isGroup: false, chatId, senderId: String(cbq?.from?.id || '') });
    const paint = (agy, status) => tg('editMessageText', { chat_id: chatId, message_id: messageId, ...render(agy, status) }).catch(() => {});
    if (isRefreshUsageCallback(cbq?.data)) return refreshUsage({ engine, requestContext, answer, paint });
    const id = parseAccountCallback(cbq?.data);
    if (!id) { await answer('这个选项不认识，请重新发 /model。', true); return true; }
    await answer('正在换号…');
    try {
      if (typeof engine.setAgyAccount !== 'function') throw new Error('当前引擎不支持换号');
      const result = await engine.setAgyAccount(id, requestContext);
      const agy = (await engine.describeModels(requestContext))?.agyMain;
      const label = (accountsOf(agy)?.accounts.find((a) => a.id === id) || {}).label || id;
      if (agy) await paint(agy, result && result.unchanged ? `本来就是 ${label}。` : `已换到 ${label}。下一句起用它（新号缓存是冷的，第一句会慢一点）。`);
    } catch (error) {
      try {
        const agy = (await engine.describeModels(requestContext))?.agyMain;
        if (agy) await paint(agy, diagnosticError(error));
      } catch (_) { /* 面板保持原样 */ }
    }
    return true;
  };
}

/**
 * 点了「刷新额度」：查一次现役号（小帮手跑 agy /usage，几秒到四十秒），先答一声；查完原地重画面板，
 * 状态行如实写结果：成功写「额度已刷新」，失败写失败原因的短中文（不假装成功）。
 */
async function refreshUsage({ engine, requestContext, answer, paint }) {
  await answer('正在查额度…');
  let status;
  try {
    if (typeof engine.refreshAgyUsage !== 'function') throw new Error('当前引擎不支持查额度');
    const out = await engine.refreshAgyUsage(requestContext);
    status = out && out.ok ? '额度已刷新。' : `额度没刷新成：${usageErrorText(out && out.error)}。`;
  } catch (error) {
    status = `额度没刷新成：${diagnosticError(error)}`;
  }
  try {
    const agy = (await engine.describeModels(requestContext))?.agyMain;
    if (agy) await paint(agy, status);
  } catch (_) { /* 面板保持原样 */ }
  return true;
}

module.exports = {
  ACCOUNT_PREFIX, REFRESH_USAGE_DATA, parseAccountCallback, isRefreshUsageCallback, accountRows, formatAccountLines, accountButtonText,
  createAccountCallbackHandler,
};
