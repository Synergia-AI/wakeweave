// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { collapseExactRepeatedText } = require('../../core/text/derived-text-integrity.js');

async function proofreadFoldSummary({ sourceText, summaryText, roundCount = null }, { fold, log }) {
  const source = String(sourceText || '').trim();
  const summary = String(summaryText || '').trim();
  if (!source || !summary) return { changed: false };
  const messages = [
    {
      role: 'system',
      content: '你在校对一段对话摘要。下面给出这段对话的原文，以及据此生成的摘要。\n'
        + '原文是唯一权威。规则：\n'
        + '1. 只改两种问题：与原文**明确矛盾**的内容，以及原文里根本没有、被凭空写出来的内容。\n'
        + '2. 原文里有、摘要没写的，**不算错**，不要补进去——摘要本来就该比原文短。\n'
        + '3. 不要扩写、不要润色、不要改语气、不要改格式、不要改标题行；原摘要里的每一节（包括「未收尾」那一节）都要原样保留。\n'
        + '4. 没有以上两类问题，就只输出 NO_CHANGE 这一个词。\n'
        + '5. 有问题时，直接输出修正后的完整摘要，不要加任何说明。',
    },
    {
      role: 'user',
      content: `【原文${roundCount ? `（${roundCount} 轮）` : ''}】\n${source}\n\n`
        + `【待校对的摘要】\n${summary}`,
    },
  ];
  const data = await fold(messages, { usagePurpose: 'fold-proofread' });
  const choice = data?.choices?.[0];
  const rawOutput = typeof choice?.message?.content === 'string' ? choice.message.content.trim() : '';
  const collapsed = collapseExactRepeatedText(rawOutput);
  // 模型可能把待校对区的标签回抄到修订稿开头。保存前剥掉这个重复标签，避免污染摘要。
  const output = collapsed.text.replace(/^(?:\s*【待校对的摘要】\s*\n)+/, '').trim();
  if (!output || choice?.finish_reason === 'length') {
    throw new Error(`摘要校对没有完整结果（finish_reason=${choice?.finish_reason || 'null'}）`);
  }
  if (/^NO_CHANGE$/i.test(output)) return { changed: false };
  if (collapsed.copies > 1) {
    log(`[fold-proofread] 校对模型返回 ${collapsed.copies} 份完全相同正文，提交前无损收敛为一份`);
  }
  // 校对结果异常短 = 多半是模型没照做（把摘要压成一句话），宁可不改。
  if (output.length < Math.floor(summary.length * 0.5)) {
    // 回到既有的五次重试/unchecked 合同，不能把拒收的候选登记成 clean。
    throw new Error('摘要校对输出显著短于原摘要，未接受这份校对结果');
  }
  // 未收尾段是下一轮接话所需的线索，校对稿漏掉这节时不采用。
  if (/未收尾/.test(summary) && !/未收尾/.test(output)) {
    throw new Error('摘要校对稿丢了「未收尾」一节，未接受这份校对结果');
  }
  return { changed: true, text: output, reason: 'summary-source-conflict' };
}

async function correctFoldSummary({ summaryText, verifiedText, roundCount = null }, { fold, log }) {
  const summary = String(summaryText || '').trim();
  const facts = String(verifiedText || '').trim();
  if (!summary || !facts) return { changed: false };
  const messages = [
    {
      role: 'system',
      content: '你在校对一段对话摘要。下面给出同一段对话里经过独立核验的事实。\n'
        + '规则：\n'
        + '1. 只改动与已核验事实**明确矛盾**的地方，其余一字不动。\n'
        + '2. 事实里没提到的内容不算矛盾，保留原样，不要删。\n'
        + '3. 不要扩写、不要润色、不要改变语气或格式。\n'
        + '4. 如果没有任何矛盾，只输出 NO_CHANGE 这一个词。\n'
        + '5. 有矛盾时，直接输出修正后的完整摘要，不要加任何说明。',
    },
    {
      role: 'user',
      content: `【已核验事实】\n${facts}\n\n`
        + `【待校对摘要${roundCount ? `（${roundCount} 轮）` : ''}】\n${summary}`,
    },
  ];
  const data = await fold(messages, { usagePurpose: 'fold-correction' });
  const output = String(data?.choices?.[0]?.message?.content || '').trim();
  if (!output || /^NO_CHANGE$/i.test(output)) return { changed: false };
  // 校对结果异常短 = 多半是模型没照做（把摘要压成一句话），宁可不改。
  if (output.length < Math.floor(summary.length * 0.5)) {
    log('[fold-correct] 校对输出显著短于原文，判为不可信，保持原摘要');
    return { changed: false };
  }
  return { changed: true, text: output, reason: 'verified-fact-conflict' };
}

module.exports = { proofreadFoldSummary, correctFoldSummary };
