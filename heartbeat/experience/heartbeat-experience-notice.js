// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');
// 将角色主动调整的心跳状态随回复通过桥通知用户，让变动可见。显式关闭时不推。
//
// 他在聊天里调用 record_heartbeat_experience 记下的那份账（经历、九维变化、念头），等这一轮的回复
// 送达后，桥另发一条到人类私聊：标题一行露在外面，账本身收进 Telegram 可折叠引用块。只读展示，不改账；
// 发不出去只记日志，不重试、不影响正常回复。按 turnId 去重，重放不重发。
const fs = require('node:fs');

const DRIVE_NAMES = Object.freeze({ attachment: '依归', curiosity: '探微', expression: '倾吐', duty: '恪守', roam: '巡弋',
  craft: '筑构', libido: '驱动力', stress: '负压', fatigue: '倦意' });
const MAX_BODY = 3500;

const esc = text => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const driveName = key => DRIVE_NAMES[key] || String(key);
const signed = value => (Number(value) > 0 ? `+${Number(value)}` : String(Number(value)));

function experienceLines(actions) {
  const lines = [];
  if (actions?.experience?.text) lines.push(`经历：${actions.experience.text}`);
  const metrics = Object.entries(actions?.experience?.metrics || {});
  if (metrics.length) lines.push(`当时：${metrics.map(([key, value]) => `${driveName(key)} ${value}`).join('、')}`);
  for (const change of actions?.stateDelta || []) {
    if (!change || !Number.isFinite(Number(change.delta))) continue;
    lines.push(`${driveName(change.drive)} ${signed(change.delta)}：${change.reason || '（没写原因）'}${change.fact ? `（依据：${change.fact}）` : ''}`);
  }
  for (const thought of actions?.thoughtTouches || []) if (thought?.text) lines.push(`念头：${thought.text}`);
  // 他了结的念头原来不显示，只了结了一件事的那一轮折叠私信整条不发。
  const settled = (Array.isArray(actions?.settleThoughts) ? actions.settleThoughts : []).filter(name => typeof name === 'string' && name.trim());
  if (settled.length) lines.push(`了结：${settled.join('、')}`);
  return lines;
}

// 返回 Telegram HTML（parse_mode=HTML）；没有可读内容返回 null。
function formatExperienceNotice(actions, where, redact = text => text) {
  const lines = experienceLines(actions).map(line => redact(line));
  if (!lines.length) return null;
  let body = lines.join('\n');
  if (body.length > MAX_BODY) body = `${body.slice(0, MAX_BODY)}…（太长，后面略）`;
  return requirePersonaSection('ui').heartbeatExperienceNotice(requirePersonaSection('names'), esc(where), esc(body));
}

function createExperienceNotifier({ file, send, log = () => {}, keep = 300 }) {
  let sent = [];
  try { sent = JSON.parse(fs.readFileSync(file, 'utf8')); if (!Array.isArray(sent)) sent = []; } catch (_) { sent = []; }
  const remember = turnId => {
    sent = [...sent.filter(id => id !== turnId), turnId].slice(-keep);
    try {
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(sent), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (error) { log(`[experience-notice] 去重记录写不进去：${diagnosticError(error)}`); }
  };
  return async function notify(plan, where, redact) {
    const actions = plan?.heartbeatExperience;
    const turnId = plan?.turnId;
    if (!actions || typeof turnId !== 'string' || sent.includes(turnId)) return false;
    const html = formatExperienceNotice(actions, where, redact);
    if (!html) return false;
    remember(turnId);  // 先记再发：宁可漏一条展示，也不重复刷人类私聊
    try { await send(html); return true; }
    catch (error) { log(`[experience-notice] 心跳账没发出去（只是展示，不影响回复）：${diagnosticError(error)}`); return false; }
  };
}

module.exports = { formatExperienceNotice, createExperienceNotifier, experienceLines, DEFAULT_FILE_NAME: '.experience-notice-sent.json' };
