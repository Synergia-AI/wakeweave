// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');

// 粗筛：零成本关键词门。不命中 = 这条消息根本不进提案模型。
// 词表宁窄勿宽——漏了靠 /state 抽查迭代，宽了白烧提案调用。
const SIGNAL_PATTERN = new RegExp(
  [
    '睡', '醒', '困', '起床', '起来了', '失眠', '午觉', '补觉', '眯',
    '晕', '疼', '痛', '恶心', '头昏', '难受', '不舒服', '发烧', '感冒', '胃', '颈椎', '好了', '好多了',
    '出门', '回来', '到家', '在公司', '加班', '下班', '上班', '就医', '医院',
    '在画', '在写', '在改', '在修', '在看', '在打', '在玩', '洗澡', '洗漱',
    // 顺口回顾已发生的进食或饮用也应进入判读。
    '吃', '喝', '饭', '外卖', '饿', '饱', '零食', '宵夜', '早餐', '午餐', '晚餐',
  ].join('|'),
  'u',
);

function screenStatusSignal(text) {
  return SIGNAL_PATTERN.test(String(text || ''));
}

// 合批提案用于群聊密集时降低调用次数。
// 一次请求判一批消息；输出合同：JSON 数组、每项键集固定（含 saidAt 指认来源消息）、
// 语境三选一。「场景内的话不是状态事实」写给模型，但真正的门在 adjudicate——模型说了不算。
function buildStatusProposalMessages(messages, { chatLabel = '', sceneHint = '', currentSymptoms = [] } = {}) {
  const list = Array.isArray(messages) ? messages : [{ text: String(messages || ''), at: arguments[1]?.at }];
  const body = list.map((m) => [
    m.evidenceContext ? '仅供消歧（非她本条陈述、不得从中提案）：' + JSON.stringify(m.evidenceContext) : '',
    requirePersonaSection('status').statusProposalEvidence(m.at, m.text),
  ].filter(Boolean).join('\n')).join('\n');
  // 撤销只认 id（eggshell 选项精神：模型从给定选项里指认，不自由发挥症状名——
  // 语义改写可能让证据匹配失效，因此保留源话中的症状词。
  const symptomMenu = (currentSymptoms || []).filter((s) => !s.resolved)
    .map((s) => `${s.id}=${s.symptom}`).join('，');
  return [
    {
      role: 'system',
      content: requirePersonaSection('status').STATUS_PROPOSAL_INTRO
        + '其中哪些陈述了她**现实中**的身体/作息/活动状态。只输出一个 JSON 数组'
        + '（无事实输出 []），不加解释。一句话含多个事实就拆成多项，'
        + '但每条消息最多提取 3 项现实状态——超过时只留信息量最大的。'
        + '每项的键集必须恰好为：'
        + '{"field":"sleep|body|activity|meal","action":"add|clear","value":{...},'
        + '"subject":"self|other","context":"reality|in_scene|uncertain","quote":"原话中支撑该项的连续片段",'
        + '"saidAt":"该项来自哪条消息：抄方括号内的时间戳，不含方括号本身"}。\n'
        + '先逐分句判断：是谁、在讲何时、是已经发生或正在发生的现实，还是愿望、玩笑、引文、图片、往事或梦？后几类不填当前状态。'
        + requirePersonaSection('status').STATUS_PROPOSAL_EXACT_VALUES
        + '食物、症状、活动名称尽量沿用她的原词，不把它们改成未提过的食物、诊断或活动。没有可证事实就返回 []。quote 要覆盖决定含义的完整分句，不能剪掉否定、将来或时间限定。'
        + '同一句里有真有假，只记有证据的那项。真实近期回顾保留其时间，不改成现在。'
        + '配图/回复的主体不明时不猜；不要让隔壁分句、别人的引文、上一条消息替本项作证。'
        + '「仅供消歧」里的 recent 是群里紧挨着前面的几句：有的词在这里是人名、外号或梗（比如把谷歌 CEO 叫「劈柴」），'
        + '先对着前文弄清字面意思，名字、外号、梗不是她在做的事，也不是她吃的东西。\n'
        + 'subject：这句话说的是不是她自己的状态。她对别人说「原地睡觉」「快去睡」「多吃点」、'
        + '转述别人「她困了」、问别人「你吃了吗」= other；只有她在说她自己才是 self。\n'
        + 'field=sleep 时 value={"type":"fell_asleep|woke_up","when":"她说的时刻或 said_now"}；'
        + '「我睡着的时候手机还开着」这类把睡眠当时间状语、没有说出新的入睡或醒来的，不提 sleep；'
        + 'field=meal 时 value={"food":"她吃/喝了什么","when":"她说的时刻、「睡前」这类相对说法，或 said_now"}，'
        + '顺嘴提到的也算（「睡前不是吃了刺身嘛」= meal，food=刺身，when=睡前）；'
        + '只夸味道、说想吃、馋、聊某样吃的（「热红酒好喝！」「好想吃火锅」）不是她吃了，不提 meal，'
        + '要她说出自己在吃/喝、吃了/喝了才算；她没说吃的什么就省略 meal，别填「未提及」「未指明」；'
        + 'field=body 时：action=add 的 value={"symptom":"症状短语"}；action=clear 表示某个'
        + '在案症状她说好了/不疼了/解决了，value={"id":"在案症状的 id","because":"她说的原因原话，'
        + '没说原因就省略此键"}，id 只能从下面的在案清单里选，清单里没有的不能 clear；'
        + 'field=activity 时 value={"doing":"她在干什么"}。\n'
        + `在案症状清单：${symptomMenu || '（空）'}\n`
        + '硬规则：①每项 quote（和 because）必须是对应消息原文的逐字连续子串；②saidAt 只能逐字抄'
        + '输入里出现过的时间戳；③角色扮演、虚构场景、亲密互动里的台词不是现实状态，context 必须标'
        + ' in_scene——**但入睡/醒来是例外**：她本人的身体真的在睡，所以「哄我睡吧」「抱我睡」'
        + '「再睡一会儿」「晚安我睡了」= fell_asleep（when=said_now），「我醒了」= woke_up，'
        + '哪怕夹在亲密对话里也标 reality；④「好像」「应该」「大概」这类口头软化不是不确定，'
        + '她在陈述自己身体就是 reality；uncertain 只用于她在猜测、提问或假设自己的状态；'
        + '⑤她说吃了饭 → 在案的「饿」要 clear；说某症状因为某事好了 → clear 并把原因写进 because；'
        + '⑥拿不准就 uncertain——你只提案，写不写不由你决定，uncertain 不丢人，错标 reality 才是事故。',
    },
    {
      role: 'user',
      content: `${chatLabel ? `来源：${chatLabel}\n` : ''}`
        + `${sceneHint ? `会话氛围提示：${sceneHint}\n` : ''}${body}`,
    },
  ];
}

module.exports = { screenStatusSignal, buildStatusProposalMessages };
