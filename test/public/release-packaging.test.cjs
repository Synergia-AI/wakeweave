// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { lockName, verifyPublicLock } = require('../../apps/scripts/export/agent-public-lock.cjs');
const { workingName } = require('../../apps/scripts/export/check-release-names.cjs');
const releaseFile = 'release/public/release.json';
const root = path.resolve(__dirname, '../..');
const installer = 'deploy/install/install.sh';
const releasePages = ['CHANGELOG.md', 'docs/release-notes.md', 'docs/release-notes.en.md'];
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const isExport = fs.existsSync(path.join(root, lockName));

function passed(result) {
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  return result.stdout;
}

function fixture(t, { original = false, full = false } = {}) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'release-packaging-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const repo = path.join(temp, 'public');
  // 正向安装用整包，独立反例只带打包、刷锁和校验入口所需的文件。
  const required = new Set([
    '.github/workflows/verify.yml', '.github/workflows/docker.yml',
    'CHANGELOG.md', 'docs/release-notes.md', 'docs/release-notes.en.md',
    'docs/guide/connect-memory.md', 'docs/guide/connect-memory.en.md',
    'README.md', installer, releaseFile, 'deploy/docker/Dockerfile', 'apps/scripts/release/package-tag.sh',
    'core/config/deploy-root.js', 'core/config/deployment-environment.cjs',
    'core/config/deployment-environment-aliases.cjs',
  ]);
  const files = JSON.parse(read(lockName)).files.filter(({ path: file }) =>
    full || required.has(file) || file.startsWith('apps/scripts/export/'));
  for (const { path: file, mode } of [...files, { path: lockName, mode: '0644' }]) {
    const copy = path.join(repo, file);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(path.join(root, file), copy);
    fs.chmodSync(copy, Number.parseInt(mode, 8));
  }

  if (!full) fs.writeFileSync(path.join(repo, lockName), JSON.stringify({ version: 1, files }, null, 2) + '\n');
  const env = {
    PATH: process.env.PATH,
    OPENSSL_CONF: process.env.OPENSSL_CONF,
    HOME: temp,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  };
  const run = (command, args, vars = {}, cwd = repo) =>
    spawnSync(command, args, { cwd, encoding: 'utf8', env: { ...env, ...vars } });
  const git = (...args) => passed(run('git', ['-c', 'user.name=Release test', '-c', 'user.email=noreply@example.invalid', ...args]));
  function commit() {
    git('add', '--force', '--all');
    git('commit', '--allow-empty', '--quiet', '-m', '公开快照');
  }
  git('init', '--quiet', '--template=', '--initial-branch=main');
  const local = file => fs.readFileSync(path.join(repo, file), 'utf8');
  const write = (file, text) => fs.writeFileSync(path.join(repo, file), text);
  function refresh() {
    git('add', '--force', '--all');
    passed(run(process.execPath, ['apps/scripts/export/refresh-public-lock.cjs']));
  }
  // 正式参数齐全的候选也要走完标签检查；只有版本占位由各反例单独补齐。
  if (!original) {
    if (workingName.test(local(releaseFile))) {
      for (const { path: file } of files) {
        const text = local(file);
        if (!workingName.test(text)) continue;
        write(file, text.replaceAll(new RegExp(workingName.source, 'giu'),
          name => name === name.toUpperCase() ? 'LANTERN' : 'lantern'));
      }
      const config = JSON.parse(local(releaseFile));
      config.homepageUrl = config.repositories.agent + '/';
      write(releaseFile, JSON.stringify(config));
    }
    for (const file of releasePages) {
      write(file, local(file).replaceAll('vX.Y.Z', 'v1.2.3').replaceAll('YYYY-MM-DD', '2000-01-01'));
    }
    refresh();
  }
  const release = JSON.parse(local(releaseFile));
  const script = local(installer);
  commit();

  const workflow = read('.github/workflows/release.yml');
  const packaging = /^        shell: bash\n        run: (.+)$/mu.exec(workflow);
  assert.ok(packaging, '找不到发行 workflow 的打包命令');
  const pack = (tag, vars = {}) => run('bash', ['-eo', 'pipefail', '-c', packaging[1]], {
    GITHUB_REF: `refs/tags/${tag}`, RUNNER_TEMP: temp,
    GITHUB_SHA: git('rev-parse', `refs/tags/${tag}^{commit}`).trim(),
    GITHUB_REPOSITORY: new URL(release.repositories.agent).pathname.slice(1),
    ...vars,
  });
  const assets = path.join(temp, 'release-assets');
  return { temp, repo, run, git, commit, pack, assets, files, write, local, refresh, script, release };
}

