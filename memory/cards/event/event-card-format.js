// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { createHash } = require('node:crypto');

const CARD_SCHEMA_VERSION = 2;

function slugify(title) {
  return String(title || '')
    .replace(/[\s　]/g, '')
    .replace(/[\\/:*?"<>|.,;'`~!@#$%^&()\[\]{}—–【】《》「」『』。，？！：；]/g, '')
    .slice(0, 24) || '未命名事件';
}

// 从卡正文里取「摘要」节（检索层）。取不到就退回正文首段——宁可拿一段真文字，
// 也不让检索层空着；空摘要会让召回的第一层变成一堆窗口碎片。
function extractCardSummary(content) {
  const text = String(content || '');
  const match = text.match(/\*\*摘要\*\*\s*\n+([\s\S]*?)(?=\n\s*\*\*|$)/);
  if (match) return match[1].replace(/\s+/g, ' ').trim().slice(0, 1_200);
  // v1 旧卡没有摘要节：退回第一段**实质叙述**。必须跳过卡头【事件卡｜…】与
  // 也跳过时间、阶段、参与者和背景等字段。否则首段可能只是卡头中间残留的元数据。
  const FIELD_HEAD = /^\s*(\*\*)?(时间或阶段|参与者|背景|经过|结果与意义|目前的落点|仍未解决|关键原话)/;
  const paragraphs = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const narrative = paragraphs.find(
    (p) => !p.startsWith('【') && !FIELD_HEAD.test(p) && p.replace(/\s+/g, '').length >= 40,
  );
  const fallback = narrative
    || paragraphs.find((p) => /^\s*(\*\*)?经过/.test(p))
    || paragraphs.find((p) => !p.startsWith('【'))
    || '';
  return fallback.replace(/\s+/g, ' ').trim().slice(0, 1_200);
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

module.exports = { CARD_SCHEMA_VERSION, slugify, extractCardSummary, sha256 };
