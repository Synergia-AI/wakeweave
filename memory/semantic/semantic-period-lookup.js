// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { latestBy, uniqueSupportedSentences } = require('./semantic-projection-readout.js');

function lookupVerifiedPeriod({ store, verifyPolicy, pendingCount, requestPeriod }, { period = '', limit = 80, offset = 0 } = {}) {
  const key = String(period || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) {
    return { error: 'period 需要形如 2026-08-24 的日期（日投影用当天，周投影用那周的周一）' };
  }
  const boundedLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 80)));
  const boundedOffset = Math.max(0, Math.trunc(Number(offset) || 0));
  const matched = store.projectionsForPeriod(key).filter((projection) => (
    projection.status === 'accepted'
    && projection.stale !== true
    && ['day', 'week'].includes(projection.projectionType)
    && String(projection.period?.key || '') === key
  ));
  // 按需模式发现缺失时，排该时段的整理任务，避免把尚未核验误报为没有记录。
  // 平时不预验，被问到才验——这正是「按需」两个字落地的地方。
  const pendingHere = verifyPolicy === 'on-demand'
    ? pendingCount(key)
    : 0;
  if (!matched.length) {
    if (verifyPolicy === 'on-demand' && pendingHere > 0) {
      requestPeriod(key);
      return {
        period: key,
        found: false,
        verifyPolicy: 'on-demand',
        queuedPackets: pendingHere,
        note: `${key} 还没整理过，已经开始整理这一段（${pendingHere} 个片段排队中）。`
          + '整理要跑抽取和核验，需要一点时间，不会打断当前对话；'
          + '过一会儿用同一个日期再问一次就能拿到内容。',
      };
    }
    return { period: key, found: false, note: `没有 ${key} 的已核验投影（日投影用当天日期，周投影用那周周一）` };
  }
  const latestByType = latestBy(matched, (projection) => projection.projectionType);
  const out = [];
  let total = 0;
  for (const projection of latestByType) {
    const sentences = uniqueSupportedSentences(projection).map((item) => item.text);
    const localStart = Math.max(0, boundedOffset - total);
    const localEnd = Math.max(0, boundedOffset + boundedLimit - total);
    total += sentences.length;
    out.push({
      projectionType: projection.projectionType,
      periodKey: projection.period?.key || key,
      title: projection.title || null,
      totalSentences: sentences.length,
      sentences: sentences.slice(localStart, localEnd),
    });
  }
  if (pendingHere > 0) requestPeriod(key);
  return {
    period: key,
    found: true,
    totalSentences: total,
    offset: boundedOffset,
    limit: boundedLimit,
    hasMore: total > boundedOffset + boundedLimit,
    projections: out,
    // 这一段后来又有新对话还没整理进投影时如实说明，别让人以为看到的就是全部。
    ...(pendingHere > 0 ? {
      staleCount: pendingHere,
      staleNote: `这一段还有 ${pendingHere} 个片段没整理进来，已经开始补，稍后再问会更全。`,
    } : {}),
  };
}

module.exports = { lookupVerifiedPeriod };
