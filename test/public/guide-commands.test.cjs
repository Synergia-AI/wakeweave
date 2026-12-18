// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const guide = 'docs/guide/';
const required = ['README.md', 'docs/setup-with-ai.md', 'docs/release.md', 'docs/release-notes.md', ...[
  'README', 'install', 'console', 'station-library', 'persona-pack', 'agy-enrollment',
  'agy-account-readings',
  'connect-memory', 'same-host', 'deploy-profile',
  'modules/channels', 'modules/heartbeat', 'modules/safety',
].map(name => guide + name + '.md')];

function commandBlocks(text) {
  const blocks = [];
  let open;
  let block;
  // 保留围栏、语言和块内的原始换行。图的标签可以翻译。
  for (const line of text.match(/[^\n]*\n|[^\n]+$/gu) ?? []) {
    const marker = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/u.exec(line);
    if (!open) {
      if (!marker) continue;
      open = marker[1];
      block = [line];
    } else {
      block.push(line);
      if (!marker || !marker[1].startsWith(open) || marker[2].trim()) continue;
      if (!/^ {0,3}(?:`+|~+)mermaid\s*$/u.test(block[0])) blocks.push(block.join(''));
      open = null;
    }
  }
  assert.ok(!open, '代码块缺少结束围栏');
  return blocks;
}

test('每对实操页互链，命令和配置块逐字相同', () => {
  const files = fs.readdirSync(path.join(root, 'docs'), { recursive: true });
  const pairs = new Set([...required, ...files.filter(file => file.endsWith('.en.md'))
    .map(file => 'docs/' + file.replace(/\.en\.md$/u, '.md'))]);
  for (const zh of pairs) {
    const en = zh.replace(/\.md$/u, '.en.md');
    const [original, translated] = [zh, en].map(file => fs.readFileSync(path.join(root, file), 'utf8'));
    assert.ok(original.includes(`](${path.basename(en)})`), zh);
    assert.ok(translated.includes(`](${path.basename(zh)})`), en);
    assert.deepEqual(commandBlocks(translated), commandBlocks(original), en);
  }
});

test('中英记忆接线指南的本地文件、读取字节和摘录上限来自实现', () => {
  const source = fs.readFileSync(path.join(root, 'memory/recall/local-memory.js'), 'utf8');
  function limit(name) {
    const declaration = new RegExp(`^const ${name} = ([0-9]+(?: \\* [0-9]+)*);$`, 'mu').exec(source);
    assert.ok(declaration, `无法读取本地召回常量 ${name}`);
    return declaration[1].split(' * ').reduce((product, factor) => product * Number(factor), 1);
  }

  const expected = [limit('MAX_FILES'), limit('MAX_BYTES') / 1024, limit('MAX_HITS')];
  const descriptions = [
    ['connect-memory.md', [/每类(?:最多)?查最近 (\d+) 份文件/u, /每份只读末尾 (\d+) KiB/u, /每轮最多返回 (\d+) 条摘录/u]],
    ['connect-memory.en.md', [/the latest (\d+) files (?:per collection|in each of)/u, /only the last (\d+) KiB of each file/u,
      /up to (\d+) excerpts per turn/u]],
  ];
  const actual = Object.fromEntries(descriptions.map(([file, patterns]) => {
    const text = fs.readFileSync(path.join(root, guide, file), 'utf8');
    return [file, patterns.map(pattern => Number(pattern.exec(text)?.[1]))];
  }));
  assert.deepEqual(actual, Object.fromEntries(descriptions.map(([file]) => [file, expected])));
});

const readGuide = file => fs.readFileSync(path.join(root, guide, file), 'utf8');

test('两语 Docker 接线按导入退出码决定是否重建应用', t => {
  const directory = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'guide-import-'));
  t.after(() => directory.remove());
  fs.writeFileSync(path.join(directory.path, 'source-path'), root + '\n');
  fs.writeFileSync(path.join(directory.path, 'memory-connection.json'), '{}\n');
  for (const suffix of ['.md', '.en.md']) {
    const block = commandBlocks(readGuide('connect-memory' + suffix))
      .find(value => value.includes('up -d --force-recreate --wait app'));
    assert.ok(block);
    assert.match(block, /connect-memory\.cjs < memory-connection\.json \|\| exit "\$\?"/u);
    for (const status of [0, 2]) {
      const env = path.join(directory.path, '.env.memory');
      const existingNetwork = 'FIXTURE_NETWORK=fixture_original_default\n';
      fs.writeFileSync(env, existingNetwork);
      const run = spawnSync('/bin/sh', ['-c', `
        docker() {
          case " $* " in
            *" exec "*) cat >/dev/null; printf 'import\n'; return "${status}" ;;
            *" up "*) printf 'recreate\n' ;;
            *) return 3 ;;
          esac
        }
        ${block.split('\n').slice(1, -2).join('\n')}
      `], { cwd: directory.path, encoding: 'utf8' });
      assert.equal(run.status, status, run.stderr);
      assert.equal(run.stdout, status === 0 ? 'import\nrecreate\n' : 'import\n');
      const network = fs.readFileSync(env, 'utf8');
      if (status === 0) assert.match(network, /^[A-Z_]+=MEMORY_PROJECT_default\n$/u);
      else assert.equal(network, existingNetwork);
    }
  }
});

test('接线只依赖桥和自备服务，双语说明都指向同一份契约', () => {
  for (const suffix of ['.md', '.en.md']) {
    const guide = readGuide('connect-memory' + suffix);
    assert.ok(guide.includes('](../../contracts/memory-service/README.md)'));
    assert.ok(readGuide('same-host' + suffix).includes('](connect-memory' + suffix + ')'));
    assert.doesNotMatch(guide, /--connect-output|install\.sh/u);
  }
});

test('安装指南先独立验真，再分开首次运行和已有实例升级', () => {
  for (const suffix of ['.md', '.en.md']) {
    const text = readGuide('install' + suffix);
    const commands = commandBlocks(text);
    const downloads = commands.filter(block => block.includes('install_sha256='));
    assert.equal(downloads.length, 2);
    for (const block of downloads) assert.doesNotMatch(block, /\bsh \.\/install\.sh/u);
    const loopback = commands.findIndex(block => block.includes('\nsh ./install.sh\n'));
    const https = commands.findIndex(block => block.includes('\nsh ./install.sh --domain '));
    const upgrade = commands.findIndex(block => block.includes('\nsh ./install.sh --upgrade\n'));
    assert.ok(commands.indexOf(downloads[1]) < loopback && loopback < https && https < upgrade);
    assert.match(text.slice(0, text.indexOf(commands[loopback])), /\]\(#(?:update-and-stop|升级和停止)\)/u);
    // 首版只在真机走过回环安装，域名那节要如实标明尚未实机验证。
    assert.match(text, /还没有在真机上走过|has not yet been run on a real host/u);
  }
});

test('备份、恢复和彻底删除的命令先停应用，坏备份不会清空数据卷', t => {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'guide-backup-'));
  t.after(() => temp.remove());
  const data = path.join(temp.path, 'data');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, '.env'), 'before\n');
  // 用普通目录代替数据卷，docker 只认指南里出现的四种调用，别的一律失败。
  const docker = `
