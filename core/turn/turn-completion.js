// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { mergeOutputRoutes } = require('./turn-publication-meta.js');

const MAX_CONTINUATION_ATTEMPTS = 3;
const MAX_OUTPUT_CHARS = 60_000;
// 末行 ♡ 是私聊正文的完整性凭证，不只是“长文装饰”。旧阈值 1200 会让
// 703 字的真实假-stop 截断直接提交。只豁免真正的一两句短答；进入实质段落后
// 就必须验完整，不依赖上游是否诚实报告 finish_reason=length。
const DM_COMPLETION_MARKER_MIN_CHARS = 300;
const DM_MARKER_CONTINUATION_MAX_TOKENS = 3000;
// 上游错误报告 stop 时，正文仍可能停在词语中间。最后一个字是汉字、字母、数字，或者逗号、顿号、冒号、左括号这类，
// 当作没写完；停在句号、问号、感叹号、省略号、右括号引号、表情这类完整收尾上，才认为是一句完整的话。
function looksLikeCompleteEnding(text) {
  const tail = Array.from(String(text || '').replace(/\s+$/u, ''));
  if (!tail.length) return false;
  return !/[\p{L}\p{N}，、：；,:;（(《〈「『“‘\-—]/u.test(tail.at(-1));
}

// outputGuard（core/contracts/output-guard.js）：♡ 完整性凭证和续写拼接的规矩归 safety，由入口注入。
async function stabilizeTurnCompletion(messages, initialCandidate, context, { review, request, log, outputGuard }) {
  const state = {
    changed: false,
    safetyRerolls: 0,
    continuationAttempts: 0,
    completionMarkerContinuations: 0,
  };
  let candidate = await review(
    messages,
    initialCandidate,
    context,
    state,
    'initial',
  );
  let text = candidate.text;
  let finishReason = candidate.finishReason;
  let outputRoutes = mergeOutputRoutes(candidate.outputRoutes || []);

  // 生产渠道并不总能诚实报告截断： 连续两条私聊都在词语中间结束，
  // 原始 transcript 里已经是半截，但 provider 仍返回 finish_reason=stop。私聊长
  // 回复的末行 ♡ 因此不再只是观察指标，而是独立于 provider 状态的提交凭证。
  // 短回复保持原行为，群聊也完全不受此约束。
  const missingDmCompletionMarker = () => context.trustZone === 'dm'
    && text.length >= DM_COMPLETION_MARKER_MIN_CHARS
    && !outputGuard.hasCompletionMarker(text);
  // 缺结束标记就无限依赖续写，会在续写没增加文字或多次缺标记时丢掉整条可用回复。
  // 现在：模型自己报 stop、结尾又是一句完整的话，缺 ♡ 只记一笔照发；续写用完或没长新字，发已经拼好的正文。
  // 真被截断（finish_reason=length）照旧严格，那是这条规则本来要防的。
  const markerOnlyCaution = (why) => {
    log(`[candidate] 长私聊缺 ♡，${why}，照发 chars=${text.length} attempts=${state.continuationAttempts}`);
    state.completionMarkerAccepted = why;
  };
  if (finishReason === 'stop' && missingDmCompletionMarker() && looksLikeCompleteEnding(text)) {
    markerOnlyCaution('模型报 stop 且结尾是完整的句子');
  }

  while (finishReason === 'length' || (missingDmCompletionMarker() && !state.completionMarkerAccepted)) {
    const continuationReason = finishReason === 'length'
      ? 'finish_reason=length'
      : 'dm_completion_marker_missing';
    if (continuationReason === 'dm_completion_marker_missing'
        && (state.continuationAttempts >= MAX_CONTINUATION_ATTEMPTS || text.length >= MAX_OUTPUT_CHARS)) {
      markerOnlyCaution('续写用完了');
      break;
    }
    if (state.continuationAttempts >= MAX_CONTINUATION_ATTEMPTS || text.length >= MAX_OUTPUT_CHARS) {
      const error = new Error(
        `回复完整性仍无法确认（${continuationReason}），已在 ${state.continuationAttempts} 次续写后停止，未提交半截正文`,
      );
      error.code = 'MODEL_TRUNCATION_UNRESOLVED';
      error.manualRetryOnly = Boolean(initialCandidate.toolSideEffects);
      throw error;
    }
    state.continuationAttempts += 1;
    if (continuationReason === 'dm_completion_marker_missing') {
      state.completionMarkerContinuations += 1;
    }
    state.changed = true;
    log(
      `[candidate] continuation attempt=${state.continuationAttempts}/${MAX_CONTINUATION_ATTEMPTS} `
      + `reason=${continuationReason} chars_before=${text.length}`,
    );
    const continuationMessages = [
      ...messages.map((message) => ({ ...message })),
      { role: 'assistant', content: text },
      {
        role: 'user',
        content: continuationReason === 'finish_reason=length'
          ? '【续写控制·不持久化】上一段因输出长度上限中断。'
            + '从最后一个未完成的句子之后无缝继续，不要重写开头，不要解释续写机制；'
            + '只在真正完整结束后按原本格式收尾。'
          : '【完整性续写控制·不持久化】渠道把上一段标成 stop，但这是一条长私聊，'
            + '且没有约定的完整结束标记“♡”，因此不能确认正文完整。检查上一段末尾：'
            + '若确实被中途截断，从最后一个未完成的词语或句子之后无缝继续，不要重复、'
            + '改写或总结前文；若正文其实已经完整，只输出一行“♡”。续写正文时，'
            + '真正完成后也必须在全文最后单独输出一行“♡”。不要解释本控制消息。',
      },
    ];
    let next = await request(continuationMessages, null, [], {
      ...context,
      usagePurpose: 'continuation',
      continuationAttempt: state.continuationAttempts,
      // 补 ♡ 那一问只该补收尾，不该重写一整篇；思考型模型先花预算在思考上，压太低会回空，所以给 3000。
      ...(continuationReason === 'dm_completion_marker_missing' ? { maxOutputTokens: DM_MARKER_CONTINUATION_MAX_TOKENS } : {}),
    });
    next = await review(
      continuationMessages,
      next,
      context,
      state,
      `continuation-${state.continuationAttempts}`,
    );
    outputRoutes = mergeOutputRoutes(outputRoutes, next.outputRoutes || []);
    const merged = outputGuard.mergeContinuation(text, next.text);
    // 合并后一个字符都没长 = 这一轮续写没有带来任何新内容（整段被重叠去重
    // 吃掉，或模型只是复述）。继续循环只会重复烧模型调用到耗尽，且最终报出
    // 的“次数用尽”掩盖了真实原因，排障时看不出是模型无话可续。
    if (merged.length <= text.length && continuationReason === 'dm_completion_marker_missing') {
      markerOnlyCaution('续写没长出新内容');
      break;
    }
    if (merged.length <= text.length) {
      const error = new Error(
        `续写未产生新内容（${continuationReason}），已在第 ${state.continuationAttempts} 次续写后停止，未提交半截正文`,
      );
      error.code = 'MODEL_CONTINUATION_NO_PROGRESS';
      error.manualRetryOnly = Boolean(initialCandidate.toolSideEffects);
      throw error;
    }
    text = merged;
    if (text.length > MAX_OUTPUT_CHARS) {
      const error = new Error(`续写后总长度超过 ${MAX_OUTPUT_CHARS} 字符，未提交超限候选`);
      error.code = 'MODEL_OUTPUT_TOO_LONG';
      error.manualRetryOnly = Boolean(initialCandidate.toolSideEffects);
      throw error;
    }
    finishReason = next.finishReason;
    if (finishReason === 'stop' && missingDmCompletionMarker() && looksLikeCompleteEnding(text)) {
      markerOnlyCaution('续写后模型报 stop 且结尾是完整的句子');
    }
  }

  return {
    ...candidate,
    text,
    finishReason,
    changed: state.changed,
    safetyRerolls: state.safetyRerolls,
    continuationAttempts: state.continuationAttempts,
    completionMarkerContinuations: state.completionMarkerContinuations,
    completionMarkerAccepted: state.completionMarkerAccepted || null,
    outputRoutes,
  };
}

module.exports = { stabilizeTurnCompletion, DM_COMPLETION_MARKER_MIN_CHARS };
