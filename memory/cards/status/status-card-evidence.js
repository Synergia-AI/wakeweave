// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { installedDeployProfile } = require('../../../core/contracts/deploy-profile.js');

// 通用判读排除疑问、看图和转述。部署可补充自身卡片使用的固定简称。
const reportedSpeech = /^(?:怎么|为什么|难道|(?:这张|那张)?(?:图|截图)[里中]|你看它|[他她]说)/u;

// 消息里有「好喝」「想吃」这类夸味道、馋的说法时，去掉它们后还得剩下人类在吃/喝的动作，才算吃了。
// 同句仍需有实际进食证据。
const MEAL_TASTE_ONLY = /好好?吃(?!饭)|好好?喝|难吃|难喝|想吃|想喝|爱吃|爱喝|馋|好香|真香/gu;
const MEAL_CONSUMED = /吃|喝|啃|嗦|嚼|吞|干了|炫了/u;
// Naming an ingredient while buying/cooking/serving it doesn't say she ate it.
const MEAL_PREPARATION = /买|下单|点(?:了|单|餐|的)|(?:我|正在|开始|刚|在|要)做|(?:煎|煮|炒|烤|炖)(?:了|着|好)|(?:桌上|桌子上|盘里|锅里|冰箱里).{0,8}(?:有|放|摆)|(?:放|摆|端)(?:在|上|了)/u;
// Recover the surrounding source clause even if a proposal has cropped its quote.
function statusEvidenceClauses(raw, quote) {
  // 把省略号也当断句，避免相邻事件被黏在同一段而匹配不到证据。
  const clauses = raw.split(/[，,。！？!?；;\n…⋯]+|(?:但是|不过|可是|但(?=我|现在|想|要|没))/u).filter(Boolean);
  const spans = [...raw.matchAll(/「[^」]*」|“[^”]*”|『[^』]*』|"[^"\n]*"/gu)];
  let offset = 0;
  const valid = [];
  const excludedPrefix = installedDeployProfile()?.statusEvidence?.excludedPrefix ?? reportedSpeech;
  for (const c of clauses) {
    const pos = raw.indexOf(c, offset); offset = pos + c.length;
    const quoteAt = raw.indexOf(quote);
    const multiple = raw.indexOf(quote, quoteAt + 1) >= 0;
    // Short repeated evidence cannot identify a clause if one occurrence is
    // hypothetical and the other real. Ask for a longer quote in that case.
    if (multiple && clauses.filter(x => x.includes(quote)).length > 1) continue;
    if (!(c.includes(quote) || (quote.includes(c) && pos >= quoteAt && offset <= quoteAt + quote.length))) continue;
    // A full quotation wrapped in speech marks must not become a first-person assertion.
    if (spans.some(m => m.index <= pos && m.index + m[0].length >= offset)) continue;
    const at = pos + Math.max(0, c.indexOf(quote));
    const withinQuote = spans.some(m => at >= m.index && at < m.index + m[0].length);
    if (withinQuote || /^(?:我(?:记得|想起)?|记得我?|想起我?)?(?:小时候|儿时|童年|上小学时|在?梦里|梦见|做梦时)/u.test(c.trim())) continue;
    if (excludedPrefix.test(c.trim())
        && !/^(?:怎么|为什么)(?:我|我的)(?:又|还|这么|那么|有点)/u.test(c.trim())) continue;
    // Adjacent past-time frame, e.g. “我小时候，最爱吃苹果”; explicit present resets it.
    const before = raw.slice(0,pos).split(/[。！？!?；;\n]/u).at(-1) || '';
    if (/(?:小时候|童年|梦里)[^，,]*[，,]\s*$/u.test(before) && !/今天|现在|刚刚|刚才/u.test(c)) continue;
    valid.push(c);
  }
  return valid;
}

// Keep the value grounded in this clause, allowing light colloquial compression
// but not invented objects or diagnoses. “胃疼” does not support “头疼”.
function statedLabel(clause, value, field) {
  if (typeof value !== 'string') return false;
  const compact = text => text.trim().replace(/[\s，。！!]+/gu, '')
    .replace(/(?:有一?点(?:儿)?|还有点|还是|有些)/gu, '').replace(/疼痛|疼/gu,'痛');
  const source = compact(clause);
  const label = compact(value).replace(/^(?:我)?(?:正在|在(?=.{2,})|刚刚|刚才)?/u, '');
  if (!label) return false;
  if (source.includes(label)) {
    const before = source.slice(0, source.indexOf(label));
    return !/(?:不|没(?:有)?|还没|没在|并非|并不是|想象|打算|计划|准备)(?:再|去|在)?$/u.test(before);
  }
  const alias = installedDeployProfile()?.statusEvidence?.bodyAlias;
  return field === 'body' && label === alias?.label && alias.pattern.test(source);
}

function hasMealEvidence(clause, food, raw) {
  // A food named in another clause cannot borrow this clause's consumption event.
  const alias = installedDeployProfile()?.statusEvidence?.mealAlias;
  const generic = (/^(?:饭|餐)$/u.test(food) && /吃|饭|餐/u.test(clause))
    || (alias && food === alias.label && alias.pattern.test(clause));
  if (!raw.includes(food) && !generic) return false;
  if (!clause.includes(food) && !generic) {
    // Only an object-less quantity can refer back to the immediately preceding
    // named food: “煎饼真香，吃了俩”, never “吃了两口面包，牛排是给你的”.
    const before = raw.slice(0, raw.indexOf(clause)).match(/([^，,。！？!?；;\n]+)[，,]\s*$/u)?.[1];
    if (!before?.includes(food) || !/^(?:我)?(?:刚刚?|已经)?(?:吃|喝)了[一二两三俩几\d]+(?:个|口|块|杯|碗|份)?(?:啦|了)?$/u.test(clause.trim())) return false;
  }
  if (/给(?:你|他|她|别人)|是(?:你|他|她)的/u.test(clause) && !MEAL_CONSUMED.test(clause)) return false;
  if (/(?:要|想|打算|准备|计划|等会儿?|明天|可别|别|没(?:有)?|不曾|还没)(?:再|去|先|来|把.{1,32}?)?(?:吃|喝|啃|吞)|(?:要是|如果|假如).*(?:吃|喝)/u.test(clause)) return false;
  const remainder = clause.replace(MEAL_TASTE_ONLY, '');
  if (MEAL_PREPARATION.test(remainder)) {
    // Require consumption to attach to the named object in this clause;
    // “买了牛排又吃了面包” answers yes for bread, not steak.
    if (!food || typeof food !== 'string') return false;
    return remainder.split(food).some((piece,i,parts) => {
      if (i === parts.length - 1) return false;
      const after = parts[i+1];
      return /(?:吃|喝|啃|嗦|嚼|吞|炫)(?:掉|光|完|了|着|过)?(?:几|一|两|三|了|口|块|碗|个|份|刚|自己|买|做|点|的)*$/u.test(piece)
        || /^(?:都|全|给|已经|刚刚|也|又)*(?:吃|喝|啃|嗦|嚼|吞|炫)(?:掉|光|完|了|着|过)+(?:一些|一半|[一二两三几\d]+(?:口|块|份|个))?(?:啦|啊|呢|哦|了)?$/u.test(after.trim());
    });
  }
  return remainder === clause || MEAL_CONSUMED.test(remainder);
}

// 同一消息已提取具体食物时略过占位名称，避免为一次进食多记一条。
const MEAL_PLACEHOLDER = /^(?:未提及|未指明|未说明|未知|不明|不详|没说|无)$/u;

function normalizeSaidAt(raw) {
  return String(raw ?? '').trim().replace(/^\[+\s*/, '').replace(/\s*\]+$/, '');
}

// Body facts require a local self-report, not merely the model's subject=self.
// Inspect the source clause around the quote: names/reported speech cannot
// borrow an "我" from a different clause or from inside someone else's quotation.
// 同句可能先解释较早的诱因，再描述当前症状。不能仅凭前半句的回顾时间拒绝整个提案，
// 卡上写用户没说过不舒服。旧门卡在两处：症状只认一张固定词表（没有溃疡、咬破），症状前面也只认很少几个词。
  // 防止把群友、病人或旁观到的状态记到用户头上，所以仍用白名单：
// 症状前面的每个词都得是用户说自己时会用的词，认不出的主语一律不猜。这次放开两处：
//   ① 症状位置先看判读器自己报的症状词（逐字出现在 quote 里才用），再退回通用词表；
//   ② 白名单补上时间、先后、场合、身体部位、程度这类自然叙述词。
const BODY_SIGNAL = /晕|疼|痛|恶心|头昏|难受|不舒服|发烧|感冒|好了|好多了|好转|拉肚子|腹泻|吐|饿|困|过敏|胀|痒|酸|麻|溃疡|咬破|破了|破皮|发炎|上火|起泡|肿|出血|流血|抽筋|扭到|咳|鼻塞|流鼻涕|嗓子哑/u;
const SELF_HEAD = new RegExp('^(?:' + [
  '我', '本人', '自己', '我的', '自己的',
  '今天', '昨天', '前天', '昨晚', '今晚', '今早', '早上', '晚上', '现在', '之前', '刚才', '刚刚', '刚',
  '前两天', '前几天', '这两天', '这几天', '最近', '上周', '这周', '那天', '那会儿', '半夜', '夜里', '下午', '中午', '上午',
  '然后', '后来', '结果', '所以', '因为', '一直', '突然', '又', '还', '还是', '也', '也是', '就', '真的', '还在',
  '吃饭', '吃东西', '喝水', '刷牙', '睡觉', '睡前', '起床', '走路', '洗澡', '上班', '下班', '说话', '的时候', '时候', '时',
  '感觉', '觉得', '有点', '有些', '一点', '很', '好', '太', '特别', '越来越', '更', '严重', '加重', '变得', '变',
  '不', '没', '没有', '已经', '好多', '好像', '应该', '大概', '可能',
  '把', '被', '给', '长了个', '长了', '长', '起了', '个', '一个', '了', '得', '的', '都', '有', '还有', '终于', '呢',
  '头', '头部', '肚子', '肚', '胃', '腹', '背', '腰', '腿', '肩', '颈椎', '脖子', '牙', '牙龈', '胸', '全身',
  '嘴', '嘴巴', '嘴唇', '嘴里', '舌头', '口腔', '嗓子', '喉咙', '眼睛', '鼻子', '耳朵', '脸', '皮肤', '手', '手指', '脚', '膝盖', '手腕',
  '\\s', '…', '⋯',
].sort((a, b) => b.length - a.length).join('|') + ')*$', 'u');

function bodySignalIndex(part, symptom) {
  const label = String(symptom || '').trim();
  const own = label && label.length <= 12 ? part.indexOf(label) : -1;
  const generic = part.match(BODY_SIGNAL);
  const candidates = [own, generic ? generic.index : -1].filter((i) => i >= 0);
  return candidates.length ? Math.min(...candidates) : -1;
}

function hasBodySelfEvidence(text, quote, symptom = '') {
  let found = false;
  for (let pos = text.indexOf(quote); pos >= 0; pos = text.indexOf(quote, pos + 1)) {
    found = true;
    // A first-person sentence quoted by the owner is not itself an owner statement.
    for (const [open, close] of [['「', '」'], ['“', '”'], ['"', '"']]) {
      const left = text.lastIndexOf(open, pos);
      const closedBefore = open === close ? -1 : text.lastIndexOf(close, pos);
      if (left >= 0 && left > closedBefore && text.indexOf(close, pos + quote.length) >= 0) return false;
    }
    const start = Math.max(...['，', ',', '。', '！', '？', '\n', '…', '⋯'].map((c) => text.lastIndexOf(c, pos - 1))) + 1;
    const ends = ['，', ',', '。', '！', '？', '\n', '…', '⋯'].map((c) => text.indexOf(c, pos + quote.length)).filter((i) => i >= 0);
    const clause = text.slice(start, ends.length ? Math.min(...ends) : text.length);
    if (/是.{0,10}的事[儿情]?/u.test(clause)) return false;
    // Prefix before the first physical-state word must be an explicit self or
    // a natural omitted-subject status phrase; an unrecognized subject is not guessed.
    const signal = bodySignalIndex(quote, symptom);
    if (signal < 0 || !SELF_HEAD.test(text.slice(start, pos + signal))) return false;
    // Multi-clause quotes must not include another person's state after the first.
    if (quote.includes('，') || quote.includes(',')) {
      const parts = quote.split(/[，,]/u);
      if (parts.some((part) => { const i = bodySignalIndex(part, symptom); return i >= 0 && !SELF_HEAD.test(part.slice(0, i)); })) return false;
    }
  }
  return found;
}

module.exports = { statusEvidenceClauses, statedLabel, hasMealEvidence, MEAL_PLACEHOLDER,
  normalizeSaidAt, hasBodySelfEvidence };
