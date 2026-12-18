// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');
/* /model 用按钮调整 CLI 模型和档位。模块提供菜单、回调解析与注入依赖的处理器，入口仅负责接线，方便离线直接测试。
 * client.setAgyModel 返回选择和应用结果，client.describeModels 的 agyMain 节提供当前模型及窗口状态。
 */

const { ACCOUNT_PREFIX, accountRows, formatAccountLines, createAccountCallbackHandler } = require('./agy-account-menu.js');

const CALLBACK_PREFIX = 'am|';
const CALLBACK_MAX_BYTES = 64;
const MODEL_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

// 五行按钮：族名、模型 id 前缀、档位。顺序就是屏幕上的顺序。
// 保留不同账号可用的模型选项。当前账号不能用的格子标为暂不可用。
const AGY_MODEL_FAMILIES = Object.freeze([
  Object.freeze({ label: 'Neon', prefix: 'gemini-4-neon-', tiers: Object.freeze(['low', 'medium', 'high', 'xhigh']) }),
  Object.freeze({ label: 'Carbon', prefix: 'gemini-4-carbon-', tiers: Object.freeze(['low', 'medium', 'high']) }),
  Object.freeze({ label: 'Argon', prefix: 'gemini-4-argon-', tiers: Object.freeze(['low', 'medium', 'high']) }),
  Object.freeze({ label: 'Hydrogen', prefix: 'gemini-4-hydrogen-', tiers: Object.freeze(['low', 'medium', 'high', 'xhigh']) }),
  Object.freeze({ label: '3.8 Flash', prefix: 'gemini-3.8-flash-', tiers: Object.freeze(['low', 'medium', 'high']) }),
]);

function callbackDataFor(modelId) {
  const data = `${CALLBACK_PREFIX}${modelId}`;
  return Buffer.byteLength(data, 'utf8') <= CALLBACK_MAX_BYTES ? data : null;
}

// 'am|gemini-4-carbon-low' → 'gemini-4-carbon-low'；不是这个命名空间、格式不对、超 64 字节都给 null。
function parseAgyModelCallback(data) {
  const text = String(data ?? '');
  if (!text.startsWith(CALLBACK_PREFIX)) return null;
  if (Buffer.byteLength(text, 'utf8') > CALLBACK_MAX_BYTES) return null;
  const modelId = text.slice(CALLBACK_PREFIX.length);
  return MODEL_ID_RE.test(modelId) ? modelId : null;
}

// 'gemini-4-carbon-medium' → 'Carbon · medium'；认不得的原样返回。
function describeAgyModel(modelId) {
  const id = String(modelId || '');
  for (const family of AGY_MODEL_FAMILIES) {
    if (id.startsWith(family.prefix) && family.tiers.includes(id.slice(family.prefix.length))) {
      return `${family.label} · ${id.slice(family.prefix.length)}`;
    }
  }
  return id || '（未知）';
}

// allowed 缺省或空时按全部四行画；给了清单就只画清单里有的格子（整行都没有就不出这一行）。
// 每行第一个实际出现的格子带族名，其余只写档位；当前选中的前面加 ✓。
// available 是 CLI 最近报告的可用模型表。非空时标记表外模型暂不可用，
// 照样能点；没给或空（列表未知）就不标。
const UNAVAILABLE_MARK = '·暂不可用';
function buildAgyModelKeyboard(currentModelId, allowed, available) {
  const allowedSet = Array.isArray(allowed) && allowed.length ? new Set(allowed) : null;
  const availableSet = Array.isArray(available) && available.length ? new Set(available) : null;
  const rows = [];
  for (const family of AGY_MODEL_FAMILIES) {
    const row = [];
    for (const tier of family.tiers) {
      const modelId = `${family.prefix}${tier}`;
      if (allowedSet && !allowedSet.has(modelId)) continue;
      const data = callbackDataFor(modelId);
      if (!data) continue;
      const label = row.length === 0 ? `${family.label} ${tier}` : tier;
      const base = availableSet && !availableSet.has(modelId) ? `${label}${UNAVAILABLE_MARK}` : label;
      row.push({ text: modelId === currentModelId ? `✓ ${base}` : base, callback_data: data });
    }
    if (row.length) rows.push(row);
  }
  return { inline_keyboard: rows };
}

function formatPercent(agy) {
  const w = agy && agy.window;
  let ratio = w && Number.isFinite(Number(w.usedRatio)) && w.usedRatio !== null ? Number(w.usedRatio) : null;
  if (ratio == null && w && Number(w.size) > 0 && w.used != null) ratio = Number(w.used) / Number(w.size);
  if (ratio == null && agy && Number(agy.contextSize) > 0 && agy.contextUsed != null) {
    ratio = Number(agy.contextUsed) / Number(agy.contextSize);
  }
  if (ratio == null) return null;
  return `${(ratio * 100).toFixed(1)}%`;
}

