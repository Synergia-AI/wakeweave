// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { installer, fixture, writeList, publication } = require('./installer-fixture.cjs');

// 每个反例都要停在构建之前，用中英文说清出了什么事、接下来做什么，并且不留半装目录。
function refused(f, result, reason, next) {
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, reason);
  assert.match(result.stderr, next);
  assert.match(result.stderr, /[Ii]nstallation stopped|[Nn]othing existing was changed/u);
  assert.doesNotMatch(result.stderr, /Traceback|^\s+at |unbound variable/mu);
  assert.ok(f.log().every(call => !call.includes(' build ') && !call.includes(' up ')));
  assert.equal(fs.existsSync(path.join(f.directory, 'wakeweave')), false, '失败后留下了安装目录');
}

const repack = (source, tar, archive) => {
  assert.equal(spawnSync(tar, ['-czf', archive, '-C', source, '.']).status, 0);
  return createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
};

function signing(t) {
  const f = fixture(t);
  const release = publication(f);
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = publicKey.export({ format: 'pem', type: 'spki' }).trim();
  const signature = path.join(f.directory, 'archive.sig');
  fs.writeFileSync(signature, sign('sha256', fs.readFileSync(release.archive), privateKey));
  const withUrl = installer.replace("release_signature_url=''", "release_signature_url='https://fixture.invalid/archive.sig'");
  const withKey = script => script.replace("release_signing_public_key=''", () => `release_signing_public_key='${pem}'`);
  return { f, release, signature, withUrl, withKey, env: { ...release.vars, FIXTURE_SIGNATURE: signature } };
}

test('下载中途断开时停下，提示检查网络后重跑', t => {
  const f = fixture(t);
  const { vars } = publication(f);
  f.fake('curl', 'while [ "$1" != -o ]; do shift; done; printf partial > "$2"; echo "curl: (18) transfer closed" >&2; exit 18');
  refused(f, f.run([], vars), /发布包下载失败或没下完整/u, /检查网络和磁盘空间后重跑/u);
});

test('下载报成功但字节不全时，由摘要拦下', t => {
  const f = fixture(t);
  const { archive, vars } = publication(f);
  fs.writeFileSync(archive, fs.readFileSync(archive).subarray(0, 200));
  refused(f, f.run([], vars), /SHA-256 mismatch/u, /可能没下完整.*到项目发行页核对/u);
});

test('只有签名地址、缺公钥，或只有公钥、缺地址，都不能继续', t => {
  const { f, withUrl, withKey, env } = signing(t);
  for (const script of [withUrl, withKey(installer)]) {
    refused(f, f.run([], env, true, script), /缺公钥或签名地址/u, /从项目发行页重新下载安装器/u);
  }
});

test('签名文件取不到或与源码包不符时停下', t => {
  const { f, signature, withUrl, withKey, env } = signing(t);
  const script = withKey(withUrl);
  fs.writeFileSync(signature, 'not a signature');
  refused(f, f.run([], env, true, script), /Release signature verification failed/u, /不要安装这个包/u);
  fs.unlinkSync(signature);
  refused(f, f.run([], env, true, script), /签名文件下载失败/u, /检查网络后重跑/u);
});

test('摘要可信但清单被改、文件被换或清单损坏时，在构建前停下', t => {
  for (const [label, change] of [
    ['deploy/docker/compose.yaml', source => fs.appendFileSync(path.join(source, 'deploy/docker/compose.yaml'), '# changed\n')],
    ['deploy/docker/Dockerfile', source => {
      const file = path.join(source, 'public-export.lock.json');
      const lock = JSON.parse(fs.readFileSync(file, 'utf8'));
      lock.files[0].sha256 = '0'.repeat(64);
      fs.writeFileSync(file, JSON.stringify(lock));
    }],
    ['清单是空的', source => fs.writeFileSync(path.join(source, 'public-export.lock.json'), '{"version":1,"files":[]}')],
    ['', source => fs.writeFileSync(path.join(source, 'public-export.lock.json'), '{')],
  ]) {
    const f = fixture(t);
    const { archive, source, tar, vars } = publication(f);
    change(source);
    const result = f.run([], { ...vars, RELEASE_SHA256: repack(source, tar, archive) });
    refused(f, result, /源码和发行清单对不上/u, /从项目发行页重新下载/u);
    assert.ok(result.stderr.includes(label));
  }
});

test('升级时遇到被改的包，旧安装一个字节都不动', t => {
  const f = fixture(t);
  const { archive, source, tar, vars } = publication(f);
  assert.equal(f.run([], vars).status, 0);
  const home = path.join(f.directory, 'wakeweave');
  const read = () => fs.readdirSync(home, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name)).sort().map(file => [file, fs.readFileSync(file, 'utf8')]);
  const before = read();
  fs.appendFileSync(path.join(source, 'deploy/docker/Dockerfile'), '# changed\n');
  const bad = f.run(['--upgrade'], { ...vars, RELEASE_SHA256: repack(source, tar, archive) });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /源码和发行清单对不上/u);
  assert.deepEqual(read(), before);
  writeList(source);
  const good = f.run(['--upgrade'], { ...vars, RELEASE_SHA256: repack(source, tar, archive) });
  assert.equal(good.status, 0, good.stderr);
});