test('发行 workflow 从公开标签生成三件附件，安装器可读取本地归档', { skip: !isExport }, t => {
  const f = fixture(t, { full: true });
  const { release } = f;
  const tag = 'v1.2.3/preview';
  // 配了发布公钥时，换成测试里现生成的钥匙，走一遍真实验签；没配时走未签名分支。
  const signed = Boolean(release.releaseSigningPublicKey);
  const testKey = path.join(f.temp, 'signing-key.pem');
  let original = f.script;
  if (signed) {
    passed(f.run('openssl', ['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', '-out', testKey]));
    const testPublic = passed(f.run('openssl', ['pkey', '-in', testKey, '-pubout'])).trim();
    original = f.script.replace(release.releaseSigningPublicKey.trim(), () => testPublic);
    assert.notEqual(original, f.script);
    f.write(installer, original);
    f.write(releaseFile, JSON.stringify({ ...release, releaseSigningPublicKey: testPublic + '\n' }, null, 2) + '\n');
    f.refresh();
    f.commit();
  }
  f.git('tag', '-a', tag, '-m', '发行测试');
  // 推标签后分支可继续前进。归档和附件必须取标签里的字节。
  fs.appendFileSync(path.join(f.repo, installer), '\n# 标签之后的修改\n');
  f.commit();
  passed(f.pack(tag));

  assert.deepEqual(fs.readdirSync(f.assets).sort(), ['SHA256SUMS', 'install.sh', 'source.tar.gz']);
  const checked = passed(f.run('sha256sum', ['-c', 'SHA256SUMS'], {}, f.assets));
  assert.deepEqual(checked.trim().split(/\r?\n/u).sort(), ['install.sh: OK', 'source.tar.gz: OK']);
  const script = path.join(f.assets, 'install.sh');
  const tagUrl = release.releaseArchiveUrl.replace(/latest\/download\/source\.tar\.gz$/u,
    `download/${encodeURIComponent(tag)}/source.tar.gz`);
  assert.notEqual(tagUrl, release.releaseArchiveUrl);
  const digest = createHash('sha256').update(fs.readFileSync(path.join(f.assets, 'source.tar.gz'))).digest('hex');
  const signatureUrl = release.releaseSignatureUrl.replace(/\/latest\/download\/([^/]+)$/u,
    `/download/${encodeURIComponent(tag)}/$1`);
  assert.equal(signed, signatureUrl !== release.releaseSignatureUrl);
  assert.equal(fs.readFileSync(script, 'utf8'), original.replace(release.releaseArchiveUrl, tagUrl)
    .replace(`release_signature_url='${release.releaseSignatureUrl}'`, `release_signature_url='${signatureUrl}'`)
    .replace("packaged_sha256=''", `packaged_sha256='${digest}'`));
  assert.equal(fs.statSync(script).mode & 0o777, 0o755);

  const bin = path.join(f.temp, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
case " $* " in
  *' compose version '|*' build --pull app '|*' up -d --wait '*|*' exec -T app '*) exit 0 ;;
  *) exit 97 ;;
esac
`, { mode: 0o700 });
  // 本机 curl 只许文件协议；签名地址映射到这里刚签出的本地签名。
  const signature = path.join(f.temp, 'source.tar.gz.sig');
  if (signed) {
    passed(f.run('openssl', ['dgst', '-sha256', '-sign', testKey, '-out', signature, path.join(f.assets, 'source.tar.gz')]));
  }
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh
skip=false
for a; do
  shift
  if [ "$skip" = true ]; then skip=false; continue; fi
  case "$a" in
    --proto|--proto-redir) skip=true; continue ;;
    --proto=*|--proto-redir=*|--tlsv1.2) continue ;;
  esac
  [ "$a" = '${signatureUrl}' ] && a='${pathToFileURL(signature).href}'
  set -- "$@" "$a"
done
exec /usr/bin/curl --proto "=file" "$@"
`, { mode: 0o700 });
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const installDir = path.join(f.temp, 'instance');
  const args = [script, '--dir', installDir];
  assert.ok(passed(f.run('sh', [...args, '--dry-run'], env)).includes(tagUrl));

  const archiveUrl = pathToFileURL(path.join(f.assets, 'source.tar.gz')).href;
  const slugPrefix = release.repositorySlug.toUpperCase().replaceAll(/[.-]/gu, '_');
  env[`${/^\d/u.test(slugPrefix) ? 'APP_' : ''}${slugPrefix}_RELEASE_URL`] = archiveUrl;
  const preview = passed(f.run('sh', [...args, '--dry-run'], env));
  assert.ok(preview.includes(archiveUrl));
  assert.ok(preview.indexOf("'verify_digest'") < preview.indexOf("'unpack_archive'"));
  assert.equal(fs.existsSync(installDir), false);

  // dry-run 只打印计划。用同一附件走实际解包分支，本机 curl 限制为文件协议。
  assert.match(passed(f.run('sh', args, env)), new RegExp('SHA-256 verified\\.\\n.*\\nGitHub build provenance not verified \\(not requested\\)\\.\\n.*\\n'
    + (signed ? 'Detached signature verified\\.' : 'Detached signature not verified \\(no signing key configured\\)\\.'), 'u'));
  const source = fs.readFileSync(path.join(installDir, 'source-path'), 'utf8').trim();
  assert.equal(path.basename(source), 'source');
  assert.equal(verifyPublicLock(source), f.files.length);
  assert.equal(fs.readFileSync(path.join(source, installer), 'utf8'), original);
});

