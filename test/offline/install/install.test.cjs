// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { root, system, claim, installer, fixture, publication, releaseSummary } = require('./installer-fixture.cjs');

test('截断的 stdin 安装脚本没有执行外部命令', t => {
  const f = fixture(t);
  const cut = installer.indexOf('print_address()');
  assert(cut > 0);
  for (const end of [cut, installer.lastIndexOf('}')]) {
    const result = f.run(['--dry-run'], {}, true, installer.slice(0, end));
    assert.deepEqual(f.log(), []);
    assert.notEqual(result.status, 0);
    assert(!fs.existsSync(path.join(f.directory, 'wakeweave')));
  }
});

test('从 stdin 运行帮助和预演，无 Docker 也可以打印计划', t => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.bin, 'docker'));
  const help = f.run(['--help'], { PATH: path.join(f.directory, 'absent') });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: install\.sh.*--dry-run/u);
  const result = f.run(['--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /releases\.example\.invalid\/publish\.tar\.gz/u);
  assert.match(result.stdout, /'build' '--pull' 'app'/u);
  assert.match(result.stdout, /'up' '-d' '--wait'/u);
  assert.match(result.stdout, /ssh -L 8787:127\.0\.0\.1:8787/u);
  assert.doesNotMatch(result.stdout, /--profile/u);
  assert(!fs.existsSync(path.join(f.directory, 'wakeweave')));
  assert.deepEqual(f.log(), []);
  assert.match(result.stdout, /\/console\/setup-code/u);
  assert.doesNotMatch(result.stdout, /'logs'/u);
});

test('域名和带空格目录、Git 回退及升级沿用原项目和卷', t => {
  const f = fixture(t);
  const directory = path.join(f.directory, 'my install');
  const env = path.join(directory, '.env');
  fs.mkdirSync(directory);
  const before = 'WAKEWEAVE_PROJECT=wakeweave-fixture\nDOMAIN=console.example.invalid\n';
  fs.writeFileSync(env, before);
  const result = f.run(['--upgrade', '--dir', directory, '--dry-run'], { WAKEWEAVE_GIT_URL: 'https://git.example.invalid/repo' }, false);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /'--profile' 'https'/u);
  assert.match(result.stdout, /my install\/compose\.yaml/u);
  assert.match(result.stdout, /'git' 'fetch' '--depth' '1'/u);
  assert.match(result.stdout, /沿用 Compose 项目 wakeweave-fixture 和已有 data 卷/u);
  assert.match(result.stdout, /https:\/\/console\.example\.invalid/u);
  assert.doesNotMatch(result.stdout, /'down'|'volume' 'rm'|'--volumes'|ssh -L/u);
  assert.equal(fs.readFileSync(env, 'utf8'), before);
  assert.deepEqual(f.log(), []);
  const changed = f.run(['--dir', path.join(f.directory, 'other'), '--domain', 'NEW.example.invalid', '--dry-run']);
  assert.equal(changed.status, 0, changed.stderr);
  assert.match(changed.stdout, /https:\/\/new\.example\.invalid/u);
  assert.notEqual(f.run(['--dry-run', '--domain', 'example.invalid/path']).status, 0);
});