docker() {
  echo "docker $*" >> calls
  case "$*" in
    'compose stop app'|'compose start app') return 0 ;;
    'compose run --rm --no-deps -T app '*) shift 6 ;;
    *) return 97 ;;
  esac
  if [ "$1" = sh ]; then sh -c "$(printf '%s' "$3" | sed "s#/data#$DATA#g")"; else tar -C "$DATA" -czf - .; fi
}
`;
  const run = script => spawnSync('/bin/sh', ['-c', docker + script],
    { cwd: temp.path, encoding: 'utf8', env: { PATH: process.env.PATH, DATA: data } });
  for (const suffix of ['.md', '.en.md']) {
    const blocks = commandBlocks(readGuide('install' + suffix)).map(block => block.split('\n').slice(1, -2).join('\n'));
    const backup = blocks.find(block => block.includes('tar -C /data -czf'));
    const restore = blocks.find(block => block.includes('tar -C /data -xzf'));
    const saved = run(backup);
    assert.equal(saved.status, 0, saved.stderr);
    const file = saved.stdout.trim();
    assert.match(file, /^data-\d{8}-\d{6}\.tar\.gz$/u);
    assert.equal(fs.statSync(path.join(temp.path, file)).mode & 0o777, 0o600);
    fs.writeFileSync(path.join(data, '.env'), 'after\n');
    fs.writeFileSync(path.join(data, 'new-file'), '');
    fs.writeFileSync(path.join(temp.path, 'broken.tar.gz'), 'broken');
    const broken = run(restore.replace('data-YYYYMMDD-HHMMSS.tar.gz', 'broken.tar.gz'));
    assert.notEqual(broken.status, 0);
    assert.equal(fs.readFileSync(path.join(data, '.env'), 'utf8'), 'after\n');
    const restored = run(restore.replace('data-YYYYMMDD-HHMMSS.tar.gz', file));
    assert.equal(restored.status, 0, restored.stderr);
    assert.deepEqual(fs.readdirSync(data), ['.env']);
    assert.equal(fs.readFileSync(path.join(data, '.env'), 'utf8'), 'before\n');
    assert.deepEqual(fs.readFileSync(path.join(temp.path, 'calls'), 'utf8').trim().split('\n')
      .map(line => line.split(' ').slice(2, 3)[0]), ['stop', 'run', 'start', 'stop', 'run', 'start']);
    fs.unlinkSync(path.join(temp.path, 'calls'));
    fs.unlinkSync(path.join(temp.path, file));
    const text = readGuide('install' + suffix);
    const removal = text.indexOf('docker compose --profile https down -v --rmi all');
    assert.ok(removal > text.indexOf(backup) && /不能恢复|cannot be recovered/u.test(text.slice(removal - 300, removal)));
  }
});

test('原生控制台升级中英说明分别验收回环和远端的登录、保存', () => {
  for (const [suffix, loopback, remote, readOnly] of [
    ['', /回环独立部署.*登录.*保存/u, /已配置远端.*publicOrigin.*登录.*保存/u, /SSH 转发的回环入口只供读取.*不能领取、登录或保存/u],
    ['.en', /Standalone loopback.*Sign in.*save/u, /Configured remote.*publicOrigin.*sign in.*save/u,
      /SSH loopback entry is read-only.*Claiming the console, signing in and saving are unavailable/u],
  ]) {
    const text = fs.readFileSync(path.join(root, guide, `console${suffix}.md`), 'utf8');
    for (const pattern of [loopback, remote, readOnly]) assert.match(text, pattern);
  }
});

test('双语上手路径包含离线试跑、原生装配、验真和原卷恢复', () => {
  for (const suffix of ['', '.en']) {
    const read = file => fs.readFileSync(path.join(root, file + suffix + '.md'), 'utf8');
    const install = read('docs/guide/install');
    for (const text of [read('README'), install]) {
      for (const command of ['deploy/install-profile', 'node apps/scripts/console/e2e-local.cjs',
        'test/offline/console/e2e-fixtures.test.cjs', 'test/public/engine-assembly.test.cjs']) {
        assert.ok(text.includes(command), command);
      }
    }
    const native = read('docs/guide/console');
    for (const step of ['deploy/install-profile', 'WORKDIR=', '"engineMode":"daemon"', '"backendMode":"openrouter"',
      'node agent-engine.js', 'node bridge.js', '[telegram] 已开始收信']) assert.ok(native.includes(step), step);
    assert.ok(native.indexOf('node agent-engine.js') < native.indexOf('node bridge.js'));
    for (const command of ['docker compose stop', 'docker compose start', 'docker compose --profile https down',
      'docker compose up -d --wait', 'docker compose --profile https up -d --wait', 'gh attestation verify',
      'hashlib.sha256()', '[telegram] 已开始收信']) assert.ok(install.includes(command), command);
  }
});

test('双语贡献指南按公开脚本重建、只读核对并提交发行锁', () => {
  const text = fs.readFileSync(path.join(root, 'CONTRIBUTING.md'), 'utf8');
  const sections = text.split('## Local tests');
  assert.equal(sections.length, 2);
  const script = 'apps/scripts/export/refresh-public-lock.cjs';
  assert.ok(fs.statSync(path.join(root, script)).isFile());
  const { lockName } = require('../../apps/scripts/export/agent-public-lock.cjs');
  const manifest = fs.existsSync(path.join(root, 'public-export.lock.json')) ? 'package.json' : 'release/public/package.json';
  const { scripts } = JSON.parse(fs.readFileSync(path.join(root, manifest), 'utf8'));
  assert.ok(scripts['verify:public']);
  const commands = [`node ${script}`, `node ${script} --check`, 'npm run -s verify:public'];
  const patterns = [/将.*锁.*一起提交/u, /commit .*lock .*together/iu];
  for (const [index, section] of sections.entries()) {
    const blocks = commandBlocks(section);
    assert.deepEqual(blocks.slice(1), ['```sh\n' + commands.join('\n') + '\n```\n']);
    const [before, after] = section.split(blocks[1]);
    assert.match(before, /`git add`/u);
    assert.ok(after.includes(`\`${lockName}\``));
    assert.match(after, patterns[index]);
    assert.match(after, /PR.*push.*`--check`/u);
    assert.doesNotMatch(section, /临时哈希锁|temporary hash lock/iu);
  }
});