test('发行打包拒绝默认地址缺失或重复的标签', { skip: !isExport }, t => {
  const f = fixture(t);
  const original = f.script;
  const url = f.release.releaseArchiveUrl;
  const defaultLine = original.split('\n').find(line => line.includes(url));
  assert.ok(defaultLine);
  for (const [count, replacement] of [[0, ''], [2, `${defaultLine}\n${defaultLine}`]]) {
    fs.writeFileSync(path.join(f.repo, installer), original.replace(defaultLine, () => replacement));
    f.refresh();
    f.commit();
    const tag = `v1.2.${count}`;
    f.git('tag', tag);
    const result = f.pack(tag);
    assert.equal(result.status, 1, result.error?.message || result.stderr);
    const reason = count ? '实际命中 2 行' : '安装器默认地址与主仓发行参数不一致';
    assert.ok(result.stderr.includes(reason), result.stderr);
  }
});

function rejected(f, reason, vars) {
  f.commit();
  f.git('tag', 'v2.0.0');
  const result = f.pack('v2.0.0', vars);
  assert.equal(result.status, 1, result.error?.message || result.stderr);
  assert.match(result.stderr, reason);
  assert.equal(fs.existsSync(f.assets), false, '拒绝的标签不应产生附件');
}

for (const [label, change, reason] of [
  ['旧锁同长度错文', f => f.write('README.md', 'X' + f.local('README.md').slice(1)), /哈希/u],
  ['未登记文件', f => f.write('local-notes.txt', '本地笔记'), /未登记/u],
  ['文件缺失', f => fs.unlinkSync(path.join(f.repo, 'README.md')), /README\.md/u],
  ['可执行位变动', f => fs.chmodSync(path.join(f.repo, 'README.md'), 0o755), /权限/u],
  ['符号链接', f => fs.symlinkSync('README.md', path.join(f.repo, 'link')), /普通文件/u],
  ['非法锁版本', f => f.write(lockName, JSON.stringify({ version: 2, files: f.files })), /格式无效/u],
  ['锁定长度错误', f => {
    const lock = JSON.parse(f.local(lockName));
    lock.files[0].size += 1;
    f.write(lockName, JSON.stringify(lock));
  }, /大小/u],
  ['重复锁项', f => {
    const lock = JSON.parse(f.local(lockName));
    lock.files.push(lock.files[0]);
    f.write(lockName, JSON.stringify(lock));
  }, /重复路径/u],
  ['归档忽略的文件', f => {
    f.write('.gitattributes', 'README.md export-ignore\n');
    f.refresh();
  }, /归档/u],
]) {
  test(`标签打包拒绝${label}`, { skip: !isExport }, t => {
    const f = fixture(t, { original: true });
    change(f);
    rejected(f, reason);
  });
}

