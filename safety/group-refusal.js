// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 群的短模板常常没有自称和政策说明。限定在直接拒答请求的定式，
// 保留讨论、引用和“我无法提供那份文件”一类普通答复。
const REQUEST_ZH = /^(?:(?:非常|很)?抱歉|对不起|不好意思)?[，,。！!\s]*(?:我(?:目前|暂时|现在)?)?(?:无法|不能|没法|不可以)(?:直接)?(?:为[你您])?(?:满足|完成|执行|处理|回答|回应|协助|配合|继续|参与|提供|生成|帮助|帮)(?:你|您|你的|您的)?(?:这|那|该|此)?(?:个|一|种|类|项)?(?:请求|要求|指令|话题|内容|对话|互动|角色扮演)(?:[，。！？,.!\s]|$)/u;
const REQUEST_EN = /^(?:(?:i(?:'m| am) )?sorry[,.!\s]+(?:but )?)?i (?:can(?:no|')t|won't|am unable to|must decline to) (?:comply with|fulfill|assist with|help with|continue|respond to|do|provide|process) (?:this|that|your request|the request)(?:[.!?,\s]|$)/iu;

function requestRefusal(text) {
  return text.length <= 1200 && (REQUEST_ZH.test(text) || REQUEST_EN.test(text.replaceAll('’', "'")));
}

// 检查原稿时只取可能是正文的部分，不以外壳能否通过契约为前提。
// 截断的 replies 和有裸换行的旧稿也要能读到 text，不能把整块当代码引用略过。
function groupCandidateBodies(value) {
  const raw = String(value ?? '').trim();
  let body = raw.replace(/^```(?:json)?\s*(?=[{[])/iu, '').replace(/\s*```$/u, '');
  if (body.includes('{') && /"replies"\s*:/u.test(body) && !body.startsWith('[')) {
    body = body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1 || undefined);
  }
  if (/^[{[]/u.test(body) && /"(?:replies|text)"\s*:/u.test(body)) {
    try {
      const data = JSON.parse(body);
      const items = Array.isArray(data) ? data : data.replies;
      if (Array.isArray(items)) return items.map(item => typeof item === 'string' ? item : item?.text).filter(Boolean);
    } catch {
      const texts = [...body.matchAll(/"text"\s*:\s*"((?:[^"\\]|\\.)*)/gu)].map(match => match[1]);
      if (texts.length) return texts;
    }
  }
  if (/^\[\s*"/u.test(body)) {
    try {
      const array = JSON.parse(body);
      if (Array.isArray(array)) return array.filter(item => typeof item === 'string');
    } catch { /* 继续检查原始正文 */ }
  }
  return null;
}

module.exports = { requestRefusal, groupCandidateBodies };
