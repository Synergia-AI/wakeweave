// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { codeRoot } = require('../../../core/config/deploy-root.js');

const root = codeRoot();
const system = name => process.env.PATH.split(path.delimiter).map(dir => path.join(dir, name))
  .find(file => fs.existsSync(file));
const claim = '15'.padStart(48, '0');
// 公开包的安装器带着正式发布公钥和签名地址。用例从未签名的安装器出发，验签分支由专门的用例注入合成钥匙。
const installer = fs.readFileSync(path.join(root, 'deploy/install/install.sh'), 'utf8')
  .replace(/^ {4}release_signature_url='[^'\n]*'$/mu, "    release_signature_url=''")
  .replace(/^ {4}release_signing_public_key='[^']*'$/mu, "    release_signing_public_key=''");

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-install-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  const logFile = path.join(directory, 'calls');
  fs.mkdirSync(bin);
  const log = () => fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n') : [];
  function fake(name, code) {
    fs.writeFileSync(path.join(bin, name),
      `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> "$FIXTURE_LOG"\n${code}\n`, { mode: 0o700 });
  }
  fake('docker', '[ "$*" = "compose version" ] && exit "${FIXTURE_COMPOSE_RESULT:-0}"; exit 97');
  fake('curl', 'exit 98');
  function run(args, extra = {}, piped = true, script = installer, tty = false, trace = false) {
    // 完全隔离真实二进制。sh 是绝对路径，文字处理工具只链接本系统副本。
    for (const name of ['sed', 'tr', 'mkdir', 'rmdir', 'mktemp', 'od', 'cp', 'mv', 'find', 'unlink', 'tar', 'tail', 'python3', 'openssl', 'git']) {
      const file = path.join(bin, name);
      if (fs.existsSync(file)) continue;
      const executable = system(name);
      if (executable) fs.symlinkSync(executable, file);
    }
    // 不走管道时按文件执行；脚本和磁盘上的安装器不同（例如去掉了正式公钥），就执行测试目录里的副本。
    let file = path.join(root, 'deploy/install/install.sh');
    if (!piped && script !== fs.readFileSync(file, 'utf8')) {
      file = path.join(directory, 'install.sh');
      fs.writeFileSync(file, script, { mode: 0o700 });
    }
    const shellArgs = [...(trace ? ['-x'] : []), ...(piped ? ['-s', '--'] : [file]), ...args];
    const env = { PATH: bin, HOME: directory, OPENSSL_CONF: '/dev/null', FIXTURE_LOG: logFile,
      WAKEWEAVE_RELEASE_URL: 'https://releases.example.invalid/publish.tar.gz', ...extra };
    if (tty) return spawnSync(system('python3'), ['-I', '-c', `
import errno
import os
import pty
import subprocess
import sys

try:
    master, slave = pty.openpty()
except OSError as error:
    print(error, file=sys.stderr)
    sys.exit(124)
with subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave) as child:
    os.close(slave)
    while True:
        try:
            data = os.read(master, 4096)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break
        if not data:
            break
        sys.stdout.buffer.write(data)
    sys.exit(child.wait())
`, '/bin/sh', ...shellArgs], { encoding: 'utf8', env, timeout: 20_000 });
    return spawnSync('/bin/sh', shellArgs, {
      input: piped ? script : undefined, encoding: 'utf8',
      env,
    });
  }
  return { directory, bin, run, log, fake };
}

// 合成发行包的文件清单，格式与正式导出相同。
function writeList(source) {
  const files = ['Dockerfile', 'compose.yaml', 'Caddyfile'].map(name => {
    const file = `deploy/docker/${name}`;
    const bytes = fs.readFileSync(path.join(source, file));
    return { path: file, mode: '0644', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  fs.writeFileSync(path.join(source, 'public-export.lock.json'), JSON.stringify({ version: 1, files }));
}

function publication(f) {
  const source = path.join(f.directory, 'publish');
  const files = path.join(source, 'deploy/docker');
  fs.mkdirSync(files, { recursive: true });
  for (const name of ['Dockerfile', 'compose.yaml', 'Caddyfile']) {
    fs.copyFileSync(path.join(root, 'deploy/docker', name), path.join(files, name));
  }
  writeList(source);
  const archive = path.join(f.directory, 'public.tar.gz');
  const tar = ['/usr/bin/tar', '/bin/tar'].find(program => fs.existsSync(program));
  assert.equal(spawnSync(tar, ['-czf', archive, '-C', source, '.']).status, 0);
  f.fake('curl', `
while [ "$1" != -o ]; do url=$1; shift; done
case $url in
  *.sig) cp "$FIXTURE_SIGNATURE" "$2" ;;
  *) cp "$FIXTURE_ARCHIVE" "$2" ;;
esac`);
  f.fake('docker', `
case " $* " in
  *" compose version "*) exit 0 ;;
  *" build "*) [ -f "$WAKEWEAVE_BUILD_CONTEXT/deploy/docker/Dockerfile" ]; exit $? ;;
  *" up "*) exit 0 ;;
  *" exec "*) printf '%048d\n' 15 ;;
  *) exit 97 ;;
esac`);
  const digest = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  return { archive, source, tar, vars: { FIXTURE_ARCHIVE: archive, RELEASE_SHA256: digest } };
}

function releaseSummary({ provenance = false, signature = false, git = false } = {}) {
  return [
    ...(git ? ['SHA-256 未验证（使用 Git 源码）。', 'SHA-256 not verified (Git source used).']
      : ['SHA-256 摘要已校验', 'SHA-256 verified.']),
    ...(git ? ['GitHub 构建溯源未验证（使用 Git 源码）。', 'GitHub build provenance not verified (Git source used).']
      : provenance ? ['GitHub 构建溯源已验证。', 'GitHub build provenance verified.']
        : ['GitHub 构建溯源未验证（未启用）。', 'GitHub build provenance not verified (not requested).']),
    ...(git ? ['分离签名未验证（使用 Git 源码）。', 'Detached signature not verified (Git source used).']
      : signature ? ['分离签名已验证。', 'Detached signature verified.']
        : ['分离签名未验证（未配置公钥）。', 'Detached signature not verified (no signing key configured).']),
    '',
  ].join('\n');
}

module.exports = { root, system, claim, installer, fixture, writeList, publication, releaseSummary };
