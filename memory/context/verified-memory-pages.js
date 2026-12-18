// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fsyncDirectoryFor } = require('../../core/history/conversation-history.js');

function pageIdentity(args = {}) {
  return {
    period: String(args.period || '').trim(),
    limit: Math.max(1, Math.min(200, Math.trunc(Number(args.limit) || 80))),
    offset: Math.max(0, Math.trunc(Number(args.offset) || 0)),
  };
}

function sourceVersion(semantic) {
  const paths = [semantic?.queueFile, ...['claims', 'events', 'projections', 'patches', 'entities']
    .map(key => semantic?.store?.paths?.[key])].filter(Boolean);
  if (!paths.length) return null;
  return paths.map(file => {
    try { const stat = fs.statSync(file, { bigint: true });
      return [String(stat.dev), String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)];
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  });
}

function lookupPage({ semantic, role, verifyOnFold, resultDir, enqueue }, args = {}) {
  if (!semantic?.enabled?.()) return { error: '可核验记忆当前未启用' };
  if (role === 'worker') return semantic.lookupVerified(args);
  const identity = pageIdentity(args);
  const { period, limit, offset } = identity;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(period)) {
    return { error: 'period 需要形如 2026-08-24 的日期（日投影用当天，周投影用那周的周一）' };
  }
  const resultFile = resultDir
    ? path.join(resultDir, `${period}-${offset}-${limit}.json`) : null;
  let result = null;
  if (resultFile) {
    try {
      const cached = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
      // 已完成的空查询也是有效缓存。只认 found=true 会重复排同一单，并使用户一直看到待整理。
      if (cached.period === period && cached.limit === limit && cached.offset === offset
          && typeof cached.found === 'boolean' && cached.cacheVersion === 1
          && JSON.stringify(cached.sourceVersion) === JSON.stringify(sourceVersion(semantic))) result = cached;
    } catch (_) {}
  }
  // 折叠不做核验时，此工具只读，不为缺失结果启动核验任务，
  // 那天还有没核验的片段就直说现在不再补，不再一遍遍排单去现场补整理（一问能把后台占几小时、还花钱）。
  if (verifyOnFold === false && result) {
    const pending = Number(result.staleCount || 0) + Number(result.queuedPackets || 0);
    const rest = pending > 0 ? `这一天还有 ${pending} 个片段没核验过，现在不再现场补。` : '';
    if (result.found === true) return rest ? { ...result, staleNote: rest } : result;
    return { ...result, note: `${result.note || `没有 ${period} 的已核验记录`}。${rest}现在折叠时不再做逐句核验，查不到不代表那天没发生；那天的事在记忆里的日卡、周卡和事件卡里，也可以用 hub_search 查。` };
  }
  if (result?.found === false && !(result.staleCount > 0) && !(result.queuedPackets > 0)) {
    const why = verifyOnFold === false ? '现在折叠时不再做逐句核验，' : '';
    return { ...result, note: `${result.note || `没有 ${period} 的已核验记录`}。${why}查不到不代表那天没发生；那天的事在记忆里的日卡、周卡和事件卡里，也可以用 hub_search 查。` };
  }
  if (result?.found === true && !(result.staleCount > 0)) return result;
  if (result?.found === false) result = null;
  if (!enqueue) return result || { error: 'memory worker queue 未配置' };
  const queued = enqueue({ type: 'lookup-verified', payload: identity });
  if (result) return { ...result, status: 'queued', jobId: queued.jobId,
    staleNote: `这一段还有 ${result.staleCount} 个片段未整理，已排队继续核验。` };
  return { period, found: false, status: 'queued', jobId: queued.jobId,
    note: verifyOnFold === false
      ? `${period} 已交给独立记忆进程去查现有的记录（只查不补整理），过一会儿再查同一日期就有结果。`
      : `${period} 的逐句核验已交给独立记忆进程；当前聊天不会等待或现场扫描大账本。稍后再查同一日期。` };
}

async function processPage({ semantic, role, verifyOnFold, resultDir, refreshSnapshot }, args = {}) {
  if (role !== 'worker') throw new Error('verified lookup 只能由 memory worker 执行');
  const identity = pageIdentity(args);
  let version = sourceVersion(semantic);
  let result = semantic.lookupVerified(identity);
  // 折叠不核验时只读，不调 maintainOne 去现场抽取、核验（不花钱、不占后台），也不为一次查询重写记忆快照。
  const readOnly = verifyOnFold === false;
  if (!readOnly && (result.queuedPackets > 0 || result.staleCount > 0)) {
    for (let step = 0; step < 64; step += 1) {
      const maintained = await semantic.maintainOne();
      if (!['generated', 'completed', 'partial-review-queued', 'needs-human-review'].includes(maintained?.status)) break;
      result = semantic.lookupVerified(identity);
      if (!(result.queuedPackets > 0 || result.staleCount > 0)) break;
    }
    version = sourceVersion(semantic);
    result = semantic.lookupVerified(identity);
  }
  const after = sourceVersion(semantic);
  if (resultDir && JSON.stringify(version) === JSON.stringify(after)) {
    fs.mkdirSync(resultDir, { recursive: true, mode: 0o700 });
    const file = path.join(resultDir, `${identity.period}-${identity.offset}-${identity.limit}.json`);
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify({ ...result, ...identity, cacheVersion: 1, sourceVersion: after, generatedAt: new Date().toISOString() }), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
    fsyncDirectoryFor(file);
  }
  if (!readOnly) refreshSnapshot();
  return result;
}

module.exports = { pageIdentity, sourceVersion, lookupPage, processPage };
