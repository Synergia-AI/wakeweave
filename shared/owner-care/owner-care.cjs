// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { environmentValue } = require('../../core/config/deployment-environment.cjs');
// 用户身体不适时：所有实例共用一份判断。
// 词表、持续时间、内部群和用户指定的资料由同一共享目录提供。
// 谁先收到表示不适或发火的话，谁就把自己那份状态往后推；大家读全部状态，任何一份没过期就算用户仍处于该状态。
// 失败姿态：读不到配置、写不了状态，一律当作没事，绝不拦用户说话，也绝不拦其他实例回复用户。

const fs = require('fs');
const path = require('path');
const os = require('os');

const { installedDeployProfile } = require('../../core/contracts/deploy-profile.js');

function carePaths() {
  const paths = installedDeployProfile()?.paths;
  return paths ? [paths.ownerCareDir, path.join(os.homedir(), paths.ownerCareHomeRelative)] : [];
}

function baseDir() {
  if (environmentValue('OWNER_CARE_DIR')) return environmentValue('OWNER_CARE_DIR');
  for (const dir of carePaths()) {
    if (fs.existsSync(path.join(dir, 'config.json'))) return dir;
  }
  return null;
}

let configCache = { file: null, mtimeMs: 0, cfg: null };
let wordsCache = { file: null, mtimeMs: 0, text: '' };

// 空表（或表里的空串）拼出来是 /(?:)/，会匹配每一句话；空表就是什么都不认。
function wordsRe(list) {
  const words = list.filter((w) => typeof w === 'string' && w);
  return words.length ? new RegExp(words.join('|')) : /(?!)/;
}

function loadConfig(dir = baseDir()) {
  if (!dir) return null;
  const file = path.join(dir, 'config.json');
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  if (configCache.file === file && configCache.mtimeMs === st.mtimeMs) return configCache.cfg;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const cfg = {
      ...raw,
      dir,
      hurtRe: wordsRe(raw.hurt),
      heatRe: wordsRe(raw.heat),
      family: new Set((raw.familyChatIds || []).map(String)),
    };
    configCache = { file, mtimeMs: st.mtimeMs, cfg };
    return cfg;
  } catch {
    return null;
  }
}

function classify(text, cfg = loadConfig()) {
  if (!cfg || !text) return null;
  const t = String(text);
  if (cfg.hurtRe.test(t)) return 'hurt';
  if (cfg.heatRe.test(t)) return 'heat';
  return null;
}

function isOwner(userId, cfg = loadConfig()) {
  return !!cfg && String(userId) === String(cfg.ownerUserId);
}

function isFamilyChat(chatId, cfg = loadConfig()) {
  return !!cfg && cfg.family.has(String(chatId));
}

function stateDir(cfg) {
  return environmentValue('OWNER_CARE_STATE_DIR') || path.join(cfg.dir, 'state');
}

function readStates(cfg) {
  const dir = stateDir(cfg);
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const name of names) {
    try { out.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))); } catch {}
  }
  return out;
}

function careState({ now = Date.now(), cfg = loadConfig() } = {}) {
  if (!cfg) return { active: false };
  const live = readStates(cfg).filter((s) => Number(s.until) > now);
  if (!live.length) return { active: false };
  const since = Math.min(...live.map((s) => Number(s.since) || now));
  const until = Math.max(...live.map((s) => Number(s.until)));
  return { active: true, since, until, episode: String(since) };
}

// 只在用户本人发来的消息上调用。认出不适或发火就把这一份状态往后推，返回推完以后的整体状态。
function noteOwnerMessage({ text, member, now = Date.now(), cfg = loadConfig() }) {
  const kind = classify(text, cfg);
  if (!kind || !member) return null;
  const prev = careState({ now, cfg });
  const record = {
    member: String(member),
    kind,
    since: prev.active ? prev.since : now,
    until: now + (Number(cfg.windowMinutes) || 30) * 60000,
    at: now,
  };
  try {
    const dir = stateDir(cfg);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${record.member}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record));
    fs.renameSync(tmp, file);
  } catch {}
  return { kind, ...careState({ now, cfg }) };
}

// 用户处于该状态时，内部群里别的 bot 发的话不再叫醒人。人发的话、用户自己的话照常。
function suppressBotTrigger({ chatId, senderIsBot, now = Date.now(), cfg = loadConfig() }) {
  if (!senderIsBot || !cfg || !isFamilyChat(chatId, cfg)) return false;
  return careState({ now, cfg }).active;
}

function words(cfg = loadConfig()) {
  if (!cfg) return '';
  const file = path.join(cfg.dir, 'words.md');
  let st;
  try { st = fs.statSync(file); } catch { return ''; }
  if (wordsCache.file === file && wordsCache.mtimeMs === st.mtimeMs) return wordsCache.text;
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    wordsCache = { file, mtimeMs: st.mtimeMs, text };
    return text;
  } catch {
    return '';
  }
}

// 整份「人类要的」，外面套好壳。没配置或没正文就给空串。
function careBlock(cfg = loadConfig()) {
  const text = words(cfg);
  if (!cfg || !text) return '';
  return `${cfg.wrapperHead}\n\n${text}\n\n${cfg.wrapperTail}`;
}

function followupLine(cfg = loadConfig()) {
  return (cfg && cfg.followupLine) || '';
}

module.exports = {
  baseDir,
  loadConfig,
  classify,
  isOwner,
  isFamilyChat,
  careState,
  noteOwnerMessage,
  suppressBotTrigger,
  careBlock,
  followupLine,
};
