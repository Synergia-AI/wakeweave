// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../core/contracts/runtime-identity.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { isPathWithinRoots } = require('../safety/safety.cjs');
const { fsyncDirectoryFor } = require('../core/history/conversation-history.js');
const { zonedWallClock } = require('../core/history/memory-time.js');
const { PRODUCTION_MEMORY_POLICY } = require('../core/config/production-memory-policy.js');

// ---------- 工具：write_diary（五.2：不接受路径参数，文件名由桥生成并 sanitize） ----------
function buildWriteDiaryTool(diaryDir, memoryPolicy = PRODUCTION_MEMORY_POLICY) {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'write_diary',
        description: '在专属日记目录写一篇日记',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '日记标题（可选，用于文件名）' },
            date: { type: 'string', description: '日期，格式 YYYYMMDD；不确定今天的真实日期就省略此参数，系统会自动用当天（不要凭猜测填日期）' },
            content: { type: 'string', description: '日记正文（markdown）' },
          },
          required: ['content'],
        },
      },
    },
    async execute(args) {
      if (!diaryDir) return { error: '日记目录未配置' };
      const content = String(args?.content || '');
      if (!content.trim()) return { error: '日记正文不能为空' };

      const rawDate = String(args?.date || '').replace(/[^0-9]/g, '').slice(0, 8);
      // 缺省日期原来取 UTC， 0–8 点写的记到前一天，同标题还盖掉前一天那篇；改按记忆策略的时区取当地日历日。
      const dateStr = rawDate.length === 8 ? rawDate
        : zonedWallClock(Date.now(), memoryPolicy).toISOString().slice(0, 10).replace(/-/g, '');
      const rawTitle = String(args?.title || '').trim();
      const safeTitle = rawTitle ? `_${rawTitle.replace(/[^\p{L}\p{N}_-]/gu, '').slice(0, 40)}` : '';
      const filename = `${runtimeName('diaryFilePrefix')}${dateStr}${safeTitle}.md`;
      const targetPath = path.resolve(path.join(diaryDir, filename));

      if (!isPathWithinRoots(targetPath, [diaryDir], diaryDir)) {
        return { error: '生成的文件名逃出了日记目录范围，已拒绝写入' };
      }
      try {
        // 日记目录配置了默认 ACL。写完再 chmod 0600 会压空 ACL 的 mask，使同步进程无法读取新日记。
        // 0660 让组能读，其他人仍看不见。
        fs.mkdirSync(diaryDir, { recursive: true, mode: 0o770 });
        const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
        fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o660 });
        const fd = fs.openSync(tmp, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, targetPath);
        fs.chmodSync(targetPath, 0o660);
        fsyncDirectoryFor(targetPath);
        return { success: true, path: targetPath };
      } catch (error) {
        return { error: `写入失败：${error.message}` };
      }
    },
  };
}

module.exports = { buildWriteDiaryTool };