test('缺 Docker 或 Compose 插件时给出适用指引', t => {
  const f = fixture(t);
  const absent = f.run([], { PATH: path.join(f.directory, 'absent') });
  assert.notEqual(absent.status, 0);
  assert.match(absent.stderr, /Docker Engine/u);
  const missing = f.run([], { FIXTURE_COMPOSE_RESULT: '1' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Compose v2/u);
  assert.deepEqual(f.log(), ['docker compose version']);
});

test('安装和升级执行实际脚本并重用数据卷项目名', t => {
  const f = fixture(t);
  const { vars } = publication(f);
  const directory = path.join(f.directory, 'custom install');
  const env = path.join(directory, '.env');
  const first = f.run(['--dir', directory], vars);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(!first.stdout.includes(claim));
  assert.match(first.stdout, /read the private code file/u);
  assert.ok(first.stdout.includes(releaseSummary()));
  assert.equal(fs.statSync(env).mode & 0o777, 0o600);
  const project = /^WAKEWEAVE_PROJECT=(.+)$/mu.exec(fs.readFileSync(env, 'utf8'))[1];
  assert.match(project, /^wakeweave-[a-f0-9]{16}$/u);
  const old = fs.readFileSync(path.join(directory, 'source-path'), 'utf8').trim();
  const memoryOverlay = path.join(directory, 'compose.memory.yaml');
  const memoryEnv = path.join(directory, '.env.memory');
  fs.copyFileSync(path.join(root, 'deploy/docker/compose.memory.yaml'), memoryOverlay);
  fs.writeFileSync(memoryEnv, 'WAKEWEAVE_MEMORY_NETWORK=memory-fixture_default\n', { mode: 0o600 });
  const agyOverlay = path.join(directory, 'compose.agy.yaml');
  fs.copyFileSync(path.join(root, 'deploy/docker/compose.agy.yaml'), agyOverlay);
  const upgrade = f.run(['--upgrade', '--dir', directory, '--domain', 'console.example.invalid', '--print-claim-code'],
    { ...vars, COMPOSE_PROJECT_NAME: 'unrelated-project' });
  assert.equal(upgrade.status, 0, upgrade.stderr);
  assert.equal(upgrade.stdout.split(claim).length - 1, 1);
  const upgraded = fs.readFileSync(env, 'utf8');
  assert(upgraded.includes(`WAKEWEAVE_PROJECT=${project}\nDOMAIN=console.example.invalid\n`));
  assert(!fs.existsSync(old));
  assert.equal(f.log().filter(line => line.includes(' build --pull app')).length, 2);
  assert.equal(f.log().filter(line => line.includes(' up -d --wait')).length, 2);
  assert.equal(f.log().filter(line => /volume rm|down|--volumes/u.test(line)).length, 0);
  assert(f.log().some(line => line.includes('--profile https up')));
  const actions = f.log().filter(line => line.startsWith('docker compose ') && line !== 'docker compose version');
  assert.equal(actions.length, 5);
  assert(actions.every(line => line.startsWith(`docker compose -p ${project} `)));
  assert.ok(actions.slice(0, 3).every(line => !line.includes(memoryOverlay) && !line.includes(agyOverlay)));
  assert.ok(actions.slice(3).every(line => line.includes(`--env-file ${memoryEnv} -f ${memoryOverlay}`) && line.includes(agyOverlay)));
  assert.equal(actions.filter(line => line.includes(' exec -T app ') && line.includes('console/setup-code')).length, 1);
  assert.equal(fs.readFileSync(memoryEnv, 'utf8'), 'WAKEWEAVE_MEMORY_NETWORK=memory-fixture_default\n');
});

test('可信摘要缺失或归档被换时，在解包和构建之前停止', t => {
  const f = fixture(t);
  const { archive, source, tar, vars } = publication(f);
  fs.writeFileSync(path.join(source, 'marker.txt'), 'synthetic changed release\n');
  assert.equal(spawnSync(tar, ['-czf', archive, '-C', source, '.']).status, 0);
  const directory = path.join(f.directory, 'new instance');
  for (const [sha, reason] of [['', /trusted RELEASE_SHA256/u], ['placeholder', /trusted RELEASE_SHA256/u],
    [vars.RELEASE_SHA256, /SHA-256 mismatch/u]]) {
    const result = f.run(['--dir', directory], { ...vars, RELEASE_SHA256: sha });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, reason);
    assert.equal(fs.existsSync(directory), false, '首次验真失败不留下安装目录');
    assert.doesNotMatch(result.stdout, /SHA-256 verified|Archive rejected/u);
  }
  assert.ok(f.log().every(call => !call.includes(' build ') && !call.includes(' up ')));
});

test('归档摘要不符时保留已有目录、旧版本和升级配置', t => {
  const f = fixture(t);
  const { vars } = publication(f);
  const directory = path.join(f.directory, 'existing');
  const releases = path.join(directory, 'releases');
  fs.mkdirSync(releases, { recursive: true });
  const bad = { ...vars, RELEASE_SHA256: '0'.repeat(64) };
  const first = f.run(['--dir', directory], bad);
  assert.match(first.stderr, /SHA-256 mismatch/u);
  assert.deepEqual(fs.readdirSync(releases), []);
  const args = ['--dir', directory];
  const installed = f.run(args, vars);
  assert.equal(installed.status, 0, installed.stderr);
  const before = () => fs.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => {
      const file = path.join(entry.parentPath, entry.name);
      return [file, fs.readFileSync(file)];
    });
  const files = before();
  const upgrade = f.run([...args, '--upgrade'], bad);
  assert.notEqual(upgrade.status, 0);
  assert.match(upgrade.stderr, /SHA-256 mismatch/u);
  assert.deepEqual(before(), files);
  assert.equal(f.log().filter(line => line.includes(' build ')).length, 1);
});

