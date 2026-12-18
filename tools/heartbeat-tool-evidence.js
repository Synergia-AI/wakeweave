// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function httpUrl(value) {
  try { return typeof value === 'string' && ['http:', 'https:'].includes(new URL(value).protocol); }
  catch (_) { return false; }
}
// MCP structured evidence must describe the exact text returned to the model.
// Counts refer to source actually retained in this page, not total search hits.
function baoerEvidence(result) {
  const structured = result?.structuredContent, text = result?.content?.[0]?.text;
  const d = structured?.details;
  if (result?.isError === true || typeof text !== 'string' || !text.trim()
      || structured?.text !== text || d?.version !== 1 || !['complete', 'partial'].includes(d.status)) return null;
  let sourceUnits = 0;
  if (['auto', 'matches'].includes(d.mode)) sourceUnits = d.returnedMatches;
  else if (d.mode === 'summary') sourceUnits = d.summaryPreviewsShown;
  else if (d.mode === 'inspect') {
    const sources = Array.isArray(d.inspections) ? d.inspections.map(item => item?.source) : [d.source];
    sourceUnits = sources.reduce((total, source) => total + (Array.isArray(source?.fragments)
      ? source.fragments.filter(f => typeof f?.text === 'string' && f.text.trim() && text.includes(f.text.trim())).length : 0), 0);
  }
  return Number.isSafeInteger(sourceUnits) && sourceUnits > 0
    ? { kind: 'search_memory', mode: d.mode, sourceUnits } : null;
}
const capabilities = {
  search_memory: { satisfies: 'curiosity', predicate: 'returned_baoer_source_page',
    accepts: result => result.heartbeatEvidence?.kind === 'search_memory'
      && ['auto', 'matches', 'summary', 'inspect'].includes(result.heartbeatEvidence.mode)
      && Number.isSafeInteger(result.heartbeatEvidence.sourceUnits) && result.heartbeatEvidence.sourceUnits > 0
      && typeof result.result === 'string' && result.result.trim().length > 0 },
  hub_search: { satisfies: 'curiosity', predicate: 'returned_hub_content_with_record_references',
    accepts: result => result.heartbeatEvidence?.kind === 'hub_search'
      && Array.isArray(result.heartbeatEvidence.memoryRefs) && result.heartbeatEvidence.memoryRefs.length > 0
      && result.heartbeatEvidence.memoryRefs.every(ref => typeof ref?.pool === 'string' && ref.pool.trim()
        && Number.isSafeInteger(ref.id) && ref.id > 0)
      && typeof result.result === 'string' && result.result.trim().length > 0,
    recordIds: result => result.heartbeatEvidence.memoryRefs.map(ref => `${ref.pool}#${ref.id}`) },
  recall_event: { satisfies: 'curiosity', predicate: 'returned_registered_event_content',
    accepts: result => result.heartbeatEvidence?.kind === 'recall_event'
      && Array.isArray(result.heartbeatEvidence.eventIds) && result.heartbeatEvidence.eventIds.length > 0
      && result.heartbeatEvidence.eventIds.every(id => typeof id === 'string' && id.trim())
      && typeof result.result === 'string' && result.result.trim().length > 0,
    recordIds: result => [...result.heartbeatEvidence.eventIds] },
  lookup_verified_memory: { satisfies: 'curiosity', predicate: 'nonempty_returned_verified_sentences',
    accepts: result => result.found === true && Array.isArray(result.projections)
      && result.projections.some(projection => Array.isArray(projection?.sentences)
        && projection.sentences.some(sentence => typeof sentence === 'string' && sentence.trim().length > 0)) },
  web_search: { satisfies: 'curiosity', predicate: 'nonempty_http_search_results',
    accepts: result => typeof result.query === 'string' && result.query.trim().length > 0
      && Array.isArray(result.results) && result.results.length > 0 && result.results.every(item => httpUrl(item?.url)) },
  web_fetch: { satisfies: 'curiosity', predicate: 'nonempty_fetched_http_content',
    accepts: result => httpUrl(result.url) && typeof result.content === 'string' && result.content.trim().length > 0 },
};
function toolEvidence(tool, result) {
  if (!Object.hasOwn(capabilities, tool)) return null;
  const capability = capabilities[tool];
  const completed = result !== null && typeof result === 'object' && !Array.isArray(result)
    && !Object.hasOwn(result, 'error') && result.dryRun !== true && result.dry_run !== true
    && !['queued', 'prepared', 'failed', 'blocked', 'delivery_unknown'].includes(result.status)
    && capability.accepts(result);
  return { schemaVersion: 1, tool, satisfies: capability.satisfies, predicate: capability.predicate, completed: Boolean(completed),
    ...(completed && capability.recordIds ? { recordIds: capability.recordIds(result) } : {}) };
}
module.exports = { toolEvidence, capabilities, baoerEvidence };