test('两语升级跳到只验真段，心跳说明先于启用命令', () => {
  for (const suffix of ['.md', '.en.md']) {
    const text = readGuide('install' + suffix);
    const readme = fs.readFileSync(path.join(root, 'README' + suffix), 'utf8');
    const anchor = suffix === '.md' ? '核对指定版本的发行附件' : 'verify-a-specific-release';
    const update = readme.split('sh ./install.sh --upgrade')[0].split('\n## ').at(-1);
    assert.ok(update.includes('install' + suffix + '#' + anchor));
    assert.ok(update.includes('--dir'));
    const verification = commandBlocks(text).find(block => block.includes('gh attestation verify'));
    assert.ok(verification);
    assert.doesNotMatch(verification, /sh (?:\.\/)?install\.sh/);
    const before = text.split('config.heartbeatEnabled = true;')[0];
    assert.match(before, /5、15、30、60|5 to 15, 30 and 60/);
    assert.match(before, /夜间|overnight/);
    assert.ok(text.includes('config.heartbeatEnabled = false;'));
  }
});

test('按指南在模拟应用卷修复令牌，失败时不重启，宿主配置始终不动', t => {
  const base = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'guide-token-'));
  t.after(() => base.remove());
  const volume = path.join(base.path, 'data');
  fs.mkdirSync(volume);
  const file = path.join(volume, '.env');
  const host = path.join(base.path, '.env');
  fs.writeFileSync(host, 'COMPOSE_PROJECT_NAME=demo\n');
  const other = 'WORKDIR=/example\n';
  const original = other + 'BOT_TOKEN=old-value\n';
  const command = commandBlocks(readGuide('install.md')).find(block => block.includes('BOT_TOKEN: '));
  assert.ok(command);
  for (const valid of [false, true]) {
    fs.writeFileSync(file, original);
    const input = valid ? '123:example_test' : 'missing-colon';
    const run = spawnSync('/bin/sh', ['-c', `
      docker() {
        if [ "$*" = "compose restart app" ]; then echo restarted; return; fi
        [ "$1 $2 $3 $4 $5" = "compose exec -T app node" ] || return 3
        shift 4
        (cd "$PROJECT" && "$@")
      }
      ${command.split('\n').slice(1, -2).join('\n')}
    `], { cwd: base.path, input: input + '\n', encoding: 'utf8',
      env: { PATH: process.env.PATH, OPENSSL_CONF: '/dev/null', PROJECT: root, AGENT_DEPLOY_ROOT: volume } });
    assert.equal(run.status, valid ? 0 : 1, run.stderr);
    assert.equal(run.stdout, valid ? 'restarted\n' : '');
    assert.doesNotMatch(run.stdout + run.stderr, /old-value|example_test|missing-colon/);
    assert.equal(fs.readFileSync(host, 'utf8'), 'COMPOSE_PROJECT_NAME=demo\n');
    assert.equal(fs.readFileSync(file, 'utf8'), valid ? other + 'BOT_TOKEN=' + input + '\n' : original);
    if (valid) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});