test('校验工具只警告且未输出结果时停止，不能打印验真成功', t => {
  const f = fixture(t);
  const { vars } = publication(f);
  f.fake('python3', 'echo WARNING >&2; exit 0');
  const result = f.run([], { ...vars, RELEASE_SHA256: '0'.repeat(64) });
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /SHA-256 verified/u);
  assert.equal(f.log().filter(line => line.startsWith('python3 ')).length, 1);
});

test('非交互安装不读取私有代码，只有显式开启时输出一次', t => {
  const f = fixture(t);
  const { vars } = publication(f);
  const noninteractive = f.run([], vars);
  assert.equal(noninteractive.status, 0, noninteractive.stderr);
  assert.ok(!noninteractive.stdout.includes(claim));
  assert.match(noninteractive.stdout, /console\/setup-code/u);
  assert.ok(f.log().every(call => !call.includes(' exec ')));
  const explicit = f.run(['--upgrade', '--print-claim-code'], vars);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(explicit.stdout.split(claim).length - 1, 1);
});

for (const options of [[], ['--domain', 'console.example.invalid']]) {
  test(`安装器跟踪保护领取码并在领取后恢复跟踪（${options.length ? '域名' : '回环'}）`, t => {
    const f = fixture(t);
    const { vars } = publication(f);
    const first = f.run(options, vars, true, installer, false, true);
    assert.equal(first.status, 0, first.error?.message);
    assert.ok(!first.stdout.includes(claim) && !first.stderr.includes(claim));
    const explicit = f.run(['--upgrade', '--print-claim-code'], vars, true, installer, false, true);
    assert.equal(explicit.status, 0, explicit.error?.message);
    assert.equal(explicit.stdout.split(claim).length - 1, 1);
    assert.ok(!explicit.stderr.includes(claim), '跟踪输出含领取码');
    assert.match(explicit.stderr, /^\+ print_address$/mu);
  });
}

test('安装器有交互终端时打印一次领取码', t => {
  const f = fixture(t);
  const { vars } = publication(f);
  const result = f.run([], vars, false, installer, true, true);
  if (result.status === 124) return t.skip(`宿主无法分配伪终端：${result.stderr.trim()}`);
  assert.equal(result.status, 0, result.stdout || result.stderr);
  assert.equal(result.stdout.split(claim).length - 1, 1);
  assert.doesNotMatch(result.stdout, /read the private code file/u);
});

