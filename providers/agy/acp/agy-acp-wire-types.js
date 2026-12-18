// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function shortId(id) {
  return String(id || '').slice(0, 8);
}
function contentText(content) {
  if (!content) return '';
  if (Array.isArray(content)) return content.map(contentText).join('');
  if (typeof content === 'string') return content;
  if (content.type === 'text' && typeof content.text === 'string') return content.text;
  return '';
}
function optionValues(option) {
  const out = [];
  const walk = (list) => {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || typeof item !== 'object') continue;
      if (Array.isArray(item.options)) walk(item.options); // 分组形状 {group, name, options:[...]}
      else if (typeof item.value === 'string') out.push(item.value);
    }
  };
  walk(option && option.options);
  return out;
}
function findConfigOption(configOptions, key) {
  return (Array.isArray(configOptions) ? configOptions : [])
    .find((o) => o && (o.category === key || o.id === key)) || null;
}

// 切模型的第二条路：用 session/new 返回的 configOptions。样例里模型选项的值是不带档位的
// （gemini-4-carbon），档位在 thought_level 里；models.availableModels 的 id 是带档位的（gemini-4-carbon-medium）。
// 所以 gemini-4-argon-high → model=gemini-4-argon + thought_level=high。只做规划，不发请求。
function planConfigModelSwitch(configOptions, modelId) {
  const modelOpt = findConfigOption(configOptions, 'model');
  if (!modelOpt || !modelOpt.id) return null;
  const values = optionValues(modelOpt);
  if (values.includes(modelId)) return { model: { configId: modelOpt.id, value: modelId }, level: null };
  const base = values
    .filter((v) => modelId.startsWith(`${v}-`))
    .sort((a, b) => b.length - a.length)[0];
  if (!base) return null;
  return { model: { configId: modelOpt.id, value: base }, level: modelId.slice(base.length + 1) };
}

function pickPermissionOutcome(options, decision) {
  const opts = Array.isArray(options) ? options.filter((o) => o && typeof o.optionId === 'string') : [];
  if (opts.length === 0) return { outcome: 'selected', optionId: decision }; // 样例里两个选项就叫 allow / deny
  const kinds = decision === 'allow' ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  // 永远优先「只这一次」，绝不主动选 always
  const opt = opts.find((o) => o.kind === kinds[0])
    || opts.find((o) => o.optionId === decision)
    || opts.find((o) => o.kind === kinds[1] && decision === 'deny');
  if (opt) return { outcome: 'selected', optionId: opt.optionId };
  return { outcome: 'cancelled' }; // 找不到合适选项：一律按拒绝处理
}

module.exports = {
  shortId, contentText, optionValues, findConfigOption, planConfigModelSwitch, pickPermissionOutcome,
};
