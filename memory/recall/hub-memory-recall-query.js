// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// Shape recall cues and lexical/semantic search terms independently of transport.

// 群里只有这一轮的触发句带了「想起往事」的信号（或整句就是一个名词）才去搜；
// 私聊照旧每轮都搜，由 Hub auto_recall 的覆盖度门槛去筛。
const RECALL_SIGNALS = [
  /\bremember\b|\blast\s+time\b|\bback\s+then\b|\bbefore\b|\bused\s+to\b|\bago\b/i,
  /\byesterday\b|\blast\s+(?:week|month|year|night)\b|\bthe\s+other\s+day\b/i,
  /\bI\s+(?:feel|felt|miss|love|hate|fear|want|wanted)\b/i,
  /\b(?:sad|happy|angry|tired|afraid|anxious|lonely|excited|worried)\b/i,
  /\byou\s+(?:said|told|promised|mentioned)\b|\bwe\s+(?:talked|discussed|agreed)\b/i,
  /\bdo\s+you\s+remember\b|\brecall\b/i,
  /记得|之前|上次|那时|那次|以前|第一次|最近|当时|那天|那年|那会/,
  /想起来|想起|突然想到|说起|提到|有一次/,
  /累|难过|开心|想你|害怕|迷茫|烦|伤心|生气|焦虑|崩溃|委屈/,
  /你还记|我们的|那个时候|你说过|我说过|我们说|咱们|家人|承诺|纪念日|项目历史/,
  /今天.{0,4}了|刚才|刚刚|昨天|前天|[\d一二两三四五六七八九十几]+[天周月年]前/,
];
const CUE_ONLY_RE = /^[0-9A-Za-z㐀-䶿一-鿿][0-9A-Za-z㐀-䶿一-鿿 ._:/+\-]{1,39}$/;
const NON_RECALL_CUE_RE = new RegExp(
  '^(?:继续|开始|停|修|做|写|读|查|看|测|跑|更新|提交|同步|完成|帮|请|'
  + '你好|您好|在吗|谢谢|哈哈|嗯+|好+|收到|可以|行|怎么样|怎么了|'
  + '晚安$|早安$|抱抱我$|我回来了$|hello$|hi$|hey$|ok$)', 'i');
const CUE_STRIP = '?？!！,，。;；:：\'"“”‘’()（）[]{} ';

function stripChars(text, chars) {
  let start = 0;
  let end = text.length;
  while (start < end && chars.includes(text[start])) start += 1;
  while (end > start && chars.includes(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

// Wire signal v1: same cues as Hub; independent of the existing request gate.
function recallSignal(text) {
  // Fold ASCII only; Unicode lookalikes are not English cue letters.
  const focus = String(text || '').replace(/[A-Z]/g, c => c.toLowerCase());
  if (/记得|记不记得|想起|回忆|那次|那天|那年|那时候|那会|上次|之前|以前|当时|当初|曾经|最早|第一次|从前|(?<![\p{L}\p{N}_])(?:remember|recall|previously|ago)(?![\p{L}\p{N}_])/u.test(focus)) return 'history';
  if (/[？?]|什么|谁|哪|多少|几[年月天次个点]|怎么|为何|为什么|有没有|是不是|[吗呢](?:\n)?$|(?<![\p{L}\p{N}_])(?:what|who|when|where|why|how)(?![\p{L}\p{N}_])/u.test(focus)) return 'question';
  return 'none';
}

function shouldRecall(text) {
  const candidate = String(text || '').trim();
  if (!candidate) return false;
  if (RECALL_SIGNALS.some((re) => re.test(candidate))) return true;
  const cue = stripChars(candidate, CUE_STRIP);
  return CUE_ONLY_RE.test(cue) && !NON_RECALL_CUE_RE.test(cue);
}

const RECALL_BOILERPLATE = [
  '你还记得', '还记得', '我记得', '记不记得', '记得', '想起来', '想起',
  '之前', '上次', '那次', '那时', '当时', '最近', '那个时候', '说过',
  '提到过', '提过', '关于', '相关', '我们的', '我们', '咱们', '一下',
  '这件事', '那件事', '这个项目', '那个项目', '的项目', '项目历史', '历史',
  '的事情', '的事', '什么', '怎么', '了吗', '吗', '呢', '呀', '啊',
];

// 去掉「你还记得…吗」这类套话，让 FTS 搜话题本身（同 prompt_recall.recall_query）。
function stripRecallBoilerplate(text) {
  const query = String(text || '').trim().split(/\s+/).filter(Boolean).join(' ');
  if (!query) return '';
  let cleaned = query;
  for (const phrase of RECALL_BOILERPLATE) cleaned = cleaned.split(phrase).join(' ');
  cleaned = cleaned.replace(
    /\b(?:do you remember|remember|recall|last time|back then|before|previously|you said|you told me|we discussed|about|the|a|an|please|what|when|how)\b/gi,
    ' ',
  );
  cleaned = cleaned.replace(/[?？!！,，。;；:：'"“”‘’()（）\[\]{}]/g, ' ');
  cleaned = cleaned.split(/\s+/).filter(Boolean).join(' ').trim();
  return cleaned || query;
}

const SEMANTIC_EXPANSION_SIGNALS = [
  /\bremember\b|\brecall\b|\blast\s+time\b|\bback\s+then\b/i,
  /\byou\s+(?:said|told|promised|mentioned)\b|\bwe\s+(?:talked|discussed|agreed)\b/i,
  /记得|你还记|你说过|我说过|我们说|想起来|想起|突然想到|说起|提到|有一次/,
];
const SEMANTIC_TEMPORAL_SIGNALS = [
  /\bbefore\b|\byesterday\b|\blast\s+(?:week|month|year|night)\b|\bthe\s+other\s+day\b/i,
  /之前|上次|那时|那次|以前|第一次|最近|当时|那天|那年|那会|刚才|刚刚|昨天|前天|[\d一二两三四五六七八九十几]+[天周月年]前/,
];
const RECALL_QUESTION_RE = /[?？]|\b(?:what|when|where|which|who|how)\b|^\s*(?:did|do|does|was|were|is|are|can|could|would|will)\b|什么|怎么|哪(?:个|一|里|儿)?|谁|几(?:点|次|个|天|周|月|年)?|何时|是否|有没有|吗/i;
function shouldExpandSemantic(original, cleaned, response) {
  const fold = text => String(text || '').toLowerCase().split(/\s+/).filter(Boolean).join(' ');
  const needle = fold(cleaned);
  if (needle && (Array.isArray(response?.items) ? response.items : []).some(item => item?.pool === 'memory'
    && typeof item.content_preview === 'string' && fold(item.content_preview).includes(needle))) return false;
  return SEMANTIC_EXPANSION_SIGNALS.some(re => re.test(original))
    || (RECALL_QUESTION_RE.test(original) && SEMANTIC_TEMPORAL_SIGNALS.some(re => re.test(original)));
}

module.exports = { recallSignal, shouldRecall, stripRecallBoilerplate, shouldExpandSemantic };