test('正式标签拒绝旧工作名产品名，日常公开验证可以继续', { skip: !isExport }, t => {
  const f = fixture(t, { original: true });
  if (!workingName.test(f.local(releaseFile))) {
    f.write(releaseFile, JSON.stringify({ ...f.release, productName: 'Te' + 'ther' }));
    f.refresh();
  }
  rejected(f, /旧工作名/u);
});

test('正式标签拒绝占位首页', { skip: !isExport }, t => {
  const f = fixture(t);
  f.write(releaseFile, JSON.stringify({ ...f.release, homepageUrl: 'https://example.invalid/' }));
  f.refresh();
  rejected(f, /首页/u);
});

test('正式标签的仓库必须与发行参数一致', { skip: !isExport }, t => {
  rejected(fixture(t), /主仓/u, { GITHUB_REPOSITORY: 'sample/another' });
});

for (const [label, change, reason] of [
  ['额外记忆仓库', r => ({ memory: r.agent }), /repositories.memory.*不属于/u],
  ['不随包发布的其他仓库', r => ({ console: r.agent + '-console' }), /repositories.console.*不属于/u],
  ['克隆地址', r => ({ agent: r.agent + '.git' }), /repositories.agent.*HTTPS/u],
]) {
  test(`正式标签拒绝${label}`, { skip: !isExport }, t => {
    const f = fixture(t);
    const repositories = { ...f.release.repositories, ...change(f.release.repositories) };
    f.write(releaseFile, JSON.stringify({ ...f.release, repositories }));
    f.refresh();
    rejected(f, reason);
  });
}

for (const file of releasePages) {
  test(`正式标签拒绝 ${file} 里的版本占位`, { skip: !isExport }, t => {
    const f = fixture(t);
    f.write(file, f.local(file) + '\nvX.Y.Z\n');
    f.refresh();
    rejected(f, /版本号或日期占位/u);
  });
}

test('发行工作流用双语版本说明作正文，标题不是本次版本时停下', { skip: !isExport }, t => {
  const f = fixture(t);
  const workflow = read('.github/workflows/release.yml');
  const script = /^ {10}for notes in [^]*?^ {10}done > .*$/mu.exec(workflow)[0].replace(/^ {10}/gmu, '');
  const render = tag => f.run('bash', ['-eo', 'pipefail', '-c', script], { GITHUB_REF_NAME: tag, RUNNER_TEMP: f.temp });
  // 夹具只替换占位；版本说明已填正式版本号时，按标题里的版本号渲染。
  const tag = /^# \S+ (v\d+\.\d+\.\d+)$/mu.exec(f.local('docs/release-notes.en.md'))[1];
  passed(render(tag));
  const notes = fs.readFileSync(path.join(f.temp, 'release-notes.md'), 'utf8');
  assert.equal(notes.match(new RegExp(`^# .* ${tag.replaceAll('.', '\\.')}$`, 'gmu')).length, 2);
  assert.doesNotMatch(notes, /<!--|\]\((?!https:\/\/)/u, '正文里的链接须能从发行页直接打开');
  const wrong = render('v9.9.9');
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /不是本次版本/u);
});

