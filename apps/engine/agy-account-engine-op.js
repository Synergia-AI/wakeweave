// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * agy-account-engine-op.js —— 引擎的 set_agy_account 操作：面板「号」那一行手动换号（多号自动换号）；
 * refresh_agy_usage 操作：面板「刷新额度」
 *
 * 照引擎入口里 handleSetAgyModel 那一类的写法：过管理门（只认用户的 DM 或可信终端）、检查引擎支不支持、
 * 校验参数、调引擎、把结果回给发起的客户端。放在单独的文件里，是为了不往已经超限的引擎入口里加逻辑。
 * 依赖（调用方传进来）：realEngine、authorizeManagement(msg)、respond(socket, requestId, ok, extra)。
 */

const { ACCOUNT_ID_RE } = require('../../providers/agy/accounts/agy-account-client.js');

function handleSetAgyAccount({ realEngine, authorizeManagement, respond }, socket, msg) {
  try { authorizeManagement(msg); } catch (error) {
    respond(socket, msg.requestId, false, { error: error.message });
    return undefined;
  }
  if (typeof realEngine.setAgyAccount !== 'function') { respond(socket, msg.requestId, false, { error: '当前 engine 不支持换号' }); return undefined; }
  const accountId = msg.payload?.accountId;
  if (typeof accountId !== 'string' || !ACCOUNT_ID_RE.test(accountId)) { respond(socket, msg.requestId, false, { error: 'accountId 不合格' }); return undefined; }
  return Promise.resolve(realEngine.setAgyAccount(accountId, msg.context || msg))
    .then((result) => respond(socket, msg.requestId, true, result))
    .catch((error) => respond(socket, msg.requestId, false, { error: error.message }));
}

/** refresh_agy_usage：同一道管理门；结果 { ok, error? } 原样回给客户端（查询失败不算操作失败，面板要如实写原因）。 */
function handleRefreshAgyUsage({ realEngine, authorizeManagement, respond }, socket, msg) {
  try { authorizeManagement(msg); } catch (error) {
    respond(socket, msg.requestId, false, { error: error.message });
    return undefined;
  }
  if (typeof realEngine.refreshAgyUsage !== 'function') { respond(socket, msg.requestId, false, { error: '当前 engine 不支持查额度' }); return undefined; }
  return Promise.resolve(realEngine.refreshAgyUsage(msg.context || msg))
    .then((result) => respond(socket, msg.requestId, true, { usageOk: Boolean(result && result.ok), usageError: result && result.error ? String(result.error) : null }))
    .catch((error) => respond(socket, msg.requestId, false, { error: error.message }));
}

module.exports = { handleSetAgyAccount, handleRefreshAgyUsage };