function formatAgyModelText(agy, statusLine) {
  const modelId = agy && agy.modelId;
  const lines = [`当前：${describeAgyModel(modelId)}`];
  if (modelId && describeAgyModel(modelId) !== modelId) lines.push(modelId);
  const pct = formatPercent(agy);
  lines.push(`这扇窗：${pct ? `已用 ${pct}` : '还没有用量记录'}`);
  if (statusLine) lines.push('', statusLine);
  return lines.join('\n');
}

// 点完按钮后那一行状态。deferred 没有 applyError 就是「已记下，下一句生效」。
function formatApplyStatus(result) {
  const name = describeAgyModel(result && result.modelId);
  const applied = result && result.applied;
  // 选中的模型此刻在 agy 上不可用——如实说已记下、这期间走 API、可用后自动生效（不会替主人换别的）
  if (result && result.available === false) {
    return `已记下 ${name}，但它此刻在 agy 上不可用。这期间私聊照常走 API，等它可用了自动生效，不会替你换成别的模型。`;
  }
  if (applied === 'live') return `已切到 ${name}，马上生效。`;
  if (applied === 'unchanged') return `本来就是 ${name}。`;
  if (applied === 'deferred') {
    return result.applyError
      ? `已记下 ${name}，这一刻没能立刻切换：${diagnosticError(result.applyError)}。下一句开始前会再试一次。`
      : `已记下 ${name}，下一句生效。`;
  }
  return `已选 ${name}。`;
}

// ---------- API 和 CLI 的切换面板 ----------
// /model 永远出同一个面板：第一行切出字后端；CLI 时下面是模型＋档位，API 时下面一个按钮打开原有的 API 模型菜单。
const BACKEND_PREFIX = 'ab|';
// 私聊、心跳和群聊的路由分别切换。
// hb-* / gr-* 分派到引擎的 setLaneBackend(lane, owner, ctx)；私聊仍走 api / agy → setMainBackend。
const LANE_ACTIONS = Object.freeze({
  'hb-api': Object.freeze(['heartbeat', 'api']),
  'hb-agy': Object.freeze(['heartbeat', 'agy']),
  'gr-api': Object.freeze(['group', 'api']),
  'gr-agy': Object.freeze(['group', 'agy']),
});
const BACKEND_ACTIONS = Object.freeze(['api', 'agy', 'apimodel', ...Object.keys(LANE_ACTIONS)]);
const LANE_LABEL = Object.freeze({ dm: '私聊', heartbeat: '心跳', group: '群聊' });
function parseBackendCallback(data) {
  const text = String(data ?? '');
  if (!text.startsWith(BACKEND_PREFIX)) return null;
  const action = text.slice(BACKEND_PREFIX.length);
  return BACKEND_ACTIONS.includes(action) ? action : null;
}
function ownerOf(agy) { return (agy && (agy.backend || agy.owner)) === 'agy' ? 'agy' : 'api'; }
// 引擎描述里的 lanes；旧引擎没有就是 null（面板照旧只有私聊一行）
function lanesOf(agy) {
  const lanes = agy && agy.lanes;
  return lanes && typeof lanes === 'object' ? lanes : null;
}
function laneOwner(lane) { return lane && lane.owner === 'agy' ? 'agy' : 'api'; }

function formatLaneTime(value) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return '';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

// 一条车道一行：写清「选的是什么」和「现在实际走哪边」。
function formatLaneLine(name, lane, dmOwner) {
  const label = LANE_LABEL[name];
  const l = lane || {};
  const chosen = laneOwner(l);
  if (chosen === 'api') return `${label}：API`;
  let line;
  if (name === 'dm') {
    line = l.effective === false ? `${label}：选了 CLI，但这会儿还没生效，暂时走 API` : `${label}：CLI`;
  } else if (name === 'group' && l.supported === false) {
    line = `${label}：CLI 那边还没接好，现在走 API`;
  } else if (dmOwner !== 'agy') {
    line = `${label}：选了 CLI，但私聊在 API，所以现在走 API`;
  } else if (l.pausedReason) {
    line = `${label}：选了 CLI，但已暂停（${diagnosticError(l.pausedReason)}），现在走 API`;
  } else if (l.effective === false) {
    line = `${label}：选了 CLI，暂时走 API`;
  } else {
    line = `${label}：CLI，现在走 CLI`;
  }
  if (name !== 'dm') {
    if (Number(l.consecutiveFailures) > 0) line += `；连续失败 ${Number(l.consecutiveFailures)} 次`;
    const last = l.last;
    if (last && last.outcome) {
      const when = formatLaneTime(last.at);
      const reason = last.reason ? `（${diagnosticError(last.reason)}）` : '';
      line += `；最近一${name === 'group' ? '批' : '拍'}${when ? ` ${when}` : ''} ${last.outcome}${reason}`;
    }
  }
  return line;
}
// names 缺省三条都写；没有 lanes（旧引擎）返回空数组。
function formatLaneLines(agy, names = ['dm', 'heartbeat', 'group']) {
  const lanes = lanesOf(agy);
  if (!lanes) return [];
  const dmOwner = laneOwner(lanes.dm || { owner: ownerOf(agy) });
  return names.map((name) => formatLaneLine(name, lanes[name], dmOwner));
}

