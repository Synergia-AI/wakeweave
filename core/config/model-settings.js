// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { runtimeName } = require('../contracts/runtime-identity.cjs');

// 保留主模型、站点链和站内预设的既有写入规则。
// 兼容输入：已部署配置用旧站键标识主模型和链首，保存时仍写回各站原有的模型字段。
function applyModelToConfig(parsed, target, model) {
  if (target === 'group') {
    parsed.groupModel = model || null;
  } else {
    // 主模型写成 "站:模型" 时代表换主链链头。内存态已经重排了
    // this.providers，配置这边必须同步重排 providerFailoverOrder + primaryProvider，
    // 否则重启一次就悄悄换回旧站——按钮点了像生效了，实际只活到下次重启。
    const cross = String(model || '').match(/^([A-Za-z][\w-]*)\s*:\s*(.+)$/);
    const stationKey = cross && parsed.modelPresets?.[cross[1].toLowerCase()] ? cross[1].toLowerCase() : null;
    if (stationKey) {
      const bareModel = cross[2].trim();
      parsed.primaryProvider = stationKey;
      parsed.model = stationKey === 'newapi' ? bareModel : parsed.model;
      // 各站主模型分别存在各自的键里，链上每环才用得对名字
      if (stationKey === runtimeName('chatStationC')) parsed[runtimeName('chatStationCModelField')] = bareModel;
      else if (stationKey === 'kongbeiqie') parsed.kongbeiqieModel = bareModel;
      else parsed.model = bareModel;
      if (Array.isArray(parsed.privateModelChain) && parsed.privateModelChain.length) {
        const routePattern = /^([A-Za-z][\w-]*)\s*:\s*(.+)$/;
        const nextRoute = `${stationKey}:${bareModel}`;
        const replaceAt = parsed.privateModelChain.findIndex((spec) => {
          const match = String(spec || '').match(routePattern);
          return match && match[1].toLowerCase() === stationKey;
        });
        if (replaceAt < 0) parsed.privateModelChain.unshift(nextRoute);
        else {
          parsed.privateModelChain[replaceAt] = nextRoute;
          parsed.privateModelChain.unshift(parsed.privateModelChain.splice(replaceAt, 1)[0]);
        }
      }
      if (Array.isArray(parsed.providerFailoverOrder)) {
        parsed.providerFailoverOrder = [
          stationKey,
          ...parsed.providerFailoverOrder.filter((n) => String(n).toLowerCase() !== stationKey),
        ];
      }
    } else {
      if (Array.isArray(parsed.privateModelChain) && parsed.privateModelChain.length) {
        const head = String(parsed.privateModelChain[0] || '').match(/^([A-Za-z][\w-]*)\s*:\s*(.+)$/);
        if (head) {
          const stationKey = head[1].toLowerCase();
          parsed.privateModelChain[0] = `${stationKey}:${model}`;
          if (stationKey === runtimeName('chatStationC')) parsed[runtimeName('chatStationCModelField')] = model;
          else if (stationKey === 'kongbeiqie') parsed.kongbeiqieModel = model;
          else parsed.model = model;
        } else parsed.model = model;
      } else parsed.model = model;
      if (Array.isArray(parsed.modelChain) && parsed.modelChain.length) parsed.modelChain[0] = model;
    }
    // 同站第一档前移后，链尾可能已有完全相同的站点和模型。启动校验会拒绝重复项，因此保留靠前的一项并去掉后面的重复项。
    if (Array.isArray(parsed.privateModelChain)) {
      const seen = new Set();
      parsed.privateModelChain = parsed.privateModelChain.filter((spec) => {
        const match = String(spec || '').match(/^([A-Za-z][\w-]*)\s*:\s*(.+)$/);
        const key = match ? `${match[1].toLowerCase()}\0${match[2].trim()}` : String(spec || '').trim();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
  }
}

function applyPresetToConfig(parsed, station, target, model) {
  if (typeof station !== 'string' || !Object.hasOwn(parsed.modelPresets || {}, station)
      || !parsed.modelPresets[station]) return false;
  parsed.modelPresets[station][target === 'group' ? 'group' : 'main'] = model;
  return true;
}

function persistModelSettings(store, target, model, presetStation) {
  return store.update((config) => {
    applyModelToConfig(config, target, model);
    const bareModel = typeof presetStation === 'string' && typeof model === 'string'
      && model.startsWith(presetStation + ':') ? model.slice(presetStation.length + 1) : null;
    return { presetSaved: !!bareModel && applyPresetToConfig(config, presetStation, target, bareModel) };
  }, { newline: typeof presetStation === 'string' });
}

function persistSelectedModel(store, log, target, model, presetStation) {
  try {
    return persistModelSettings(store, target, model, presetStation);
  } catch (error) {
    log(`[model-cmd] config.json 持久化失败（内存态已生效，重启前记得手动改）：${error.code || '写入失败'}`);
    return { presetSaved: false };
  }
}

// 三链写入复用原有主站与旧字段切换规则，显式链的顺序由调用方保存。
function applyChainMainToConfig(config, station, model) {
  applyModelToConfig(config, 'main', station + ':' + model);
  const field = station === 'openrouter' ? 'openRouterModel' : station + 'Model';
  if (['googleModel', 'openRouterModel', 'commandcodeModel', 'zhipuModel',
    'opencodeModel', 'siliconflowModel'].includes(field)) config[field] = model;
}

module.exports = { applyChainMainToConfig, applyPresetToConfig, persistModelSettings, persistSelectedModel };