test('摘要校验后拒绝越界名称、链接、设备和超出总量的成员', t => {
  const f = fixture(t);
  const { archive, vars } = publication(f);
  const cases = [
    ['/invalid-member', '0', 0, /invalid archive member path/u],
    ['link', '2', 0, /unsupported archive member type/u],
    ['hardlink', '1', 0, /unsupported archive member type/u],
    ['device', '3', 0, /unsupported archive member type/u],
    ['large', '0', 512 * 1024 * 1024 + 1, /expanded archive exceeds size limit/u],
  ];
  for (const [name, type, size, reason] of cases) {
    // 单个格式正确的测试头，不附带文件内容。校验须先于读取成员内容。
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write('0000644', 100);
    header.write(size.toString(8).padStart(11, '0'), 124);
    header.fill(32, 148, 156);
    header.write(type, 156);
    header.write('ustar\0' + '00', 257);
    header.write(header.reduce((sum, n) => sum + n, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    const content = gzipSync(Buffer.concat([header, Buffer.alloc(1024)]));
    fs.writeFileSync(archive, content);
    const result = f.run([], { ...vars, RELEASE_SHA256: createHash('sha256').update(content).digest('hex') });
    assert.notEqual(result.status, 0, name);
    assert.match(result.stdout, /SHA-256 verified/u);
    assert.match(result.stderr, reason);
  }
  assert.ok(f.log().every(call => !call.includes(' build ')));
});

test('配置验签后认可本地合成签名并拒绝替换的签名', t => {
  const f = fixture(t);
  const { archive, vars } = publication(f);
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = publicKey.export({ format: 'pem', type: 'spki' }).trim();
  const script = installer.replace("release_signing_public_key=''", () => `release_signing_public_key='${pem}'`)
    .replace("release_signature_url=''", "release_signature_url='https://fixture.invalid/archive.sig'");
  const signature = path.join(f.directory, 'archive.sig');
  const signed = sign('sha256', fs.readFileSync(archive), privateKey);
  fs.writeFileSync(signature, Buffer.alloc(signed.length));
  const fixtureEnv = { ...vars, FIXTURE_SIGNATURE: signature };
  const rejected = f.run([], fixtureEnv, true, script);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /Release signature verification failed/u);
  assert.ok(f.log().every(call => !call.includes(' build ')));
  fs.writeFileSync(signature, signed);
  const accepted = f.run([], fixtureEnv, true, script);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.ok(accepted.stdout.includes(releaseSummary({ signature: true })));
});

test('构建溯源绑定发行仓、标签和工作流，失败不构建也不回退', t => {
  const f = fixture(t);
  const { vars } = publication(f);
  const repository = 'https://github.com/sample/fixture';
  const script = installer.replace(/^    release_repository=.*$/mu, `    release_repository='${repository}'`);
  f.fake('gh', 'exit "${FIXTURE_ATTEST_RESULT:-0}"');
  const url = `${repository}/releases/download/v1.2.3%2Ffixture/source.tar.gz`;
  const env = { ...vars, WAKEWEAVE_RELEASE_URL: url, WAKEWEAVE_GIT_URL: '/unreachable/fixture' };
  const plan = f.run(['--verify-attestation', '--dry-run'], env, true, script);
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /'verify_provenance'/u);
  assert.doesNotMatch(plan.stdout, /'git' 'fetch'/u);
  const latest = f.run(['--verify-attestation'], { ...env, WAKEWEAVE_RELEASE_URL: url.replace(/download\/v[^/]+/u, 'latest/download') }, true, script);
  assert.notEqual(latest.status, 0);
  assert.match(latest.stderr, /versioned release from this repository/u);
  const rejected = f.run(['--verify-attestation'], { ...env, FIXTURE_ATTEST_RESULT: '9' }, true, script);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /Release provenance verification failed/u);
  assert.ok(f.log().every(call => !call.includes(' build ')));
  const verified = f.run(['--verify-attestation'], env, true, script);
  assert.equal(verified.status, 0, verified.stderr);
  assert.ok(verified.stdout.includes(releaseSummary({ provenance: true })));
  assert.ok(f.log().some(line => line.startsWith('gh attestation verify ')
    && line.endsWith('--hostname github.com --repo sample/fixture --source-ref refs/tags/v1.2.3/fixture --signer-workflow sample/fixture/.github/workflows/release.yml')));
});

test('本地 Git 来源只安装明确固定的完整提交', t => {
  const f = fixture(t);
  const { source } = publication(f);
  const gitEnv = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  function git(...args) {
    const result = spawnSync(system('git'), ['-C', source, '-c', 'user.name=Installer test',
      '-c', 'user.email=noreply@example.invalid', ...args], { env: { ...process.env, ...gitEnv }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.error);
    return result.stdout.trim();
  }
  git('init', '--quiet', '--template=');
  git('add', '.');
  git('commit', '--quiet', '-m', '测试初始发布');
  const pinned = git('rev-parse', 'HEAD');
  const list = fs.readFileSync(path.join(source, 'public-export.lock.json'), 'utf8');
  fs.writeFileSync(path.join(source, 'public-export.lock.json'), '{"new":true}');
  git('commit', '--quiet', '-am', '测试后续提交');
  // 隔离目录只链接了 git 主程序。让它仍能找到同一安装里的 git-upload-pack。
  const vars = { ...gitEnv, GIT_EXEC_PATH: git('--exec-path'), WAKEWEAVE_RELEASE_URL: '', WAKEWEAVE_GIT_URL: source };
  const unpinned = f.run([], { ...vars, GIT_COMMIT: 'HEAD' });
  assert.notEqual(unpinned.status, 0);
  assert.match(unpinned.stderr, /trusted full GIT_COMMIT/u);
  const destination = path.join(f.directory, 'local-git-install');
  const accepted = f.run(['--dir', destination], { ...vars, GIT_COMMIT: pinned });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /Git commit verified/u);
  assert.ok(accepted.stdout.includes(releaseSummary({ git: true })));
  const checkout = fs.readFileSync(path.join(destination, 'source-path'), 'utf8').trim();
  assert.equal(fs.readFileSync(path.join(checkout, 'public-export.lock.json'), 'utf8'), list);
});

