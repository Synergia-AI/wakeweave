// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');

const { normalizeRequestContext } = require('../../core/turn/request-context.js');

const laneSwitchReason = (context) => context.trustZone === 'terminal' ? 'manual-command' : 'manual-panel';

function createManagementAuthorization(ownerIds) {
  function authorizeManagement(requestContext) {
    const context = normalizeRequestContext(requestContext || {}, { allowLegacy: false });
    if (context.trustZone === 'terminal') return context;
    if (context.trustZone === 'dm' && context.senderId && ownerIds.has(context.senderId)) return context;
    throw new Error(requirePersonaSection('ui').MANAGEMENT_OWNER_ONLY);
  }
  return authorizeManagement;
}

function createManagement({ capabilities, mode, authorizeManagement, run, log }) {
  return {
    // reset 本身是纯磁盘归档（agy 同步返回旧会话 ID、openrouter 异步写盘，统一 await）
    resetConversation: (requestContext) => run(() => {
      const context = authorizeManagement(requestContext);
      if (!capabilities.resetConversation) throw new TypeError('backend.resetConversation is not a function');
      return capabilities.resetConversation(context);
    }, 100),
    // init 要调模型注入交接摘要，走队列且用最高优先级（跟旧 bridge.js 行为一致）
    initConversation: (summary, requestContext) => run(() => {
      const context = authorizeManagement(requestContext);
      if (!capabilities.initConversation) throw new TypeError('backend.initConversation is not a function');
      return capabilities.initConversation(summary, context);
    }, 100),
    // rewind：跟 reset/init 走同一条 authorizeManagement 门（只认
    // 用户的 DM 或可信 terminal）——自然把这功能锁在私聊范围内，群聊/外人
    // 发不出这个请求。走队列高优先级，跟其他会话管理操作互斥串行。
    rewindLastTurn: (requestContext) => run(() => {
      const context = authorizeManagement(requestContext);
      if (typeof capabilities.rewindLastTurn !== 'function') {
        throw new Error(`backendMode=${mode} 不支持 rewind（只有 openrouter 后端实现了）`);
      }
      return capabilities.rewindLastTurn(context);
    }, 100),
    replaceConversation: (summary, requestContext) => run(async () => {
      const context = authorizeManagement(requestContext);
      if (typeof capabilities.replaceConversation === 'function') return capabilities.replaceConversation(summary, context);
      if (!capabilities.resetConversation) throw new TypeError('backend.resetConversation is not a function');
      const previous = await capabilities.resetConversation(context);
      if (summary) await capabilities.initConversation(summary, context);
      return previous;
    }, 100),
    // 渠道管理（模型设置命令）：探活不走队列（只读小请求，不碰会话）；
    // 切换走 authorizeManagement 门（只认用户的 DM/终端）+ 队列高优先级。
    probeModel: (model, requestContext) => {
      authorizeManagement(requestContext);
      if (typeof capabilities.probeModel !== 'function') {
        throw new Error(`backendMode=${mode} 不支持渠道探活`);
      }
      return capabilities.probeModel(model);
    },
    // （站内换模型）：拉取站上实时模型列表。只读小请求，不走队列，
    // 同 probeModel 一样过 authorizeManagement 门。
    listModels: (stationKey, requestContext) => {
      authorizeManagement(requestContext);
      if (typeof capabilities.listModels !== 'function') {
        throw new Error(`backendMode=${mode} 不支持拉取模型列表`);
      }
      return capabilities.listModels(stationKey);
    },
    setModel: (target, model, requestContext) => run(() => {
      const context = authorizeManagement(requestContext);
      void context;
      if (typeof capabilities.setModel !== 'function') {
        throw new Error(`backendMode=${mode} 不支持热切换模型`);
      }
      return capabilities.setModel(target, model);
    }, 100),
    // 切主回复后端（api / agy）。仿 setModel：只认用户的 DM 或终端，走队列优先级 100，
    // 在途的那一轮写完历史才轮到它。切到 agy 只改 owner（下一轮私聊才开窗）；切回 api 同时停掉 agy 客户端。
    setMainBackend: (owner, requestContext) => run(() => {
      const context = authorizeManagement(requestContext);
      if (!capabilities.setMainBackend) throw new Error('没有启用 agyMain，主回复后端只能是 api');
      return capabilities.setMainBackend(owner, laneSwitchReason(context));
    }, 100),
    // 三路开关：某条车道（heartbeat | group）走 api 还是 agy。同一道门、同一个队列优先级（在途那一拍跑完才轮到它）。
    // 只改这条车道的选择；心跳、群聊只有私聊是 agy 时才生效。
    setLaneBackend: (lane, owner, requestContext) => run(() => {
      const context = authorizeManagement(requestContext);
      if (!capabilities.setLaneBackend) throw new Error('没有启用 agyMain，各条车道只能是 api');
      return capabilities.setLaneBackend(lane, owner, laneSwitchReason(context));
    }, 100),
    // 阶段 2：换 agy 模型（/model 按钮、终端 /model）。同一道门、同一个队列优先级；不换窗。
    setAgyModel: (modelId, requestContext) => run(() => {
      authorizeManagement(requestContext);
      if (!capabilities.setAgyModel) throw new Error('没有启用 agyMain');
      return capabilities.setAgyModel(modelId);
    }, 100),
    getThoughtDelivery: (requestContext) => {
      authorizeManagement(requestContext);
      if (!capabilities.getThoughtDelivery) throw new Error('没有启用 agyMain');
      return capabilities.getThoughtDelivery();
    },
    setThoughtDelivery: (patch, requestContext) => {
      authorizeManagement(requestContext);
      if (!capabilities.setThoughtDelivery) throw new Error('没有启用 agyMain');
      return capabilities.setThoughtDelivery(patch);
    },
    // 多号自动换号：面板「号」那一行手动换号。同一道门；不进 modelQueue（换号要等回合和换窗结束，最久两分钟，不堵聊天队列）。
    setAgyAccount: (accountId, requestContext) => {
      authorizeManagement(requestContext);
      if (!capabilities.setAgyAccount) return Promise.reject(new Error('没有启用号池（agyMain.accounts）'));
      return capabilities.setAgyAccount(accountId);
    },
    // 额度读数：面板「刷新额度」。同一道门；不进 modelQueue（小帮手跑 agy /usage 要几秒到四十秒，不堵聊天队列）。
    // 返回 { ok, error? }：查询失败不抛，面板如实显示原因；没开号池或读数没开才抛。
    refreshAgyUsage: (requestContext) => {
      authorizeManagement(requestContext);
      if (!capabilities.refreshAgyUsage) return Promise.reject(new Error(capabilities.setAgyAccount
        ? '额度读数没开（agyMain.accounts.usage.enabled）' : '没有启用号池（agyMain.accounts）'));
      return capabilities.refreshAgyUsage();
    },
    // 阶段 2：补录一段不经桥发生的对话（tools/import-agy-conversation.cjs 用）。
    // 走正式历史入口 history.appendTurn（和心跳 archivePartial 同一条），在 modelQueue 里和 ask() 串行；
    // causalIds 用确定的补录号，appendTurn 自己按 causalIds 查重，重复跑不会重复写。dryRun 只报哪些已经在了。
    importTurns: (turns, options, requestContext) => run(async () => {
      authorizeManagement(requestContext);
      if (!capabilities.importTurns) throw new Error(`backendMode=${mode} 没有可写的历史`);
      const result = await capabilities.importTurns(turns, { dryRun: Boolean(options?.dryRun) });
      log(`[import] 补录 ${result.results.length} 轮${result.dryRun ? '（演练）' : ''}：新写 ${result.results.filter((r) => r.wrote).length}，已存在 ${result.results.filter((r) => r.exists).length}`);
      return result;
    }, 100),
    readSwitchHistory: (options, requestContext) => {
      authorizeManagement(requestContext);
      return capabilities.readSwitchHistory(options);
    },
    describeModels: () => capabilities.describeModels(),
  };
}

module.exports = { createManagementAuthorization, createManagement };
