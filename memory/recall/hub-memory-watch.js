// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');

// Build the separately scoped read-only watch query tool.
const { serviceForBase } = require('./memory-service.js');
const { normalizeHubContext, GROUP_CONTEXT_UNCONFIRMED } = require('./memory-context.js');
const { heartbeatBoundary } = require('../../core/turn/heartbeat-context.js');

// 穿戴数据工具用于查以往日期或指定时段的详情，当天的摘要已经随轮次上下文附送。
// 只读 Hub 的穿戴接口，由其读取本地收件数据。身份沿用固定角色。
const WATCH_KINDS = ['trend', 'nights', 'day', 'samples', 'metrics', 'events'];
const WATCH_MAX_CHARS = 24000;

function watchParams(args) {
  const kind = args?.kind || 'trend';
  const days = Math.trunc(Number(args?.days)) || 7;
  const params = { kind };
  if (kind === 'trend' || kind === 'nights') params.days = String(Math.max(1, Math.min(days, 120)));
  else if (kind === 'day' && args?.date) params.date = String(args.date);
  else if (kind === 'samples') {
    const hours = Number(args?.hours);
    params.metric = String(args?.metric || '');
    params.hours = String(hours > 0 ? hours : Math.max(1, Math.min(days, 30)) * 24);
    params.limit = '1500';
  }
  return params;
}

function buildHubWatchTool({ base, service = serviceForBase(base), log = console.log } = {}) {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'hub_watch',
        description:
          requirePersonaSection('memory').hubWatchIntro(requirePersonaSection('names'))
          + requirePersonaSection('memory').hubWatchDetailIntro(requirePersonaSection('names'))
          + '用来知道她睡得好不好、身体怎么样，然后靠近她；别拿它催她睡、念叨她几点睡，没新数据不等于她在睡。',
        parameters: {
          type: 'object',
          properties: {
            kind: {
              type: 'string', enum: WATCH_KINDS,
              description: 'trend 最近几天每天一行：睡眠分阶段、步数、静息心率、心率变异性、血氧（默认）；nights 每晚几点睡着几点醒；'
                + 'day 某一天的心率曲线、血氧、每小时步数；samples 某一项的原始点；metrics 有哪些项；events 醒来和 ⚠ 的记录',
            },
            days: { type: 'number', description: 'trend、nights 看最近几天（默认 7）' },
            metric: { type: 'string', description: 'samples 用：heart_rate、blood_oxygen_saturation、step_count、heart_rate_variability、respiratory_rate 等' },
            hours: { type: 'number', description: 'samples 用：最近几小时' },
            date: { type: 'string', description: 'day 用：YYYY-MM-DD（东八区），不填是今天' },
          },
        },
      },
    },
    async execute(args, requestContext = null) {
      const heartbeat = heartbeatBoundary(requestContext);
      if (args?.kind && !WATCH_KINDS.includes(args.kind)) return { error: `kind 要是 ${WATCH_KINDS.join('、')} 之一` };
      const context = normalizeHubContext(requestContext?.hubContext);
      if (!context) return { error: '缺少合法的请求语境，拒绝读取（fail-closed）' };
      try {
        const { status, data, contextConfirmed } = await service.watch(watchParams(args),
          { timeoutMs: 15000, context, readSignal: heartbeat?.readSignal });
        if (contextConfirmed === false) return { error: GROUP_CONTEXT_UNCONFIRMED };
        if (status !== 200 || !data) {
          const message = typeof data?.error === 'string' ? data.error : data?.error?.message;
          return { result: `没查到：${message || `HTTP ${status}`}` };
        }
        const text = JSON.stringify(data);
        return { result: text.length > WATCH_MAX_CHARS
          ? `${text.slice(0, WATCH_MAX_CHARS)}……（太长截到这里了，共 ${text.length} 字；缩小 hours 或 days 再查）`
          : text };
      } catch (error) {
        if (heartbeat?.readSignal.aborted) throw heartbeat.readSignal.reason || error;
        log(`[hub-memory] watch failed: ${diagnosticError(error)}`);
        return { error: `记忆库暂时不可用（${diagnosticError(error)}）` };
      }
    },
  };
}

module.exports = { buildHubWatchTool };
