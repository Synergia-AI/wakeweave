// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const {
  collectStrings,
  resolveSemanticState,
} = require('./semantic-state-resolution.js');

class SemanticProjectionReader {
  constructor({ paths, journals, entitiesSnapshot }) {
    this.paths = paths;
    this.journals = journals;
    this.entitiesSnapshot = entitiesSnapshot;
  }

  projection(projectionId) {
    const id = String(projectionId || '');
    if (!id) return null;
    const index = this.journals.projectionLocations();
    const location = index.locations.get(id);
    if (!location) return null;
    const raw = this.journals.readProjectionAt(location, index.signature);
    if (String(raw.projectionId) !== id) throw new Error('projection 索引与日志不一致');
    if (!raw) return null;
    // 与 projectionsForPeriods 保持一致：已有缓存直接复用，冷态仅按引用 ID 流式读取，
    // 不把整份 claims.jsonl / events.jsonl 拖进 _journalIndexes 常驻。
    const patches = this.journals.latestUncached(this.paths.patches, 'patchId');
    const wanted = new Set();
    collectStrings(raw, wanted);
    for (const patch of patches.latest.values()) collectStrings(patch, wanted);
    const events = this.journals.latestUncached(this.paths.events, 'eventId', wanted);
    const wantedClaims = new Set(wanted);
    for (const event of events.latest.values()) collectStrings(event, wantedClaims);
    const claims = this.journals.latestUncached(this.paths.claims, 'claimId', wantedClaims);
    return resolveSemanticState({
      claims: [...claims.latest.values()],
      events: [...events.latest.values()],
      projections: [raw],
      patches: [...patches.latest.values()],
      entities: this.entitiesSnapshot().entities || [],
    }).projections.find((projection) => projection.projectionId === id) || null;
  }

  projectionsForPeriods(periodKeys) {
    const wantedKeys = new Set((periodKeys || []).map(String).filter(Boolean));
    if (!wantedKeys.size) return [];
    const index = this.journals.projectionLocations();
    // 这条路径（lookup_verified_memory）只需要这几个投影引用到的
    // claims/events。没有现成缓存时改为流式逐行读、只留用得到的记录，用完即放，
    // 不再把整份 journal 解析进 _journalIndexes 常驻。结果与整读逐条相同。
    const patches = this.journals.latestUncached(this.paths.patches, 'patchId');
    const targetIds = new Set([...index.locations]
      .filter(([, location]) => wantedKeys.has(location.periodKey))
      .map(([id]) => id));
    for (const patch of patches.latest.values()) {
      if (patch?.targetType === 'projection'
        && wantedKeys.has(String(patch.after?.period?.key || ''))) {
        targetIds.add(String(patch.targetId));
      }
    }
    if (!targetIds.size) return [];
    const raw = [...targetIds].map((id) => {
      const location = index.locations.get(id);
      return location ? this.journals.readProjectionAt(location, index.signature) : null;
    }).filter(Boolean);
    // 只多不少：投影和 patch 里出现过的每个字符串都当作可能的 id。多读进来的记录
    // 不影响这几个投影的判定；patch 指到的 id 都在里面，所以 patch 的「目标存不存在」
    // 和整读时一致。事件读完后再把它们引用的 claim 补进来。
    const wanted = new Set();
    for (const projection of raw) collectStrings(projection, wanted);
    for (const patch of patches.latest.values()) collectStrings(patch, wanted);
    const events = this.journals.latestUncached(this.paths.events, 'eventId', wanted);
    const wantedClaims = new Set(wanted);
    for (const event of events.latest.values()) collectStrings(event, wantedClaims);
    const claims = this.journals.latestUncached(this.paths.claims, 'claimId', wantedClaims);
    return resolveSemanticState({
      claims: [...claims.latest.values()],
      events: [...events.latest.values()],
      projections: raw,
      patches: [...patches.latest.values()],
      entities: this.entitiesSnapshot().entities || [],
    }).projections.filter((projection) => wantedKeys.has(String(projection.period?.key || '')));
  }

  projectionsForPeriod(periodKey) {
    return this.projectionsForPeriods([periodKey]);
  }
}

module.exports = {
  SemanticProjectionReader,
};