test('Docker 静态合约锁版本、运行用户、挂载和 HTTPS 代理地址', () => {
  const read = file => fs.readFileSync(path.join(root, 'deploy/docker', file), 'utf8');
  const image = read('Dockerfile');
  const compose = read('compose.yaml');
  assert.match(image, /^FROM node:26\.\d+\.\d+-trixie-slim@sha256:[a-f0-9]{64}$/mu);
  assert.match(image, /^USER node$/mu);
  assert.match(image, /HEALTHCHECK[^]*127\.0\.0\.1:8787\/api\/v1\/session/u);
  assert.doesNotMatch(image, /npm (?:i|ci|install)\b/u);
  assert.match(compose, /127\.0\.0\.1:8787:8787/u);
  assert.equal((compose.match(/8787:8787/gu) || []).length, 1);
  assert.match(compose, /^    image: caddy:2\.\d+\.\d+-alpine@sha256:[a-f0-9]{64}$/mu);
  assert.match(compose, /profiles: \[https\]/u);
  const stateRoot = /^ENV AGENT_DEPLOY_ROOT=(.+)$/mu.exec(image)[1];
  assert.equal(stateRoot, '/data');
  assert(compose.includes('      - data:' + stateRoot));
  assert.doesNotMatch(compose, /docker\.sock|privileged:\s*true/u);
  const trusted = /CONSOLE_TRUSTED_PROXY: ([\d.]+)/u.exec(compose)[1];
  assert(compose.includes('ipv4_address: ' + trusted));
  assert.match(compose, /subnet: 172\.30\.87\.0\/24/u);
  assert.match(compose, /ip_range: 172\.30\.87\.128\/25/u);
  assert.equal(trusted, '172.30.87.2');
  assert.match(read('Caddyfile'), /reverse_proxy app:8787/u);
  const memory = read('compose.memory.yaml');
  assert.match(memory, /app:\s+networks:\s+- console\s+- memory/u);
  assert.match(memory, /memory:\s+external: true\s+name: \$\{WAKEWEAVE_MEMORY_NETWORK:/u);
  assert.doesNotMatch(memory, /ports:/u);
  const agy = read('compose.agy.yaml');
  assert.match(agy, /AGENT_AGY_ENROLLMENT: "1"/u);
  assert.match(agy, /source: (\/run\/agent-agy-enrollment)\s+target: \1\s+read_only: true/u);
  assert.match(agy, /create_host_path: false/u);
  for (const name of ['folds', 'cards', 'semantic']) assert.ok(image.includes(`"$AGENT_DEPLOY_ROOT/memory/${name}"`));
});

test('启动端口冲突时保留原项目并给出带覆盖参数的重试命令', t => {
  const f = fixture(t);
  const { vars } = publication(f);
  f.fake('docker', `
case " $* " in
  *" up "*) echo '127.0.0.1:8787 address already in use' >&2; exit 1 ;;
  *) exit 0 ;;
esac`);
  const directory = path.join(f.directory, 'app data');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'compose.memory.yaml'), '');
  const result = f.run(['--dir', directory, '--domain', 'console.example.invalid'], vars);
  assert.equal(result.status, 1);
  assert(fs.existsSync(path.join(directory, '.env')));
  assert.match(result.stderr, /原安装目录/);
  assert.match(result.stderr, /重试成功后.*领取码/);
  assert.match(result.stderr, /https:\/\/console\.example\.invalid/);
  assert.match(result.stderr, /compose.memory.yaml.*https.*exec.*setup-code/);
  assert.match(result.stderr, /docker compose .*--env-file .env.memory -f compose.memory.yaml --profile https up -d --wait/);
});
