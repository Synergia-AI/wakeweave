// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { lockName } = require('../../apps/scripts/export/agent-public-lock.cjs');
const { scanWorkingNames, workingName } = require('../../apps/scripts/export/check-release-names.cjs');

const root = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const isExport = fs.existsSync(path.join(root, lockName));

test('公开安装器、Compose、包名和站点使用同一份发布参数', { skip: !isExport }, () => {
  const release = JSON.parse(read('release/public/release.json'));
  const site = JSON.parse(read('site/site.json'));
  assert.equal(release.productName, 'WakeWeave');
  assert.equal(release.repositorySlug, 'wakeweave');
  assert.equal(release.organizationName, 'WakeWeave Project');
  assert.equal(release.homepageUrl, 'https://non-standard-protocol.space/wakeweave/');
  assert.equal(JSON.parse(read('package.json')).name, release.repositorySlug);
  assert.equal(site.productName, release.productName);
  assert.equal(site.organizationName, release.organizationName);
  assert.equal(site.siteOrigin + site.siteRootPath, release.homepageUrl);
  assert.deepEqual(Object.fromEntries(Object.entries(site.repositories).map(([key, value]) => [key, value.url])),
    release.repositories);
  assert.ok(site.installCommand.includes(release.installScriptUrl));
  const installer = read('deploy/install/install.sh');
  assert.ok(installer.includes(`/${release.repositorySlug}\n`));
  assert.ok(installer.includes(`project=${release.composeProject}-$suffix`));
  assert.ok(installer.includes(release.releaseArchiveUrl));
  assert.ok(installer.includes(`    release_signature_url='${release.releaseSignatureUrl || ''}'\n`));
  assert.ok(installer.includes(`    release_signing_public_key='${String(release.releaseSigningPublicKey || '').trim()}'\n`));
  const issueConfig = read('.github/ISSUE_TEMPLATE/config.yml');
  assert.ok(issueConfig.includes(`url: ${release.repositories.agent}/security/advisories/new\n`));
  const compose = read('deploy/docker/compose.yaml');
  assert.ok(compose.includes(`:-${release.composeProject}}`));
  assert.ok(compose.includes(`image: "${release.dockerImage}"`));
  const names = scanWorkingNames(root);
  assert.deepEqual(names.hits, []);
  assert.ok(names.accepted.length > 0);
  assert.ok(names.legacy.length > 0);
  const oldName = 'Te' + 'ther';
  const readme = read('README.md');
  assert.ok(readme.includes(`## 从 ${oldName} 到 WakeWeave`));
  assert.ok(readme.includes('| 总项目 | WakeWeave | 织迹 |'));
  assert.ok(readme.includes('WakeWarp'));
  assert.ok(readme.includes('WakeWeft'));
  assert.equal(workingName.test(release.productName), false);
});
