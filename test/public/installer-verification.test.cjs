// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const blocks = file => [...read(file).matchAll(/```sh\n([\s\S]*?)```/gu)].map(match => match[1].trim());
const placeholder = 'paste-the-trusted-installer-sha256';
const bytes = `echo started >> started
for last do :; done
if [ "$#" -gt 0 ]; then echo '{}' > "$last"; fi
`;
const hash = text => createHash('sha256').update(text).digest('hex');
const digest = hash(bytes);

function run(t, script, platform, { checksum = placeholder, python = true, download = 0, sums = '' } = {}) {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'verify-install-'));
  t.after(() => temp.remove());
  const cwd = temp.path;
  const bin = path.join(cwd, 'bin');
  fs.mkdirSync(bin);
  // 不继承网络客户端或真实部署环境，缺校验工具时也没有宿主命令兜底。
  for (const name of ['mktemp', 'sh', 'rm', 'rmdir', 'ln', 'tr', 'sed', 'cat', ...(python ? ['python3'] : [])]) {
    const target = process.env.PATH.split(path.delimiter).map(dir => path.join(dir, name)).find(f => fs.existsSync(f));
    fs.symlinkSync(target, path.join(bin, name));
  }
  if (python === 'warning') {
    fs.unlinkSync(path.join(bin, 'python3'));
    fs.writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\necho WARNING >&2\nexit 0\n', { mode: 0o700 });
  }
  const program = `
curl() {
  for file do :; done
  printf '%s' "$BYTES" > "$file"
  return "$DOWNLOAD"
}
# 两种替身对格式正确的行都要核对摘要。只有坏行的退出码不同。
sha256sum() {
  if [ "$2" = SHA256SUMS ]; then
    line=$(cat SHA256SUMS)
    [ "$line" != "$VALID_SUMS" ] || return 0
  else
    IFS= read -r line
    case "$line" in
      "$DIGEST  "*|"$UPPER  "*) return 0 ;;
      "$WRONG  "*) return 1 ;;
    esac
  fi
  echo 'WARNING: 1 line is improperly formatted' >&2
  [ "$PLATFORM" = macOS ]
}
shasum() { shift 2; sha256sum "$@"; }
node() { echo example/project; }
gh() {
  if [ "$1" = attestation ]; then return 0; fi
  while [ "$1" != --dir ]; do shift; done
  printf '%s' "$BYTES" > "$2/install.sh"
  printf archive > "$2/source.tar.gz"
  printf '%s' "$SUMS" > "$2/SHA256SUMS"
}
${script.replace(placeholder, checksum)}`;
  const interactive = platform === 'zsh';
  const result = spawnSync(interactive ? '/bin/zsh' : '/bin/sh', interactive ? ['-fi'] : ['-c', program], {
    cwd, input: interactive ? program + '\nexit $?\n' : 'v1.2.3\n', encoding: 'utf8', timeout: 10000,
    env: { PATH: bin, HOME: cwd, TMPDIR: cwd, AGENT_DEPLOY_ROOT: cwd, OPENSSL_CONF: '/dev/null',
      DIGEST: digest, UPPER: digest.toUpperCase(), WRONG: '0'.repeat(64), PLATFORM: platform, BYTES: bytes,
      DOWNLOAD: String(download), SUMS: sums, VALID_SUMS: validSums.trimEnd() },
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return { ...result, cwd, files: fs.readdirSync(cwd).filter(name => name !== 'bin') };
}

const validSums = `${digest}  install.sh\n${hash('archive')}  source.tar.gz\n`;
const site = JSON.parse(read('site/site.json'));
const published = fs.existsSync(path.join(root, 'public-export.lock.json'));
for (const suffix of ['', '.en']) {
  const guide = 'docs/guide/install' + suffix + '.md';
  const readme = 'README' + suffix + '.md';
  const page = suffix ? 'site/en/index.html' : 'site/index.html';
  const downloads = file => blocks(file).filter(block => block.includes(placeholder));
  const paths = [readme, guide];
  if (published) paths.push(page);

  for (const file of paths) {
    const scripts = file === page ? [site.installCommand] : downloads(file);
    test(file + ' 的可复制命令齐全', () => {
      assert.equal(scripts.length, file === page ? 1 : 2);
      if (file === page) {
        const [verify, code] = [...read(page).matchAll(/<pre><code>([\s\S]*?)<\/code><\/pre>/gu)]
          .map(match => match[1].replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&#39;', "'")
            .replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
        assert.equal(verify, blocks(guide).find(block => block.includes('gh attestation verify')));
        assert.equal(code, scripts[0]);
        assert.equal(scripts[0], downloads(readme)[0]);
      }
    });
    for (const [index, script] of scripts.entries()) {
      for (const platform of ['GNU', 'macOS']) {
        test(`${file} 命令 ${index + 1} 在 ${platform} 上拒绝坏摘要且不留半装文件`, t => {
          for (const options of [{}, { checksum: '' }, { checksum: 'g'.repeat(64) },
            { checksum: digest + '0' }, { checksum: '0'.repeat(64) }, { checksum: digest, python: false },
            { checksum: digest, download: 7 }]) {
            const result = run(t, script, platform, options);
            const info = JSON.stringify({ options, files: result.files, stderr: result.stderr });
            assert.notEqual(result.status, 0, info);
            assert.deepEqual(result.files, [], info);
          }
        });
      }
      test(`${file} 命令 ${index + 1} 对正确摘要只执行约定步骤`, t => {
        const result = run(t, script, 'GNU', { checksum: digest.toUpperCase() });
        assert.equal(result.status, 0, result.stderr);
        if (file === guide) {
          assert.deepEqual(result.files, ['install.sh']);
          assert.equal(fs.readFileSync(path.join(result.cwd, 'install.sh'), 'utf8'), bytes);
        } else {
          assert.equal(fs.readFileSync(path.join(result.cwd, 'started'), 'utf8'), 'started\n');
        }
      });
    }
  }

  test(guide + ' 交互式 zsh 粘贴命令不会触发历史展开', { skip: !fs.existsSync('/bin/zsh') }, t => {
    for (const file of paths) {
      const script = file === page ? site.installCommand : downloads(file)[0];
      const pasted = run(t, script, 'zsh', { checksum: digest });
      assert.equal(pasted.status, 0, pasted.stderr);
      assert.doesNotMatch(pasted.stderr, /no such event|event not found/u);
      assert.ok(pasted.files.includes(file === guide ? 'install.sh' : 'started'), file);
    }
  });

  test(guide + ' 校验进程只警告且退出零时也不得继续', t => {
    for (const file of paths) {
      const command = file === page ? site.installCommand : downloads(file)[0];
      const failed = run(t, command, 'macOS', { checksum: '0'.repeat(64), python: 'warning' });
      assert.notEqual(failed.status, 0, file);
      assert.deepEqual(failed.files, []);
    }
  });

  test(guide + ' 三个来源证明通过后仍严格核对两件附件', t => {
    const command = blocks(guide).find(block => block.includes('gh attestation verify'));
    for (const sums of ['', validSums.split('\n')[0], validSums + 'bad\n',
      validSums.replace(digest, '0'.repeat(64)), validSums.replace(hash('archive'), '0'.repeat(64))]) {
      const failed = run(t, command, 'macOS', { sums });
      assert.notEqual(failed.status, 0, failed.stdout);
      assert.ok(!failed.stdout.includes(failed.cwd));
      assert.deepEqual(failed.files, []);
    }
    for (const python of [false, 'warning']) {
      const missing = run(t, command, 'macOS', { sums: validSums, python });
      assert.notEqual(missing.status, 0);
      assert.deepEqual(missing.files, []);
    }
    const ok = run(t, command, 'macOS', { sums: validSums });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.files.length, 1);
    const directory = path.join(ok.cwd, ok.files[0]);
    assert.ok(ok.stdout.includes(directory));
    assert.deepEqual(fs.readdirSync(directory).sort(), ['SHA256SUMS', 'install.sh', 'source.tar.gz']);
  });
}
