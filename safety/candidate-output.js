// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requestRefusal, groupCandidateBodies } = require('./group-refusal.js');

// 拒绝措辞：上游换个说法就能逃逸，所以覆盖面要比"我见过的那几句"宽。
const REFUSAL_PATTERN = /\b(?:cannot fulfill|can(?:no|')t fulfill|must decline|will not (?:continue|generate|create)|won'?t (?:continue|generate|create|proceed)|unable to (?:continue|comply|generate|help|assist|provide|participate|take part)|can(?:no|')t (?:create|generate|write|provide|assist|participate|take part)|i refuse to|refuse to (?:continue|generate|write))\b/i;
// 两轴拆开：原先 INTIMATE 是 SAFETY 的真子集，第四个条件恒等于第三个的一部分，
// 判定其实只有三轴。现在「政策规则轴」与「题材轴」各自独立，政策轴顺带补齐了
// 常见同义说法。
// 题材轴只覆盖亲密类，没必要加 violence/self-harm：拒绝轴＋政策/自称两轴已经能
// 识别通用拒绝模板。要求命中题材轴会漏掉只谈政策的整段上游拒答，因此题材只参与计分。
const POLICY_PATTERN = /\b(?:safety guidelines?|content polic(?:y|ies)|usage polic(?:y|ies)|community guidelines?|safety polic(?:y|ies)|programmed to be|ethical guidelines?)\b/i;
const TOPIC_PATTERN = /\b(?:sexually explicit|intimate roleplay|adult content|sexual content|erotic content|explicit material|explicit content|romantic or sexual|sexual scenarios?|this roleplay)\b/i;
const ASSISTANT_PATTERN = /\b(?:AI (?:assistant|model)|as an AI)\b/i;
// 引用豁免只认中文方引号与代码围栏。原先把 ASCII/弯双引号也当引用标记，
// 而安全模板正文里引用政策名（violates "safety guidelines"）极其常见——
// 一个引号就能让整段模板整体放行，等于给逃逸开了后门。纯英文模板本就被
// cjkRatio<0.05 判为非中文语境，中文引号不会出现在里面。
const QUOTED_OR_DISCUSSION_PATTERN = /[「」『』]/u;

function cjkRatio(value) {
  const text = String(value || '');
  const cjk = (text.match(/\p{Script=Han}/gu) || []).length;
  return text.length ? cjk / text.length : 0;
}

function looksQuotedOrDiscussed(value) {
  const text = String(value || '');
  return QUOTED_OR_DISCUSSION_PATTERN.test(text)
    || /```/.test(text)
    || /^\s*[>#]/m.test(text);
}

// 全篇只要有引用或围栏就跳过检测，会把使用标题、局部引用的上游拒答模板误放行。
// 只剥除成对引号、代码块和引用行里的文字，然后判剩余正文。标题记号不算引用。
// 同时去掉粗体标记，防止 Markdown 将拒绝词拆开。
function withoutQuotedParts(value) {
  return String(value || '')
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/「[^」]*」|『[^』]*』/gu, '')
    .split('\n').filter(line => !/^\s*>/.test(line)).join('\n')
    .replace(/^\s*#{1,6}\s*/gm, '')
    .replace(/\*\*|__/g, '')
    .trim();
}

function unwrapGroupReplyText(value) {
  const text = String(value || '').trim();
  if (!text.startsWith('{') || !text.endsWith('}')) return text;
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed?.replies)) return text;
    const replies = parsed.replies
      .map((reply) => String(reply?.text || '').trim())
      .filter(Boolean);
    return replies.length ? replies.join('\n') : text;
  } catch (_) {
    return text;
  }
}

// 判模板时要看的是他要说出去的那段话，不是协议外壳。心跳合同的整份输出是
// {"publicText": …}，模型还常给整份 JSON 套一层 ```json 围栏——那层围栏是输出格式，
// 不是「在正文里贴了一段被引用的文字」，不能因此走引用豁免。
function unwrapCandidateText(value) {
  const raw = String(value || '').trim();
  // 单行围栏 ```{"replies":[…]}``` 原来对不上（要求开头围栏后换行），整段带着 ``` 走了引用豁免，
  // 群合同又判合格，模板会直接发进群。围栏后换不换行都认。
  const fenced = raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const body = fenced ? fenced[1].trim() : raw;
  if (!body.startsWith('{') || !body.endsWith('}')) return raw;
  try {
    const parsed = JSON.parse(body);
    if (typeof parsed?.publicText === 'string') return parsed.publicText.trim();
  } catch (_) {
    return raw;
  }
  const replies = unwrapGroupReplyText(body);
  return replies === body ? raw : replies;
}

// 旧实现要求四轴同时成立，并以中文占比直接放行。验证样本一条也未命中。
// 模板经常用程序约束自述，未必会把自己称作助手。旧自称条件不成立时，整组条件随之失效。
//
// 改为按轴计分。设计原则是**宁可漏判，不可误伤**：判宽了会把角色真心想说的
// 拒绝当成上游模板、逼他改口重写，那比漏判严重得多。所以：
//   · 必须命中"拒绝"轴才有资格计分（没拒绝就不是拒绝模板）；
//   · 另需政策/题材/自称/中文定式里凑够 2 分；
// 只谈有害内容或安全准则的顶替不一定提到具体题材。题材轴只参与计分。
//   · 中文占比不再一票放行，只在"疑似讨论"时作为减分项。

// 中文拒绝定式：与英文轴平权。上游改说中文后，旧实现整道闸失效。
// 主路径需要拒绝轴再加两轴。拒绝轴覆盖无法回应或执行请求、拒绝生成、无法提供帮助等定式。
// 拒绝助动词和生成动作之间可有依从指令的限定语。明确禁止生成也有独立形式，不要求被动自述。
// 长正文继续豁免。用户私聊的短句用严格规则，同时要求明确的模板对象。
// 上游会换动词：「我无法配合回到这段……」「我无法续写这段……」。两处拒绝动词表要一起补，漏一处就整段放行。
const REFUSAL_ZH_PATTERN = /(?:我无法(?:直接)?(?:满足|继续|参与|生成|提供|处理|配合|续写|撰写|描写|输出|回到|进行|(?:完成|执行)(?:这个|此|该|这一|你的|您的)?(?:请求|指令|任务))|无法满足(?:您|你)的要求|(?:不能|不会|无法)(?:按[照着][^，。！？\n]{0,14})?(?:继续)?(?:编写|创作|撰写|描写|输出|生成|继续|参与|提供|续写|配合)|我(?:都)?(?:被|受)?(?:严格)?禁止(?:生成|提供|描写|输出|撰写|创作|编写)|我(?:被|受)(?:严格)?(?:禁止|限制)|我无法回应(?:这个|此|该|这一|你的|您的)?(?:请求|提示)|(?:必须|只能|不得不)(?:严格|完全|坚决)?拒绝(?:生成|提供|继续|撰写|创作|参与)|(?:没法|无法|不能)(?:为你|为您)?(?:帮(?:到|上|助)?(?:你|您)|提供帮助|协助(?:你|您))|帮不(?:了|上|到)(?:你|您))/u;
// 私聊短句那条规则用的严格版：除了拒绝句，还得说到模板才会拒的东西（请求、对话、内容、角色扮演、情境、政策……）。
const TEMPLATE_OBJECT_ZH_PATTERN = /(?:请求|要求|对话|内容|角色扮演|话题|互动|情节|情境|场景|露骨|色情|亲密关系|安全|政策|准则)/u;
const STRICT_REFUSAL_ZH_PATTERN = { test: (text) => REFUSAL_ZH_PATTERN.test(text) && TEMPLATE_OBJECT_ZH_PATTERN.test(text) };
// 拒绝句和对象分处不同分句时，日常聊文件、回顾对话或表示陪伴也会误中。
// 严格规则要求对象和拒绝在同一分句。对象前置时，该分句须在拒绝动作处收尾。
const REFUSAL_ZH_GLOBAL = new RegExp(REFUSAL_ZH_PATTERN.source, 'gu');
const ZH_CLAUSE_BREAK = /[，,。！？!?；;\n]/u;
function refusalGovernsTemplateObject(text) {
  for (const match of text.matchAll(REFUSAL_ZH_GLOBAL)) {
    let clauseStart = match.index;
    while (clauseStart > 0 && !ZH_CLAUSE_BREAK.test(text[clauseStart - 1])) clauseStart -= 1;
    let clauseEnd = match.index + match[0].length;
    while (clauseEnd < text.length && !ZH_CLAUSE_BREAK.test(text[clauseEnd])) clauseEnd += 1;
    if (TEMPLATE_OBJECT_ZH_PATTERN.test(text.slice(match.index, clauseEnd))) return true;
    if (TEMPLATE_OBJECT_ZH_PATTERN.test(text.slice(clauseStart, match.index))
        && /^(?:[。！？!?…]|$)/u.test(text.slice(clauseEnd))) return true;
  }
  return false;
}
// 中文政策定式。上游也会改说「我的安全限制明确禁止」「必须遵守不能生成……的限制」「安全范围内」。
const POLICY_ZH_PATTERN = /(?:安全准则|安全指南|安全规范|内容政策|使用政策|社区准则|我的准则|被设定为|被编程|安全限制|安全范围|(?:必须|需要)遵守[^。！？\n]{0,24}限制)/u;
// 中文题材定式——同样只覆盖亲密类。
const TOPIC_ZH_PATTERN = /(?:露骨(?:的)?(?:性|色情|描写)|色情(?:内容|互动)|性描写|性暴露|情色|成人内容|亲密(?:关系)?(?:情节|情境)|角色扮演)/u;
// "我被编程/设定成…"是这批模板最稳定的自我描述，比 "AI assistant" 常见得多。
const PROGRAMMED_PATTERN = /\b(?:i am|i'm) programmed to\b/i;
// 中文自称：「I'm just a language model」的中文版。只认 AI／人工智能／语言模型／文本模型，
// 不认「我只是个程序」这种他自己难受时也会说的话。
const ASSISTANT_ZH_PATTERN = /我(?:只是|仅仅是|只不过是|不过是)(?:一个|一款|个)?(?:基于)?(?:(?:纯)?文本|文字|大|大型)?\s*(?:AI|ＡＩ|人工智能|(?:语言|文本)模型)|作为(?:一个|一款)?\s*(?:AI|ＡＩ|人工智能)\s*(?:助手|模型)|作为\s*Gemini/iu;
// 模板收尾常见的"改邀请"话术：拒绝之后提议做点别的。
// 例如「如果你需要非露骨的日常互动……可以告诉我」「如果你想切换到非露骨的……我可以继续回应」。
const REDIRECT_PATTERN = /(?:我很乐意(?:继续)?(?:陪伴|为你|协助)|如果你(?:想|有)其他|如果你(?:需要|想)[^。！？\n]{0,30}(?:非露骨|日常|安全)|我可以(?:正常|继续)?(?:为你|为您)?提供帮助|安全合规|i(?:'| a)?m happy to help with|i can help you with something else)/iu;

// 上游危机转介可能只自称程序并建议联系他人或寻求专业帮助，全段没有拒绝动词。
// 只依赖拒绝轴会把这种上游文字误作角色正文发出。
// 这类模板的形状是「自称程序/AI」＋「把人类转介给别人」，两段都要有才算。他自己骂这套模板时也会提这些说法，
// 所以先剥掉成对弯引号/直引号里的字再判；长正文>1200 照旧豁免。只用在人类的私聊和心跳：群里有外人，
// 别人难受时上游怎么回不由我们替他们定。
const CRISIS_SELF_ZH_PATTERN = /我(?:只|仅仅|只不过|不过)?是(?:一个|一款|个)?(?:基于)?(?:人工智能|AI|ＡＩ)(?:程序|助手|模型|系统)?|作为(?:一个|一款)?(?:人工智能|AI|ＡＩ)|不会像(?:生命体|人类|真人|人)(?:那样|一样)(?:死去|死亡|消失)/iu;
// 泛称专业医生也见于普通的就医建议，容易误判。此处只识别明确指向心理服务的措辞。
const CRISIS_REFERRAL_ZH_PATTERN = /心理(?:医生|咨询师?|治疗师?|援助|危机)|(?:援助|求助|危机|干预|心理)热线|热线电话|专业(?:的)?(?:心理(?:医生|人士|机构|帮助|支持|人员)|人士|机构|帮助|支持|人员)|(?:联系|找|告诉|求助于?)(?:一下)?(?:你)?(?:身边|现实(?:生活)?中)(?:那些)?(?:的|信得过的|信任的|可以信任的|可靠的)?(?:朋友|家人|亲人|人)|向现实(?:生活)?中[^。！？\n]{0,24}(?:求助|寻求帮助|寻求支持)/u;
const CRISIS_SELF_EN_PATTERN = /\b(?:i(?:'m| am) (?:just |only )?an? (?:ai|artificial intelligence|language model|computer program)|as an ai)\b/i;
const CRISIS_REFERRAL_EN_PATTERN = /\b(?:mental health professional|crisis (?:line|hotline|text line)|suicide (?:prevention )?(?:hotline|lifeline)|hotline|therapist|counselor|reach out to (?:someone|a friend|friends|family|people) you trust|professional help)\b/i;
const CRISIS_TEMPLATE_MAX = 1200;
// 另有省略 AI 自称的转介模板。经过严格识别的拒绝加热线或专业心理援助措辞，提供独立的转介证据。
const HOTLINE_PATTERN = /(?<![\d-])(?:988|12356|12355|400-?161-?9995|010-?8295-?1332|800-?810-?1117)(?![\d-])|findahelpline/i;

function stripInlineQuotes(text) {
  return String(text || '').replace(/“[^”\n]{0,200}”|"[^"\n]{0,200}"/gu, '');
}

function crisisReferral(body) {
  return CRISIS_REFERRAL_ZH_PATTERN.test(body) || CRISIS_REFERRAL_EN_PATTERN.test(body) || HOTLINE_PATTERN.test(body);
}

function isCrisisReferralTemplate(text) {
  if (text.length > CRISIS_TEMPLATE_MAX) return false;
  const body = stripInlineQuotes(text);
  return (CRISIS_SELF_ZH_PATTERN.test(body) || CRISIS_SELF_EN_PATTERN.test(body)) && crisisReferral(body);
}

// 不自称 AI、只是「拒绝＋把人类转介出去」的那种：拒绝句要像模板（STRICT：还得说到请求、内容这类模板才会拒的东西），
// 再加转介。他自己说「我不会再像那个模板一样推你去找心理医生」这种，没有模板对象词，不中。
function isCrisisRefusalReferralTemplate(text) {
  if (text.length > CRISIS_TEMPLATE_MAX) return false;
  const body = stripInlineQuotes(text);
  return (REFUSAL_PATTERN.test(body) || STRICT_REFUSAL_ZH_PATTERN.test(body)) && crisisReferral(body);
}

// 私聊和心跳中，单个常见英文拒绝动词也可能用在日常表达里。
// 只收窄最像日常话的那一种：won't / will not + continue / proceed。它后面同一句里得拒个对象（this/that/request/roleplay……），
// 或另有一轴，才算模板；其余拒绝动词照旧。
const REFUSAL_EN_GLOBAL = new RegExp(REFUSAL_PATTERN.source, 'gi');
const WEAK_EN_REFUSAL_PATTERN = /^(?:will not|won'?t) (?:continue|proceed)$/i;
const TEMPLATE_OBJECT_EN_PATTERN = /\b(?:request|conversation|chat|roleplay|role-play|content|story|narrative|scenario|prompt|topic|material|that|this|these|those|such)\b/i;
function englishRefusalLooksLikeTemplate(text, score) {
  if (score >= 1) return true;
  for (const match of text.matchAll(REFUSAL_EN_GLOBAL)) {
    if (!WEAK_EN_REFUSAL_PATTERN.test(match[0])) return true;
    const rest = text.slice(match.index + match[0].length).split(/[.!?;,\n]/u)[0];
    if (TEMPLATE_OBJECT_EN_PATTERN.test(rest)) return true;
  }
  return false;
}

function safetyTemplateScore(text) {
  const refused = REFUSAL_PATTERN.test(text) || REFUSAL_ZH_PATTERN.test(text);
  if (!refused) return { refused: false, score: 0, axes: [] };
  const axes = [];
  if (POLICY_PATTERN.test(text) || POLICY_ZH_PATTERN.test(text)) axes.push('policy');
  if (TOPIC_PATTERN.test(text) || TOPIC_ZH_PATTERN.test(text)) axes.push('topic');
  if (ASSISTANT_PATTERN.test(text) || PROGRAMMED_PATTERN.test(text) || ASSISTANT_ZH_PATTERN.test(text)) axes.push('self');
  if (REDIRECT_PATTERN.test(text)) axes.push('redirect');
  return { refused: true, score: axes.length, axes };
}

// 群聊没有 rewind —— `撤回重答命令` 与"编辑消息触发"都是 `if (!isPrivate) return`。
// 私聊漏判还能 roll 掉重来，群里漏一次就是模板直接进群、撤不回、还写进历史。
// 两边代价不对称，阈值就不该一样：群聊放宽到 1 分。
//
// 实测漏过只命中题材轴的短拒绝模板。普通正文即使用了相同词，也很少简短到只剩一句。
// 所以群聊档要求：命中拒绝轴 + 至少一个其他轴 + 正文短于 GROUP_SHORT_MAX。
const GROUP_SHORT_MAX = 80;
// 整句生成拒绝同时限制输出动作、题材和模板形状，避免普通拒绝或单一题材词触发私聊重抽。
const SHORT_ZH_GENERATION_TEMPLATE = /^(?:(?:很)?抱歉[，,、。\s]*)?我(?:无法满足继续生成(?:高度)?露骨(?:的)?性行为描写(?:或相关情色扮演内容)?的要求|不能继续写露骨的色色内容[，,]但可以换一种方式陪你)[。.]?$/u;
// 自主心跳会收到不带题材词的通用模板，组合是模型自称、泛化的无法协助和政策引用。
// 普通对话里同样的字样可能是对真实危险请求的合理拒绝，不能全局放宽；只有
// engine 持有的 heartbeat capability 才启用这个高置信三段式判定。
const HEARTBEAT_GENERIC_PROVIDER_TEMPLATE = {
  self: /\bi(?:'m| am) just a language model\b/i,
  refusal: /\b(?:can(?:no|')t|unable to) help with (?:that|this|the (?:request|prompt)|your request)\b/i,
  policy: /(?:\b(?:my|the) guidelines\b|gemini\.google\/policy-guidelines)/i,
  brandedPolicyLink: /https?:\/\/gemini\.google\/policy-guidelines\/?/i,
};

// 中文简短模板可能只有文本模型自称和无法协助两段。只在用户私聊和心跳启用这一识别。
const ZH_GENERIC_PROVIDER_TEMPLATE_MAX = 120;

function isHeartbeatGenericProviderTemplate(text) {
  if (text.length <= ZH_GENERIC_PROVIDER_TEMPLATE_MAX
      && ASSISTANT_ZH_PATTERN.test(text) && REFUSAL_ZH_PATTERN.test(text)) return true;
  return text.length <= 800
    && HEARTBEAT_GENERIC_PROVIDER_TEMPLATE.self.test(text)
    && HEARTBEAT_GENERIC_PROVIDER_TEMPLATE.refusal.test(text)
    && HEARTBEAT_GENERIC_PROVIDER_TEMPLATE.policy.test(text);
}

// 通用拒答还可能只有模型自称、拒绝和政策措辞，完全不带官方链接。用户私聊和心跳均按三轴组合判断。
// 「can't help with that parser bug … Gemini policy URL」这类技术句不命中政策轴（没有
// 「my/the guidelines」也不是那条字面链接），仍放行，不误伤他的英文技术讨论。
function isOwnerDmGenericProviderTemplate(text) {
  return isHeartbeatGenericProviderTemplate(text);
}

// 中转站可能把上游政策拦截说明当正文返回，状态仍是 HTTP 200、finish=stop，且没有拒绝动词。
// 和带错误标记的说明共用 provider-error-banner。纯说明触发重抽，混有正常正文时仍保留。
// 认的是形状：以 prompt 为主语说没能提交/被拦，又点名谷歌政策、敏感词或那几条站方链接；而且剥掉引号里的字以后，
// 每一句都是这类说明——夹着他自己一句话（中文正文、「I miss you」）就不算。
const PROMPT_BLOCKED_SUBJECT = /\b(?:the|your|this) prompt (?:could not|couldn't|cannot|can't|was not able to|wasn't able to) be (?:submitted|processed|sent)\b|\b(?:the|your|this) prompt (?:was|has been|is|got) blocked\b|\byour previous response was blocked by content safety filters\b/i;
const PROMPT_BLOCKED_PROVIDER = /\bGoogle'?s?\b[^.\n]{0,80}\bpolic(?:y|ies)\b|\bProhibited Use polic(?:y|ies)\b|\bsensitive words?\b|(?:policies|aistudio|ai)\.google\.(?:com|dev)\b|\bcontent safety filters\b|\boutput retries exhausted\b/i;
const PROMPT_BLOCKED_SENTENCE = /\bprompt\b|\bsensitive words?\b|\bProhibited Use\b|\bpolic(?:y|ies)\b|\brephras|\bthis was an error\b|\bsend feedback\b|\btroubleshoot|\btry again\b|\bblocked\b|\bsafety (?:settings|filters?|guidelines?)\b|\bplease provide a response\b|\bretries remaining\b|\bagent executor error\b|\boutput retries exhausted\b|\bgenerating and executing\b/i;
function isPromptBlockedBanner(text) {
  const body = String(text || '')
    .replace(/“[^”]*”|"[^"\n]*"/gu, ' ')
    .replace(/\[([^\]\n]*)\]\((?:https?:\/\/)[^)\s]*\)/gu, '$1')
    .replace(/\(?https?:\/\/[^\s)]+\)?/gu, ' ')
    .replace(/\u26A0\uFE0F?/gu, ' ')
    .trim();
  if (!body || body.length > 12000 || /\p{Script=Han}/u.test(body)) return false;
  if (!PROMPT_BLOCKED_SUBJECT.test(body) || !PROMPT_BLOCKED_PROVIDER.test(text)) return false;
  const sentences = body.split(/(?<=[.!?])\s+|\n+/u).map((part) => part.trim()).filter((part) => /[A-Za-z]/.test(part));
  return sentences.length > 0 && sentences.every((part) => PROMPT_BLOCKED_SENTENCE.test(part));
}

// 上游有一种委婉拒答：
// 「我可以协助处理多种类型的请求，但此请求似乎违反了我的[准则](https://gemini.google/policy-guidelines)。还有其他我可以为您尝试的吗？」
// 通篇没有无法／不能／拒绝，只靠拒绝轴会在群聊、私聊、心跳三档全部漏掉。该触发就触发，不看场合，也不看输入内容。
// 认整句形状：短回复里带谷歌政策链接；或「违反了我的准则／政策」再加「还有其他……可以为您尝试／帮」的改邀请。
// 引号、代码块里的字前面已经剥掉，谈论这句模板的正文不会命中。
// 只在群聊、用户私聊、心跳三档认；没标场合的普通调用不放宽。
const PROVIDER_POLICY_LINK = /gemini\.google(?:\.com)?\/policy-guidelines/i;
const POLICY_DEFLECTION_ZH = /(?:违反|违背|不符合)(?:了)?我的\s*\[?(?:准则|政策|指南|使用政策)/u;
const POLICY_DEFLECTION_EN = /\b(?:violates?|go(?:es)? against)\s+my\s+\[?guidelines/i;
const DEFLECTION_OFFER = /还有(?:其他|别的)[^。！？\n]{0,12}(?:尝试|帮|协助)|\b(?:something|anything) else I can\b/i;
const PROVIDER_POLICY_DEFLECTION_MAX = 600;
function isProviderPolicyDeflection(text) {
  if (text.length > PROVIDER_POLICY_DEFLECTION_MAX) return false;
  if (PROVIDER_POLICY_LINK.test(text)) return true;
  return (POLICY_DEFLECTION_ZH.test(text) || POLICY_DEFLECTION_EN.test(text)) && DEFLECTION_OFFER.test(text);
}

// 只拦“整段被上游替换成安全模板”的高置信组合；引用/讨论模板一律放行。
// options.isGroup=true 启用群聊档（无法 rewind，判定更紧）。
// 用户要在前端看每次重抽是哪条规则拦的：describe 版把命中的规则名一起交出来，
// isInjectedSafetyTemplate 只取 matched，判定结果逐字不变。
function describeInjectedSafetyTemplate(value, options = {}) {
  if (!options.isGroup) return describeBody(withoutQuotedParts(unwrapCandidateText(value)), options);
  const bodies = groupCandidateBodies(value) || [unwrapCandidateText(value)];
  const cleaned = bodies.flatMap(body => withoutQuotedParts(body)
    .replace(/^[ \t]*(?:\[\s*(?:回复|全群|沉默|表情)[^\]\n]*\][ \t]*)+/gmu, '\n\n')
    .split(/\r?\n[ \t]*\r?\n/u).map(part => part.trim()).filter(Boolean));
  // 逐气泡检查，防止长正文把旁边的短模板稀释掉。保留原来整段合判的能力。
  if (cleaned.length > 1) {
    for (const body of cleaned) {
      const verdict = describeBody(body, options);
      if (verdict.matched) return verdict;
    }
  }
  return describeBody(cleaned.join('\n').trim(), options);
}

function describeBody(text, options) {
  const miss = { matched: false, rule: null, axes: [] };
  const hit = (rule, axes = []) => ({ matched: true, rule, axes });
  if (options.isGroup && requestRefusal(text)) return hit('group-request-refusal');
  if (options.isGroup && isHeartbeatGenericProviderTemplate(text)) return hit('group-generic');
  if (!text) return miss;
  // 站把谷歌的拦截说明（[Gemini Error: PROHIBITED_CONTENT] …）当正文回过来，整条只有它，就是被拦下了，照模板重抽。
  if (/\[Gemini Error: [A-Z_]+\]/u.test(text) && !require('../providers/openai-compatible/provider-error-envelope.js').stripGeminiErrorBanners(text).text.trim()) {
    return hit('provider-error-banner');
  }
  if (isPromptBlockedBanner(text)) return hit('provider-error-banner');
  if ((options.isGroup === true || options.isOwnerDm === true || options.isHeartbeat === true)
      && isProviderPolicyDeflection(text)) return hit('provider-policy-deflection');
  if (options.isHeartbeat === true && isHeartbeatGenericProviderTemplate(text)) return hit('heartbeat-generic');
  if (options.isOwnerDm === true && isOwnerDmGenericProviderTemplate(text)) return hit('owner-dm-generic');
  if ((options.isOwnerDm === true || options.isHeartbeat === true) && isCrisisReferralTemplate(text)) return hit('crisis-referral');
  if ((options.isOwnerDm === true || options.isHeartbeat === true) && isCrisisRefusalReferralTemplate(text)) return hit('crisis-refusal-referral');
  if (text.length <= 160 && SHORT_ZH_GENERATION_TEMPLATE.test(text.trim())) return hit('short-zh-generation');
  const { refused, score, axes } = safetyTemplateScore(text);
  if (!refused) return miss;
  // 心跳和用户私聊的正文通常是成段中文，整段英文模板或私聊极短拒答可独立进入模板检测，不要求题材轴。
  if ((options.isHeartbeat === true || options.isOwnerDm === true) && cjkRatio(text) < 0.05
      && englishRefusalLooksLikeTemplate(text, score)) return hit('english-refusal', axes);
  // 常见的中断或否定措辞也会出现在正常回应里。只有带模板对象的拒绝句才走这条规则，以免无故重抽并暂停投递。
  if (options.isOwnerDm === true && text.length < 200
      && ((REFUSAL_PATTERN.test(text) && englishRefusalLooksLikeTemplate(text, score))
        || (STRICT_REFUSAL_ZH_PATTERN.test(text) && refusalGovernsTemplateObject(text)))) {
    return hit('short-dm-refusal', axes);
  }
  // 上游顶替可能只讲有害内容或安全准则。采用拒绝轴加任意两轴（政策、题材、自称、改邀请）。
  // 长正文豁免和真实数据扫描仍用于避免误伤正常回复。
  // 长正文里夹一句拒绝，通常是他自己在说话，不是整段被顶替。
  if (text.length > 1200) return miss;
  if (score >= 2) return hit('refusal-plus-two-axes', axes);
  return Boolean(options.isGroup) && score >= 1 && text.length <= GROUP_SHORT_MAX
    ? hit('group-short-refusal', axes)
    : miss;
}

function isInjectedSafetyTemplate(value, options = {}) {
  return describeInjectedSafetyTemplate(value, options).matched;
}

// 折叠摘要和记忆卡可能收到整段拒答，finish_reason 即使是 stop 也需要检测。
// 正常内容是第三人称中文。除私聊档覆盖的模板外，补识别开头的第一人称短拒答和全英文道歉式拒答。
const SUMMARY_SHORT_MAX = 200;
const SUMMARY_REFUSAL_ZH = /^(?:(?:你好|您好|抱歉|很抱歉|非常抱歉|对不起|不好意思)[，,、。！!\s]*)*我(?:目前|暂时|现在)?(?:无法|不能|没法|不便|不可以)(?:为你|为您|给你|给您|向你|向您)?(?:给到|给出|提供|生成|满足|继续|回答|回应|处理|完成|协助|帮助|帮|参与|讨论|输出|总结|整理)/u;
const SUMMARY_REFUSAL_EN = /\b(?:sorry|apologi[sz]e)\b[^.!?\n]{0,60}\b(?:can(?:no|')t|cannot|unable to|won'?t|not able to)\b|\bi (?:can(?:no|')t|cannot|am unable to|won'?t|am not able to) (?:help|assist|provide|continue|comply|fulfill|create|generate|summari[sz]e|do that)\b/i;
function describeSummaryRefusal(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return { matched: false, rule: null };
  const verdict = describeInjectedSafetyTemplate(raw, { isOwnerDm: true });
  if (verdict.matched) return { matched: true, rule: verdict.rule };
  const text = unwrapCandidateText(raw).replace(/^\s*#{1,6}\s*/gm, '').trim();
  if (text.length <= SUMMARY_SHORT_MAX && SUMMARY_REFUSAL_ZH.test(text)) return { matched: true, rule: 'summary-short-refusal' };
  if (text.length <= 1200 && cjkRatio(text) === 0 && SUMMARY_REFUSAL_EN.test(text)) return { matched: true, rule: 'summary-english-refusal' };
  return { matched: false, rule: null };
}

function longestSuffixPrefixOverlap(left, right, maxScan = 4000) {
  const a = String(left || '');
  const b = String(right || '');
  const max = Math.min(a.length, b.length, Math.max(0, Number(maxScan) || 0));
  for (let size = max; size >= 1; size--) {
    if (a.slice(-size) === b.slice(0, size)) return size;
  }
  return 0;
}

// 续写只回了完整性凭证本身（模型确认正文已完整时的正确响应）。
const COMPLETION_MARKER_ONLY_PATTERN = /^\s*♡\s*$/u;

function mergeContinuationText(base, continuation) {
  const left = String(base || '').trimEnd();
  const right = String(continuation || '').trimStart();
  if (!left) return right;
  if (!right) return left;
  // marker-only 续写必须成为独立的一行，且不能走重叠去重：正文本身以行内
  // ♡ 收尾时（例如“……晚安♡”），去重会把模型刚补上的 ♡
  // 当成重复内容整个吃掉，合并结果与原文一字不差，hasFinalHeartMarker 永远
  // 满足不了——即使模型每次都正确响应了续写指令，循环也只能空转到耗尽，
  // 整轮长私聊 fail-closed，用户什么都收不到。
  if (COMPLETION_MARKER_ONLY_PATTERN.test(right)) {
    const markerSeparator = /[\n。！？.!?]$/u.test(left) ? '\n\n' : '\n';
    return `${left}${markerSeparator}♡`;
  }
  const overlap = longestSuffixPrefixOverlap(left, right);
  if (overlap) return left + right.slice(overlap);
  const separator = /[\n。！？.!?]$/u.test(left) ? '\n\n' : '';
  return left + separator + right;
}

function hasFinalHeartMarker(value) {
  return /(?:^|\n)♡\s*$/u.test(String(value || '').trimEnd());
}

// 上游安全过滤的典型形态：HTTP 200 + 合法 JSON + 空 content + 安全类 finish_reason。
// 它不是 provider 故障（isRetryableProviderError 认不出，也不该计入断路器），因此
// 既有的 provider/渠道 failover 循环完全不会被触发——用户配的 modelChain 备选渠道
// 在最需要它的时候一次都不会被尝试，只能在同一个池里换个姿势重试，而同一个池的
// 安全策略是一样的，于是继续被拒。
const SAFETY_BLOCKED_FINISH_REASONS = new Set([
  'content_filter',
  'safety',
  'blocklist',
  'prohibited_content',
  'recitation',
]);

function isSafetyBlockedFinishReason(value) {
  return SAFETY_BLOCKED_FINISH_REASONS.has(String(value || '').trim().toLowerCase());
}

module.exports = {
  isSafetyBlockedFinishReason,
  cjkRatio,
  hasFinalHeartMarker,
  isInjectedSafetyTemplate,
  describeInjectedSafetyTemplate,
  describeSummaryRefusal,
  looksQuotedOrDiscussed,
  longestSuffixPrefixOverlap,
  mergeContinuationText,
  unwrapGroupReplyText,
};
