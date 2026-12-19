#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { codeRoot } = require('../../../core/config/deploy-root.js');
const { lockName, verifyPublicLock } = require('./agent-public-lock.cjs');
const { scanWorkingNames, workingName } = require('./check-release-names.cjs');
const { releaseRepositories, checkRepositoryGuides } = require('./release-repositories.cjs');

function verifyExactFiles(root) {
  const lock = JSON.parse(fs.readFileSync(path.join(root, lockName), 'utf8'));
  const expected = new Set([lockName, ...lock.files.map(entry => entry.path)]);
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const file = path.relative(root, path.join(entry.parentPath, entry.name));
    if (!entry.isFile() || !expected.delete(file)) throw new Error(`归档含发行锁未登记的文件：${file}`);
  }
  if (expected.size) throw new Error('归档缺少锁定文件');
}

function verifyTag(root) {
  // 只在打包器解出的干净归档中要求集合完全相等，开发检出允许存在生成物。
  verifyExactFiles(root);

  const release = JSON.parse(fs.readFileSync(path.join(root, 'release/public/release.json'), 'utf8'));
  if (workingName.test(JSON.stringify(release)) || scanWorkingNames(root).hits.length) {
    throw new Error('正式发布不能使用旧工作名。请确认正式名称和发布参数，清除未登记的旧名后重新导出。');
  }
  const homepage = URL.parse(release.homepageUrl);
  if (homepage?.protocol !== 'https:' || /(?:^|\.)invalid\.?$/iu.test(homepage.hostname)) {
    throw new Error('正式发布须填写有效的 HTTPS 首页，不能使用占位地址');
  }
  for (const file of ['CHANGELOG.md', 'docs/release-notes.md', 'docs/release-notes.en.md']) {
    if (/vX\.Y\.Z|YYYY-MM-DD/u.test(fs.readFileSync(path.join(root, file), 'utf8'))) {
      throw new Error(`${file} 还留着版本号或日期占位，请按 docs/release.md 填好后重新导出`);
    }
  }
  const agent = releaseRepositories(release).agent.url;
  checkRepositoryGuides(file => fs.readFileSync(path.join(root, file), 'utf8'));
  const repo = process.env.GITHUB_REPOSITORY;
  if ((repo && agent.toLowerCase() !== `https://github.com/${repo.toLowerCase()}`)
      || release.installScriptUrl !== agent + '/releases/latest/download/install.sh'
      || release.releaseArchiveUrl !== agent + '/releases/latest/download/source.tar.gz') {
    throw new Error('主仓、仓库标识和发行附件地址须与发布仓库一致');
  }
  const script = fs.readFileSync(path.join(root, 'deploy/install/install.sh'), 'utf8');
  if (!script.includes(`    release_repository='${agent}'\n`)
      || !script.includes(`    if [ -z "$release_url$git_url" ]; then release_url='${release.releaseArchiveUrl}'; fi\n`)) {
    throw new Error('安装器默认地址与主仓发行参数不一致');
  }
  const sigUrl = String(release.releaseSignatureUrl || '');
  const sigKey = String(release.releaseSigningPublicKey || '').trim();
  if (Boolean(sigUrl) !== Boolean(sigKey)) {
    throw new Error('release.json 签名地址与签名公钥必须成对配置');
  }
  if (!script.includes(`    release_signature_url='${sigUrl}'\n`)) {
    throw new Error('安装器签名地址与 release.json 不一致');
  }
  if (sigKey) {
    const keyBlock = `    release_signing_public_key='${sigKey}'\n`;
    if (!script.includes(keyBlock)) {
      throw new Error('安装器签名公钥与 release.json 不一致');
    }
  } else if (!script.includes("    release_signing_public_key=''\n")) {
    throw new Error('安装器签名公钥未清空，与 release.json 不一致');
  }
}

try {
  const mode = process.argv[2];
  const tag = mode === '--tag';
  const strictFiles = mode === '--strict-files';
  const root = (tag || strictFiles) && process.argv[3] ? process.argv[3] : codeRoot();
  const count = verifyPublicLock(root);
  if (tag) verifyTag(root);
  else if (strictFiles) verifyExactFiles(root);
  console.log(`公开快照字节、大小和权限验证通过，共 ${count} 份锁定文件`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
