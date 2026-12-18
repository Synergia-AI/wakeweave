// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const { lockName, plainPath, sha256 } = require('./agent-public-lock.cjs');

// 按文件与整行登记，每条至多豁免一次。保留协议、提示词、磁盘数据和共用夹具的既有字节。
const compatibility = [
  ["channels/telegram/group/group-rate-limit.cjs", "a3f1647d8fd1f7abae17d13dff3f26b2e6c3a71d9c7aed6657af3e0d38edabff", "现有 Telegram 限流状态目录"],
  ["channels/telegram/media/attachment-adapter.cjs", "63cf32b35d7dd48a9d9d745f485df8f71fe582283b3ad2039e656c013dbb8a36", "附件下载错误码"],
  ["channels/telegram/media/attachment-message.cjs", "7f1549a47d997657401b14a9cad5fc097f4682553244120574e626569b6f2175", "传给模型的附件提示词"],
  ["channels/telegram/transport/bridge-owner-edits.cjs", "10c5a1c81ee68f1e18558d3f92053cb6f8bdf2ca5a5bd952b33e31d666f9a3ea", "既有推理和投递恢复错误码"],
  ["core/config/memory-policy.js", "7c01956f8e0a8b616bf068acb8f79ccdc72e792db9dc78849b985ca79c1b8d00", "现有记忆锁、落盘记录类型与来源枚举"],
  ["core/config/memory-policy.js", "31b7ef479e13c1e5d7ab449a4aa8d34f7298bdd244764b958a8489d859a35d4d", "现有记忆锁、落盘记录类型与来源枚举"],
  ["core/config/memory-policy.js", "d7bbdfcee2aa5afdbfad707ccbc173101cecf4e8a008f3624adf24916449678f", "现有记忆锁、落盘记录类型与来源枚举"],
  ["core/config/memory-policy.js", "e1c5cbf7f14a5bc68919ddaf6bf32612a543665693ce02e636e12057173da344", "现有记忆锁、落盘记录类型与来源枚举"],
  ["core/config/memory-policy.js", "eee0b69e19ebbbb83bf895a01ae578690a59ce40f0284733608d800a1e3b82fe", "现有记忆锁、落盘记录类型与来源枚举"],
  ["core/config/memory-policy.js", "f79b8c7a9c8e3b15cba73a326c8ee8625a18d5a01a7e6c3e4e68f90f49db20a4", "现有记忆锁、落盘记录类型与来源枚举"],
  ["core/durable/durable-error-policy.js", "6ac1a26ea08801c62293603541c77f2a6837226fae93feadd6aabe41820b9943", "既有推理和投递恢复错误码"],
  ["memory/cards/period/memory-card-files.js", "50d24334997fbdb57330c7c98f18a526432937879a9dd308f67339cd0755dace", "记忆锁超时错误码"],
  ["memory/context/control-plane-boundary.js", "563d423d6e9c13f1d06858cd30b9ddfbd49bdfa4af1e82f290fd96892d6b6cd5", "已存档的 Telegram 响应契约标记"],
  ["memory/semantic/semantic-memory-store.js", "5cf5eb069bca053b694097b27d97e18301a569e75efbe752731720f39da03868", "现有语义记忆的落盘类型"],
  ["memory/semantic/semantic-memory-store.js", "3618ab840b7213e5b8075be87a14add59bd761e7f54031b8dc91c2288c99cc99", "现有语义记忆的落盘类型"],
  ["shared/test-fixtures/fictional-cast.cjs", "9805e644e97b292c9e978d98cbe11e9337d16543589fc0cee7a64f845cb75c87", "共用测试夹具对旧宿主的固定服务名与目录"],
  ["shared/test-fixtures/fictional-cast.cjs", "bb2127c87e6194d392b1575a31edfffe0230d3505c6aeb5103e58e59f873b41e", "共用测试夹具对旧宿主的固定服务名与目录"],
];

// 旧工作名只允许留在明确标注的迁移章节；正式名 WakeWeave 不命中此检查。
const workingName = /(?<![a-z0-9])te[t]her(?![a-z0-9])/iu;
const legacySectionHeading = new RegExp(
  `^(#{1,6})[ \\t]+(?:从\\s+${workingName.source}\\s+到\\s+|From\\s+${workingName.source}\\s+to\\s+)`, 'iu');
const legacyHtmlSection = /<section\b[^>]*\bid=(["'])(?:naming|migration)\1/iu;

function legacySectionLines() {
  let markdownLevel = 0;
  let html = false;
  return line => {
    const heading = /^(#{1,6})[ \t]+/u.exec(line);
    if (heading && legacySectionHeading.test(line)) {
      markdownLevel = heading[1].length;
    } else if (markdownLevel && heading && heading[1].length <= markdownLevel) {
      markdownLevel = 0;
    }
    let allowed = markdownLevel > 0;
    if (legacyHtmlSection.test(line)) html = true;
    if (html) {
      allowed = true;
      if (/<\/section>/iu.test(line)) html = false;
    }
    return allowed;
  };
}

function scanWorkingNames(root) {
  const read = file => fs.readFileSync(plainPath(root, file), 'utf8');
  const { files } = JSON.parse(read(lockName));
  const allowed = new Map(compatibility.map(([file, digest, reason]) => [file + '\0' + digest, reason]));
  const hits = [];
  const accepted = [];
  const legacy = [];
  for (const file of [lockName, ...files.map(entry => entry.path)]) {
    if (workingName.test(file)) hits.push({ file, line: 0 });
    const inLegacySection = legacySectionLines();
    for (const [index, line] of read(file).split(/\r?\n/u).entries()) {
      const legacyLine = inLegacySection(line);
      if (!workingName.test(line)) continue;
      const key = file + '\0' + sha256(line);
      const match = { file, line: index + 1 };
      const reason = allowed.get(key);
      if (reason) {
        allowed.delete(key);
        accepted.push({ ...match, reason });
      } else if (legacyLine) {
        legacy.push({ ...match, reason: '旧工作名迁移说明' });
      } else {
        hits.push(match);
      }
    }
  }
  return { hits, accepted, legacy };
}

if (require.main === module) {
  try {
    if (process.argv.length !== 3) throw new Error('用法：node check-release-names.cjs <导出目录>');
    const { hits, accepted, legacy } = scanWorkingNames(process.argv[2]);
    for (const { file, line } of hits) console.log(`未登记工作名\t${file}:${line}`);
    console.log(`未登记工作名 ${hits.length} 处，兼容登记命中 ${accepted.length} 处，迁移说明 ${legacy.length} 处`);
    process.exitCode = hits.length ? 1 : 0;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

module.exports = { scanWorkingNames, workingName };