for (const [suffix, locale] of [['.md', 'zh-CN'], ['.en.md', 'en']]) {
  test(locale + ' 首次收信提醒解释早发消息与菜单的关系', () => {
    const read = file => fs.readFileSync(path.join(root, file), 'utf8');
    const warning = JSON.parse(read('services/console/web/i18n/' + locale + '.json'))['setup.botWarning'];
    for (const text of [warning, read('README' + suffix), read('docs/setup-with-ai' + suffix),
      readGuide('install' + suffix), readGuide('console' + suffix)]) {
      assert.ok(/提前发|sent early/u.test(text));
      assert.ok(/只影响菜单|only affects menu/u.test(text));
      assert.ok(/独特|unique/u.test(text));
    }
  });

  test(locale + ' 残缺迁移的提示能从渠道页找到，核对同一备份的原件', () => {
    const text = readGuide('install' + suffix);
    const channels = readGuide('modules/channels' + suffix);
    const anchor = locale === 'en' ? 'incomplete-migration' : '迁移后游标或旧标记异常';
    assert.ok(channels.includes('../install' + suffix + '#' + anchor));
    for (const name of ['offset.txt', '.drop-pending-done', 'telegram-live.jsonl',
      'telegram-live.jsonl.compact-floor.json', 'AGENT_DEPLOY_ROOT']) assert.ok(text.includes(name), name);
    assert.match(text, /同一份备份|same backup/u);
    assert.match(text, /人工复核|manual review/u);
  });
}