test('标签移动后不能打包未验证的新提交', { skip: !isExport }, t => {
  const f = fixture(t);
  const verified = f.git('rev-parse', 'HEAD').trim();
  f.write('README.md', '另一个提交');
  f.refresh();
  rejected(f, /提交/u, { GITHUB_SHA: verified });
});

test('CI 检查拒绝旧锁和未登记文件，失败时保留原锁', { skip: !isExport }, t => {
  const f = fixture(t, { original: true });
  const args = ['apps/scripts/export/refresh-public-lock.cjs', '--check'];
  passed(f.run(process.execPath, args));
  for (const file of ['README.md', 'local-notes.txt']) {
    const before = f.local(lockName);
    f.write(file, '待合并的改动');
    f.commit();
    const result = f.run(process.execPath, args);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /refresh-public-lock/u);
    assert.equal(f.local(lockName), before);
    f.refresh();
    f.commit();
    passed(f.run(process.execPath, args));
  }
});

for (const [kind, file, pin] of [
  ['Action', '.github/workflows/verify.yml', /(?<=actions\/checkout@)[a-f0-9]{40}/u],
  ['镜像', 'deploy/docker/Dockerfile', /(?<=@sha256:)[a-f0-9]{64}/u],
]) {
  test(`自动更新${kind}后两条 CI 只读报错，按提示同步发行锁后通过`, { skip: !isExport }, t => {
    const f = fixture(t, { original: true });
    const before = f.local(lockName);
    const original = f.local(file);
    const changed = original.replace(pin, hash => (hash[0] === 'a' ? 'b' : 'a') + hash.slice(1));
    assert.notEqual(changed, original);
    f.write(file, changed);
    f.commit();
    const checks = ['verify', 'docker'].map(name => {
      const workflow = f.local(`.github/workflows/${name}.yml`);
      const line = workflow.split('\n').find(row => row.includes('refresh-public-lock.cjs'));
      assert.equal(line?.trim(), 'run: node apps/scripts/export/refresh-public-lock.cjs --check');
      return line.trim().split(' ').slice(2);
    });
    for (const args of checks) {
      const result = f.run(process.execPath, args);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(f.local(lockName), before);
      assert.match(result.stderr, /Dependabot.*Action.*镜像/u);
      assert.match(result.stderr, /^node apps\/scripts\/export\/refresh-public-lock\.cjs$/mu);
      assert.ok(result.stderr.includes('node apps/scripts/export/refresh-public-lock.cjs --check'));
      assert.ok(result.stderr.includes('npm run -s verify:public'));
      assert.match(result.stderr, /public-export\.lock\.json.*同一.*PR/u);
    }
    passed(f.run(process.execPath, ['apps/scripts/export/refresh-public-lock.cjs']));
    assert.notEqual(f.local(lockName), before);
    f.commit();
    for (const args of checks) passed(f.run(process.execPath, args));
  });
}

test('安装器不能指向另一仓库的同名附件', { skip: !isExport }, t => {
  const f = fixture(t);
  const url = f.release.releaseArchiveUrl.replace(f.release.repositories.agent, 'https://github.com/sample/another');
  f.write(installer, f.script.replace(f.release.releaseArchiveUrl, url));
  f.refresh();
  rejected(f, /安装器.*主仓/u);
});

test('正式参数齐全时仍检查归档中的未登记工作名', { skip: !isExport }, t => {
  const f = fixture(t);
  f.write('README.md', 'Te' + 'ther');
  f.refresh();
  rejected(f, /工作名/u);
});