function buildPanelKeyboard(agy) {
  const owner = ownerOf(agy);
  const lanes = lanesOf(agy);
  const rows = [lanes
    ? [
      { text: owner === 'api' ? '私聊 ✓API' : '私聊 API', callback_data: `${BACKEND_PREFIX}api` },
      { text: owner === 'agy' ? '私聊 ✓CLI' : '私聊 CLI', callback_data: `${BACKEND_PREFIX}agy` },
    ]
    : [
      { text: owner === 'api' ? '✓ API' : 'API', callback_data: `${BACKEND_PREFIX}api` },
      { text: owner === 'agy' ? '✓ CLI' : 'CLI', callback_data: `${BACKEND_PREFIX}agy` },
    ]];
  if (lanes) {
    for (const [name, short] of [['heartbeat', 'hb'], ['group', 'gr']]) {
      const chosen = laneOwner(lanes[name]);
      const label = LANE_LABEL[name];
      rows.push([
        { text: chosen === 'api' ? `${label} ✓API` : `${label} API`, callback_data: `${BACKEND_PREFIX}${short}-api` },
        { text: chosen === 'agy' ? `${label} ✓CLI` : `${label} CLI`, callback_data: `${BACKEND_PREFIX}${short}-agy` },
      ]);
    }
    rows.push(...accountRows(agy)); // 号池开着才有：每个号一行，点一下手动换号（agy-account-menu.js）
  }
  if (owner === 'agy') {
    rows.push(...buildAgyModelKeyboard(agy.modelId, agy.models, agy.availableModels).inline_keyboard);
  } else {
    rows.push([{ text: '换 API 模型', callback_data: `${BACKEND_PREFIX}apimodel` }]);
  }
  return { inline_keyboard: rows };
}
// opts.skipLanes 在状态命令已经显示心跳及群聊路由时，避免面板重复渲染。
function formatPanelText(agy, statusLine, opts = {}) {
  const owner = ownerOf(agy);
  const lines = [];
  if (owner === 'agy') {
    lines.push('出字：CLI（Antigravity）', formatAgyModelText(agy));
  } else {
    lines.push('出字：API（中转站线路）');
    if (agy && agy.modelId) lines.push(`CLI 那边选的是：${describeAgyModel(agy.modelId)}`);
  }
  const laneLines = opts.skipLanes ? [] : formatLaneLines(agy);
  if (laneLines.length) lines.push('', ...laneLines);
  const accountLines = formatAccountLines(agy);
  if (accountLines.length) lines.push('', ...accountLines);
  if (statusLine) lines.push('', statusLine);
  return lines.join('\n');
}
const SWITCHED_TO_AGY = '已切到 CLI。下一句还是 API 回，同时在后台给 CLI 开窗（半分钟到两分钟），开好之后由 CLI 出字。';
const SWITCHED_TO_API = '已切回 API，立即生效。';

const API_HINT = requirePersonaSection('ui').API_MODEL_SWITCH_HINT;
const NOT_ENABLED_HINT = requirePersonaSection('ui').NO_AGY_MODEL_SWITCH_HINT;

