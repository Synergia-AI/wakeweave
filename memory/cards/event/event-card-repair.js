// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { verifyCardQuotes, verifyCardQuoteRefs } = require('./transcript-quote-source.js');
const QUOTES = /「([^」]+)」|『([^』]+)』|“([^”]+)”|"([^"\n]+)"/g;

function badReferenceLines(text, turns, options) {
  const header = '**关键原话**';
  const start = text.indexOf(header);
  if (start < 0) return [];
  const result = [];
  let offset = start + header.length;
  for (const line of text.slice(offset).split('\n')) {
    if (/^\s*[-*]\s+/.test(line)
      && !verifyCardQuoteRefs(`${header}\n${line}`, turns, options).ok) {
      result.push({ start: offset, end: offset + line.length, original: line, kind: 'reference' });
    }
    offset += line.length + 1;
  }
  return result;
}

function repairTargets(text, turns, options = {}) {
  const targets = badReferenceLines(text, turns, options);
  for (const match of text.matchAll(QUOTES)) {
    if (!verifyCardQuotes(match[0], turns).ok
      && !targets.some((target) => match.index >= target.start && match.index < target.end)) {
      targets.push({ start: match.index, end: match.index + match[0].length,
        original: match[0], kind: 'quote' });
    }
  }
  return targets.sort((a, b) => a.start - b.start).map((target, index) => ({ ...target, id: `fix-${index}` }));
}

function replaceTargets(text, replacements) {
  for (const target of [...replacements].sort((a, b) => b.start - a.start)) {
    text = text.slice(0, target.start) + target.replacement + text.slice(target.end);
  }
  return text;
}

function applyPatches(text, targets, value) {
  if (!Array.isArray(value?.patches)) return { text, partial: false };
  const replacements = [];
  let partial = false;
  for (const target of targets) {
    const candidates = value.patches.filter((patch) => patch?.id === target.id);
    if (candidates.length !== 1) continue;
    const replacement = candidates[0].replacement;
    // A patch owns one existing quotation/entry, never adjacent prose or headings.
    if (typeof replacement !== 'string' || /[\r\n]/.test(replacement)
      || text.slice(target.start, target.end) !== target.original) continue;
    replacements.push({ ...target, replacement });
    if (!/[「『“"]/.test(replacement)
      || (target.kind === 'reference' && !/^\s*[-*]\s+/.test(replacement))) partial = true;
  }
  return { text: replaceTargets(text, replacements), partial };
}

function downgradeUnverified(text, turns, options = {}) {
  let partial = !verifyCardQuoteRefs(text, turns, options).ok || !verifyCardQuotes(text, turns).ok;
  // Delete only failed quote-evidence entries; keep all surrounding narration.
  text = replaceTargets(text, badReferenceLines(text, turns, options)
    .map((target) => ({ ...target, replacement: '' })));
  // Peeling an outer quote can expose an inner quote, so repeat while shrinking.
  while (true) {
    const previous = text;
    text = text.replace(QUOTES, (full) => verifyCardQuotes(full, turns).ok ? full : full.slice(1, -1));
    if (text === previous) break;
    partial = true;
  }
  return { text, partial };
}

module.exports = { repairTargets, applyPatches, downgradeUnverified };
