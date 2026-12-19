// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { agentCommandPattern } = require('../../../core/contracts/runtime-identity.cjs');

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');
const { createHash } = require('node:crypto');
const {
  normalizeModelQuickPicks,
  buildModelQuickPickRows,
  findModelQuickPick,
} = require('./model-quick-picks.js');

function createModelCommands({ config, privateUsers: PRIVATE_USERS, getEngine, tg, sendMessage,
  buildEngineRequestContext, settings: { persistModelToConfig, persistPresetToConfig },
  modelPickState = new Map(),
}) {
  // 返回 true = 已作为撤回指令处理
  // 提供查看渠道、切换主模型与管理群聊分路的命令。切换前探活，失败时保留现有配置并报告实际错误。
  // 按钮用预设标签，用户无需记站名和长模型名。回调只传站点键以满足 64 字节限制，模型名从预设查回。
  const MODEL_PRESETS = (config.modelPresets && typeof config.modelPresets === 'object')
    ? config.modelPresets
    : {};
  const MODEL_QUICK_PICKS = normalizeModelQuickPicks(config.modelQuickPicks);

  async function setModelAndSave(target, model, context, presetStation = null, presetModel = null) {
    const engine = getEngine();
    if (engine.mode === 'daemon-client') {
      const { persistence } = await engine.setModel(target, model, context, { persist: true, presetStation });
      if (persistence?.presetSaved && MODEL_PRESETS[presetStation]) {
        MODEL_PRESETS[presetStation][target === 'group' ? 'group' : 'main'] = presetModel;
      }
      if (persistence) return;
    } else {
      await engine.setModel(target, model, context);
    }
    persistModelToConfig(target, model);
    if (presetStation) persistPresetToConfig(presetStation, target, presetModel);
  }

  function presetLabel(key) {
    return MODEL_PRESETS[key]?.label || key;
  }

  // 把当前生效的模型标识反查为预设站点标签。
  // 查不到就原样显示——宁可显示原始串，也不假装认识。
  function describeChannel(spec) {
    const raw = String(spec || '').trim();
    if (!raw) return null;
    const cross = raw.match(/^([A-Za-z][\w-]*)\s*:\s*(.+)$/);
    if (cross && MODEL_PRESETS[cross[1].toLowerCase()]) {
      return `${presetLabel(cross[1].toLowerCase())} · ${cross[2].trim()}`;
    }
    for (const [key, preset] of Object.entries(MODEL_PRESETS)) {
      if (preset.main === raw || preset.group === raw) return `${presetLabel(key)} · ${raw}`;
    }
    return raw;
  }

  // 折叠专用站也在 modelPresets 登记，以供折叠链编辑器与凭据校验识别。
  // 主模型和群聊切换菜单依据是否配置 main 过滤，防止把聊天切到只能折叠的站。
  function conversationStationKeys() {
    return Object.keys(MODEL_PRESETS).filter(
      (key) => String(MODEL_PRESETS[key]?.main || '').trim() !== '',
    );
  }

  function buildModelKeyboard() {
    const keys = conversationStationKeys();
    if (!keys.length) return undefined;
    // 站点按钮继续切到既有预设，列表按钮另开二级页供站内选模型。
    return {
      inline_keyboard: [
        [{ text: '── 换主模型（📋=站内选模型）──', callback_data: 'sm|noop' }],
        ...buildModelQuickPickRows(MODEL_QUICK_PICKS, 'main'),
        ...keys.map((key) => ([
          { text: presetLabel(key), callback_data: `sm|main|${key}` },
          { text: '📋', callback_data: `sm|list|main|${key}` },
        ])),
        [{ text: '── 换群聊模型（📋=站内选模型）──', callback_data: 'sm|noop' }],
        ...buildModelQuickPickRows(MODEL_QUICK_PICKS, 'group'),
        ...keys.map((key) => ([
          { text: presetLabel(key), callback_data: `sm|group|${key}` },
          { text: '📋', callback_data: `sm|list|group|${key}` },
        ])),
        [{ text: '✖️ 关闭群聊分路（群聊走主链）', callback_data: 'sm|group|off' }],
      ],
    };
  }

  // 菜单正文：当前状态 + 按钮。切换成功后原地改写这条消息，主人看到的永远是最新状态。
  async function renderModelMenu(requestContext) {
    const info = await getEngine().describeModels(requestContext);
    const lines = [
      requirePersonaSection('ui').CURRENT_CHANNEL_TITLE,
      `主模型：${describeChannel(info.main) || '（未知）'}`,
      `群聊：${describeChannel(info.group) || '关闭（走主链）'}${
        info.groupCoolingDownUntil && Date.now() < info.groupCoolingDownUntil ? '（刚失败过，冷却中）' : ''}`,
      `折叠：${describeChannel(info.fold) || '（未知）'}`,
    ];
    if (Array.isArray(info.chain) && info.chain.length > 1) {
      lines.push(`主链备选：${info.chain.slice(1).map((m) => describeChannel(m)).join(' → ')}`);
    }
    lines.push('', '点下面的按钮换站（切换前会自动探活，不通就不换）。');
    return { text: lines.join('\n'), reply_markup: buildModelKeyboard() };
  }

  // ---------- 站内换模型 ----------
  // 二级页的候选列表存内存：callback_data 有 64 字节上限塞不下长模型名，按钮只传
  // 索引，真名在这里查。桥重启后旧按钮自然失效，回"列表过期"提示，无脏状态。
  //（标签含"次"，如 [反重力][次]/[三方1][次]/[企业次cli]）与不稳定渠道（[gcli]/
  // [三方] 系，台账里的"再备"梯队）。只影响 📋 菜单显示；探活、手打精确指定、
  // 既有预设不受限。规则可在 config.modelListExcludePatterns 覆盖。
  const MODEL_LIST_EXCLUDE = Array.isArray(config.modelListExcludePatterns)
    ? config.modelListExcludePatterns
    // 站点标记为不稳定或无法保证可用的特价选项时，将其从菜单候选中隐藏。
    : ['次', '[gcli]', '[三方', '[不稳定', '[特价'];

  function modelListFilter(models) {
    return models.filter((m) => !MODEL_LIST_EXCLUDE.some((p) => m.includes(p)));
  }

  // 二级页：站上实时模型列表。不隐藏非特定系列模型，可选按配置优先排序，最多 12 个。
  async function renderModelPickMenu(target, stationKey, requestContext) {
    const res = await getEngine().listModels(stationKey, requestContext);
    if (!res.ok) return { error: res.error || '拉取模型列表失败' };
    const all = res.models;
    const filtered = modelListFilter(all);
    const currentPreset = MODEL_PRESETS[stationKey]?.[target === 'group' ? 'group' : 'main'];
    const preferRe = typeof config.modelListPreferPattern === 'string' && config.modelListPreferPattern
      ? new RegExp(config.modelListPreferPattern, 'i') : null;
    const ordered = filtered.slice().sort((a, b) => {
      if (a === currentPreset) return -1;
      if (b === currentPreset) return 1;
      if (preferRe) return Number(preferRe.test(b)) - Number(preferRe.test(a));
      return 0;
    });
    const shown = ordered.slice(0, 12);
    if (!shown.length) return { error: '站上没有返回任何模型' };
    const version = createHash('sha256').update(JSON.stringify([target, stationKey, shown]))
      .digest('hex').slice(0, 20);
    modelPickState.set(`${target}|${stationKey}`, { version, target, stationKey, models: shown });
    const rows = shown.map((m, i) => ([{
      text: `${m === currentPreset ? '⭐ ' : ''}${m}`.slice(0, 60),
      callback_data: `sm|pick|${version}|${i}`,
    }]));
    rows.push([{ text: '← 返回', callback_data: 'sm|menu' }]);
    const note = filtered.length > 12
      ? `（可用共 ${filtered.length} 个，显示前 12；更多可手打精确指定）`
      : '';
    return {
      text: [
        `${presetLabel(stationKey)} · 选${target === 'group' ? '群聊' : '主'}模型`,
        `实时列表（站上共 ${all.length} 个模型）${note}`,
        '⭐=当前预设。点一个就探活切换，切完这个站的一键按钮也会用它。',
      ].join('\n'),
      reply_markup: { inline_keyboard: rows },
    };
  }

  // 按钮回调。owner-only；先 answer 掉转圈，再探活→切换→原地刷新菜单。
  async function handleModelCallback(cbq) {
    const data = String(cbq?.data || '');
    if (!data.startsWith('sm|')) return false;
    const fromId = String(cbq?.from?.id || '');
    const chatId = cbq?.message?.chat?.id;
    const messageId = cbq?.message?.message_id;
    const answer = (text, alert = false) => tg('answerCallbackQuery', {
      callback_query_id: cbq.id, text: text || undefined, show_alert: alert,
    }).catch(() => {});

    if (!PRIVATE_USERS.has(fromId)) { await answer(requirePersonaSection('ui').OWNER_ONLY_BUTTON, true); return true; }
    const [, target, key] = data.split('|');
    if (target === 'noop') { await answer(); return true; }

    const requestContext = buildEngineRequestContext({ isGroup: false, chatId, senderId: fromId });
    try {
      // ---------- 站内换模型的三个分支 ----------
      if (target === 'menu') {
        await answer();
        const menu = await renderModelMenu(requestContext);
        await tg('editMessageText', {
          chat_id: chatId, message_id: messageId, text: menu.text, reply_markup: menu.reply_markup,
        }).catch(() => {});
        return true;
      }
      if (target === 'quick') {
        const pick = findModelQuickPick(MODEL_QUICK_PICKS, key);
        if (!pick) { await answer('这个快捷模型不存在或已下线。', true); return true; }
        const spec = `${pick.station}:${pick.model}`;
        await answer(`正在探活 ${pick.label} …`);
        const probe = await getEngine().probeModel(spec, requestContext);
        if (!probe.ok) {
          await tg('answerCallbackQuery', {
            callback_query_id: cbq.id, show_alert: true,
            text: `${pick.label} 实测不通，没有切换：\n${String(probe.error).slice(0, 140)}`,
          }).catch(() => {});
          return true;
        }
        await setModelAndSave(pick.target, spec, requestContext);
        const menu = await renderModelMenu(requestContext);
        await tg('editMessageText', {
          chat_id: chatId, message_id: messageId, text: menu.text, reply_markup: menu.reply_markup,
        }).catch(() => {});
        return true;
      }
      if (target === 'list') {
        const [, , listTarget, station] = data.split('|');
        await answer(`正在拉取 ${presetLabel(station)} 的实时模型列表…`);
        const page = await renderModelPickMenu(listTarget === 'group' ? 'group' : 'main', station, requestContext);
        if (page.error) {
          await tg('answerCallbackQuery', {
            callback_query_id: cbq.id, show_alert: true,
            text: `拉取 ${presetLabel(station)} 模型列表失败：\n${String(page.error).slice(0, 150)}`,
          }).catch(() => {});
          return true;
        }
        await tg('editMessageText', {
          chat_id: chatId, message_id: messageId, text: page.text, reply_markup: page.reply_markup,
        }).catch(() => {});
        return true;
      }
      if (target === 'pick') {
        const [, , version, idxRaw] = data.split('|');
        const page = [...modelPickState.values()].find((entry) => entry.version === version);
        const modelName = /^\d+$/.test(idxRaw || '') ? page?.models[Number(idxRaw)] : null;
        const tgt = page?.target;
        const station = page?.stationKey;
        if (!modelName) { await answer(requirePersonaSection('ui').EXPIRED_MODEL_MENU, true); return true; }
        const spec = `${station}:${modelName}`;
        await answer(`正在探活 ${modelName} …`);
        const probe = await getEngine().probeModel(spec, requestContext);
        if (!probe.ok) {
          await tg('answerCallbackQuery', {
            callback_query_id: cbq.id, show_alert: true,
            text: `${modelName} 实测不通，没有切换：\n${String(probe.error).slice(0, 140)}`,
          }).catch(() => {});
          return true;
        }
        await setModelAndSave(tgt, spec, requestContext, station, modelName);
        const menu = await renderModelMenu(requestContext);
        await tg('editMessageText', {
          chat_id: chatId, message_id: messageId, text: menu.text, reply_markup: menu.reply_markup,
        }).catch(() => {});
        return true;
      }
      if (target === 'group' && key === 'off') {
        await answer('正在关闭群聊分路…');
        await setModelAndSave('group', null, requestContext);
      } else {
        const preset = MODEL_PRESETS[key];
        if (!preset) { await answer(`没有这个站：${key}`, true); return true; }
        // 主模型换站要带前缀（跨站单发）；群聊同理。不带前缀只会打到主链站。
        const spec = `${key}:${target === 'group' ? preset.group : preset.main}`;
        await answer(`正在探活 ${presetLabel(key)} …`);
        const probe = await getEngine().probeModel(spec, requestContext);
        if (!probe.ok) {
          await tg('answerCallbackQuery', {
            callback_query_id: cbq.id, show_alert: true,
            text: `${presetLabel(key)} 实测不通，没有切换：\n${String(probe.error).slice(0, 150)}`,
          }).catch(() => {});
          return true;
        }
        await setModelAndSave(target, spec, requestContext);
      }
      const menu = await renderModelMenu(requestContext);
      await tg('editMessageText', {
        chat_id: chatId, message_id: messageId, text: menu.text, reply_markup: menu.reply_markup,
      }).catch(() => {});
    } catch (error) {
      await tg('answerCallbackQuery', {
        callback_query_id: cbq.id, show_alert: true, text: `切换失败：${diagnosticError(error)}`.slice(0, 190),
      }).catch(() => {});
    }
    return true;
  }

  async function handleModelCommand(rawText, chatId, fromId, isPrivate) {
    if (!isPrivate || !PRIVATE_USERS.has(fromId)) return false;
    const m = String(rawText || '').trim().match(agentCommandPattern(String.raw`(model|group_model)(?:@\w+)?(?:\s+([\s\S]+))?$`));
    if (!m) return false;
    const target = m[1].toLowerCase() === 'group_model' ? 'group' : 'main';
    const arg = String(m[2] || '').trim();
    const requestContext = buildEngineRequestContext({ isGroup: false, chatId, senderId: fromId });

    try {
      if (!arg) {
        // 按钮菜单免去记忆站点名。精确指定渠道时仍可使用带参数的命令。
        const menu = await renderModelMenu(requestContext);
        await tg('sendMessage', {
          chat_id: chatId,
          text: requirePersonaSection('ui').apiModelMenuText(menu.text),
          reply_markup: menu.reply_markup,
        });
        return true;
      }

      if (target === 'group' && /^(off|关闭|关)$/i.test(arg)) {
        await setModelAndSave('group', null, requestContext);
        await sendMessage(chatId, '群聊分路已关闭——群聊回复走主模型链。');
        return true;
      }

      await sendMessage(chatId, `正在探活渠道：${arg} …`);
      const probe = await getEngine().probeModel(arg, requestContext);
      if (!probe.ok) {
        await sendMessage(chatId, `这个渠道实测不通，没有切换。\n错误：${probe.error}`);
        return true;
      }
      await setModelAndSave(target, arg, requestContext);
      await sendMessage(chatId, target === 'group'
        ? `群聊分路已切换到：${arg}（实测通过，立即生效）`
        : `主模型已切换到：${arg}（实测通过，立即生效；主链备选保持不变）`);
      return true;
    } catch (error) {
      await sendMessage(chatId, `渠道操作失败：${diagnosticError(error)}`);
      return true;
    }
  }
  return { handleModelCallback, handleModelCommand };
}

module.exports = { createModelCommands };