// deps: { engine, tg, sendMessage, privateUsers (Set), buildEngineRequestContext }
function createAgyModelHandlers({ engine, tg, sendMessage, privateUsers, buildEngineRequestContext, openApiModelMenu }) {
  // 生成总面板。状态命令通过 extraText 把详细状态放在面板之前。
  async function sendPanel(chatId, fromId, extraText) {
    const requestContext = buildEngineRequestContext({ isGroup: false, chatId, senderId: fromId });
    const info = await engine.describeModels(requestContext);
    const agy = info && info.agyMain;
    if (!agy || agy.enabled === false) {
      await sendMessage(chatId, extraText ? `${extraText}\n\n${NOT_ENABLED_HINT}` : NOT_ENABLED_HINT);
      return;
    }
    await tg('sendMessage', {
      chat_id: chatId,
      text: extraText ? `${extraText}\n\n${formatPanelText(agy, null, { skipLanes: true })}` : formatPanelText(agy),
      reply_markup: buildPanelKeyboard(agy),
    });
  }

  // 「号」那一行的按钮：手动换号（回调前缀 ac|，处理器和文字在 agy-account-menu.js）
  const handleAccountCallback = createAccountCallbackHandler({
    engine, tg, buildEngineRequestContext, render: (agy, status) => ({ text: formatPanelText(agy, status), reply_markup: buildPanelKeyboard(agy) }),
  });

  // 心跳 / 群聊车道：记下选择、原地重画面板、answerCallbackQuery 一句短确认。
  // 出错时弹窗写原因，并尽量把原因也写在面板状态行里，按钮保持可用。
  async function handleLaneCallback(cbq, [lane, owner], requestContext) {
    const chatId = cbq?.message?.chat?.id;
    const messageId = cbq?.message?.message_id;
    const answer = (text, alert = false) => tg('answerCallbackQuery', {
      callback_query_id: cbq.id, text: text || undefined, show_alert: alert,
    }).catch(() => {});
    const label = LANE_LABEL[lane];
    const ownerName = owner === 'agy' ? 'CLI' : 'API';
    const redraw = async (agy, status) => tg('editMessageText', {
      chat_id: chatId, message_id: messageId,
      text: formatPanelText(agy, status), reply_markup: buildPanelKeyboard(agy),
    }).catch(() => {}); // message is not modified 之类不用管
    try {
      if (typeof engine.setLaneBackend !== 'function') throw new Error('当前引擎不支持分车道切换');
      await engine.setLaneBackend(lane, owner, requestContext);
      const agy = (await engine.describeModels(requestContext))?.agyMain;
      let note = `${label}：已选 ${ownerName}`;
      if (owner === 'agy') {
        if (ownerOf(agy) !== 'agy') note += '。已记下；私聊切到 CLI 后生效';
        else if (lane === 'group' && lanesOf(agy)?.group?.supported === false) note += '。已记下；群聊 CLI 还没接好，暂时走 API';
      }
      await answer(note.slice(0, 190));
      await redraw(agy, note);
    } catch (error) {
      const reason = `${label}没切成：${diagnosticError(error)}`;
      await answer(reason.slice(0, 190), true);
      try {
        const agy = (await engine.describeModels(requestContext))?.agyMain;
        if (agy) await redraw(agy, reason);
      } catch (_) { /* 面板保持原样 */ }
    }
    return true;
  }

  async function handleBackendCallback(cbq, action) {
    const fromId = String(cbq?.from?.id || '');
    const chatId = cbq?.message?.chat?.id;
    const messageId = cbq?.message?.message_id;
    const answer = (text, alert = false) => tg('answerCallbackQuery', {
      callback_query_id: cbq.id, text: text || undefined, show_alert: alert,
    }).catch(() => {});
    const requestContext = buildEngineRequestContext({ isGroup: false, chatId, senderId: fromId });
    if (action === 'apimodel') {
      await answer();
      if (typeof openApiModelMenu === 'function') await openApiModelMenu(chatId, fromId);
      else await sendMessage(chatId, requirePersonaSection('ui').API_MODEL_MENU_PROMPT);
      return true;
    }
    if (LANE_ACTIONS[action]) return handleLaneCallback(cbq, LANE_ACTIONS[action], requestContext);
    await answer('正在切换…');
    try {
      if (typeof engine.setMainBackend !== 'function') throw new Error('当前引擎不支持切主回复后端');
      const before = ownerOf((await engine.describeModels(requestContext))?.agyMain);
      if (before !== action) await engine.setMainBackend(action, requestContext);
      const agy = (await engine.describeModels(requestContext))?.agyMain;
      const status = before === action
        ? `本来就是 ${action === 'agy' ? 'CLI' : 'API'}。`
        : (action === 'agy' ? SWITCHED_TO_AGY : SWITCHED_TO_API);
      await tg('editMessageText', {
        chat_id: chatId, message_id: messageId,
        text: formatPanelText(agy, status), reply_markup: buildPanelKeyboard(agy),
      }).catch(() => {});
    } catch (error) {
      await tg('answerCallbackQuery', {
        callback_query_id: cbq.id, show_alert: true, text: `切换失败：${diagnosticError(error)}`.slice(0, 190),
      }).catch(() => {});
    }
    return true;
  }

  async function handleAgyModelCommand(rawText, chatId, fromId, isPrivate) {
    if (!isPrivate || !privateUsers.has(fromId)) return false;
    if (!/^\/model(?:@\w+)?(?:\s[\s\S]*)?$/i.test(String(rawText || '').trim())) return false;
    const requestContext = buildEngineRequestContext({ isGroup: false, chatId, senderId: fromId });
    try {
      const info = await engine.describeModels(requestContext);
      const agy = info && info.agyMain;
      if (!agy || agy.enabled === false) {
        await sendMessage(chatId, NOT_ENABLED_HINT);
        return true;
      }
      await tg('sendMessage', {
        chat_id: chatId,
        text: formatPanelText(agy),
        reply_markup: buildPanelKeyboard(agy),
      });
    } catch (error) {
      await sendMessage(chatId, `模型菜单没打开：${diagnosticError(error)}`);
    }
    return true;
  }

  async function handleAgyModelCallback(cbq) {
    const data = String(cbq?.data || '');
    const isBackend = data.startsWith(BACKEND_PREFIX);
    const isAccount = data.startsWith(ACCOUNT_PREFIX);
    if (!data.startsWith(CALLBACK_PREFIX) && !isBackend && !isAccount) return false;
    const fromId = String(cbq?.from?.id || '');
    const chatId = cbq?.message?.chat?.id;
    const messageId = cbq?.message?.message_id;
    const answer = (text, alert = false) => tg('answerCallbackQuery', {
      callback_query_id: cbq.id, text: text || undefined, show_alert: alert,
    }).catch(() => {});

    if (!privateUsers.has(fromId) || cbq?.message?.chat?.type !== 'private') {
      await answer(requirePersonaSection('ui').OWNER_ONLY_BUTTON, true);
      return true;
    }
    if (isAccount) return handleAccountCallback(cbq);
    if (isBackend) {
      const action = parseBackendCallback(data);
      if (!action) { await answer('这个选项不认识，请重新发 /model。', true); return true; }
      return handleBackendCallback(cbq, action);
    }
    const modelId = parseAgyModelCallback(data);
    if (!modelId) { await answer('这个选项不认识，请重新发 /model。', true); return true; }

    const requestContext = buildEngineRequestContext({ isGroup: false, chatId, senderId: fromId });
    // 引擎要等在途那一轮写完才会处理，先答一声免得按钮一直转圈。
    await answer('正在切换…');
    try {
      const result = await engine.setAgyModel(modelId, requestContext);
      // 结果里没带「谁在出字」时去引擎再问一次；问不到就按 CLI 画（模型按钮只在 CLI 面板上才有）
      let view = result || {};
      if ((!view.owner && !view.backend) || !view.lanes) {
        // 结果里没带「谁在出字」或车道信息时去引擎再问一次；问不到就按 CLI 画、不带车道行
        let owner = 'agy'; let lanes = null;
        try {
          const described = (await engine.describeModels(requestContext))?.agyMain;
          owner = ownerOf(described); lanes = described && described.lanes;
        } catch (_) { /* 按 CLI 画 */ }
        view = { ...view, ...(view.owner || view.backend ? {} : { owner }), ...(view.lanes || !lanes ? {} : { lanes }) };
      }
      const text = formatPanelText(view, formatApplyStatus(result));
      await tg('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        reply_markup: buildPanelKeyboard(view),
      }).catch(() => {}); // message is not modified 之类不用管
    } catch (error) {
      await tg('answerCallbackQuery', {
        callback_query_id: cbq.id, show_alert: true, text: `切换失败：${diagnosticError(error)}`.slice(0, 190),
      }).catch(() => {});
    }
    return true;
  }

  return { handleAgyModelCommand, handleAgyModelCallback, sendPanel };
}

module.exports = {
  AGY_MODEL_FAMILIES,
  API_HINT,
  BACKEND_PREFIX,
  SWITCHED_TO_AGY,
  SWITCHED_TO_API,
  LANE_ACTIONS,
  buildPanelKeyboard,
  formatLaneLines,
  formatPanelText,
  parseBackendCallback,
  CALLBACK_PREFIX,
  MODEL_ID_RE,
  NOT_ENABLED_HINT,
  UNAVAILABLE_MARK,
  buildAgyModelKeyboard,
  callbackDataFor,
  createAgyModelHandlers,
  describeAgyModel,
  formatAgyModelText,
  formatApplyStatus,
  formatPercent,
  parseAgyModelCallback,
};
