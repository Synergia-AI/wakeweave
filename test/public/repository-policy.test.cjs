// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const isExport = fs.existsSync(path.join(root, 'public-export.lock.json'));
const runner = /^(?:ubuntu-26\.04|macos-26)$/u;
const pinnedAction = /^['"]?[\w.-]+\/[\w./-]+@[a-f0-9]{40}['"]?\s+# v\d+\.\d+\.\d+\s*$/u;
const pinnedImage = /^(?:[^\s"'@]+\/)?[\w.-]+:[\w.-]+@sha256:[a-f0-9]{64}$/u;

const releasePermissions = ['contents: write', 'id-token: write', 'attestations: write'];
const githubToken = /\bgithub\s*(?:\.\s*token\b|\[\s*(?:'token'|"token")\s*\])/iu;

function verifyWorkflow(file, text) {
  const lines = text.split(/\r?\n/u);
  const release = file === 'release.yml';
  const declarations = lines.filter(line => /(?:^\s*|[,{]\s*)['"]?permissions['"]?\s*:/u.test(line));
  assert.deepEqual(declarations, release ? ['permissions:', '    permissions:'] : ['permissions:'],
    '只允许顶层权限与发布作业权限');
  const permissions = [];
  for (const line of lines.slice(lines.indexOf('permissions:') + 1)) {
    if (!line.startsWith('  ')) break;
    permissions.push(line.slice(2));
  }
  assert.deepEqual(permissions.sort(), ['contents: read'],
    '顶层权限须符合该工作流的允许清单');
  assert.doesNotMatch(text, /\bpull_request_target\b|\bsecrets\s*[.\[]/iu, '工作流使用了受限触发器或密钥');
  assert.deepEqual(lines.filter(line => githubToken.test(line)), release ? ['          GH_TOKEN: ${{ github.token }}'] : [],
    '只有 release.yml 的发布步骤可使用 github.token');
  const jobsStart = lines.indexOf('jobs:');
  assert.ok(jobsStart >= 0, '找不到 jobs');
  const jobs = [];
  for (const line of lines.slice(jobsStart + 1)) {
    if (/^\S/u.test(line)) break;
    const key = /^  ([\w-]+):\s*$/u.exec(line);
    if (key) jobs.push({ name: key[1], lines: [] });
    else jobs.at(-1)?.lines.push(line);
  }
  assert.ok(jobs.length, '工作流须包含 job');
  if (release) assert.deepEqual(jobs.map(job => job.name), ['verify', 'docker', 'release']);
  for (const job of jobs) {
    if (release && job.name !== 'release') {
      assert.deepEqual(job.lines.filter(Boolean), [`    uses: ./.github/workflows/${job.name}.yml`],
        '验证须调用同一提交的本地工作流');
      continue;
    }
    if (release) {
      assert.deepEqual(job.lines.slice(0, 5), [
        '    needs: [verify, docker]', '    permissions:', ...releasePermissions.map(line => '      ' + line),
      ], '发布必须依赖两项验证，写权限仅给发布作业');
      assert.ok(job.lines[5].startsWith('    runs-on:'), '禁止额外写权限');
      assert.doesNotMatch(text, /^    (if|continue-on-error):/mu);
    }
    const label = job.lines.map(line => /^    runs-on:\s+(.+)$/u.exec(line)?.[1]).filter(Boolean);
    assert.equal(label.length, 1, `${job.name} 须指定 runs-on`);
    if (file === 'verify.yml') assert.equal(label[0], '${{ matrix.os }}', '公开验证须使用系统矩阵');
    if (label[0] === '${{ matrix.os }}') {
      const matrixStart = job.lines.indexOf('      matrix:');
      assert.ok(matrixStart >= 0, `${job.name} 须指定 matrix`);
      const settings = [];
      for (const line of job.lines.slice(matrixStart + 1)) {
        if (!line.startsWith('        ')) break;
        const entry = /^        (os|node): \[([^\]]+)\]$/u.exec(line);
        assert.ok(entry, `${job.name} 的矩阵只支持内联 os 和 node 列表`);
        settings.push(entry);
      }
      const engines = JSON.parse(read('package.json')).engines.node;
      const versions = engines.split('||').map(value => {
        assert.match(value.trim(), /^\^\d+$/u);
        return value.trim().slice(1);
      });
      assert.deepEqual(versions.sort(), ['24', '26'], '公开支持的 Node 主版本变动须复核');
      for (const [axis, expected] of [['os', ['macos-26', 'ubuntu-26.04']], ['node', versions]]) {
        const entries = settings.filter(entry => entry[1] === axis);
        assert.equal(entries.length, 1, `${axis} 矩阵必须声明一次`);
        const actual = entries[0][2].split(',').map(value => value.trim()).sort();
        assert.deepEqual(actual, expected, `${axis} 矩阵缺项、越界或重复`);
      }
      assert.ok(job.lines.includes('          node-version: ${{ matrix.node }}'), '须使用 node 矩阵');
    } else {
      assert.match(label[0], runner, `${job.name} 使用了不允许的 runner`);
    }
    assert.ok(job.lines.some(line => /^    timeout-minutes: [1-9]\d*$/u.test(line)),
      `${job.name} 缺少有效的 timeout-minutes`);
  }
  for (const line of lines) {
    const uses = /(?:^\s*(?:-\s+)?|[,{]\s*)['"]?uses['"]?\s*:\s*(.*)$/u.exec(line);
    if (release && /^    uses: \.\/\.github\/workflows\/(verify|docker)\.yml$/u.test(line)) continue;
    if (uses) assert.match(uses[1], pinnedAction, 'uses 须固定到 40 位 SHA 并标注版本');
  }
}

test('公开 workflow 只用允许的 runner、权限和固定提交的 action', () => {
  const files = fs.readdirSync(path.join(root, '.github/workflows')).filter(file => /\.ya?ml$/u.test(file));
  assert.ok(files.length);
  for (const file of files) {
    assert.doesNotThrow(() => verifyWorkflow(file, read(`.github/workflows/${file}`)), file);
  }
});

test('workflow 使用可变 action 标签时检查失败', () => {
  const invalid = read('.github/workflows/verify.yml')
    .replace(/(uses: actions\/checkout@)[a-f0-9]{40}/u, '$1v7');
  assert.throws(() => verifyWorkflow('verify.yml', invalid), /uses 须固定到 40 位 SHA/u);
});

test('其他 workflow 不得沿用发布权限或使用 github.token', () => {
  const text = read('.github/workflows/verify.yml');
  const invalid = text.replace('  contents: read', releasePermissions.map(line => `  ${line}`).join('\n'));
  assert.throws(() => verifyWorkflow('verify.yml', invalid), /顶层权限/u);
  for (const token of ['github.token', "github['token']"]) {
    assert.throws(() => verifyWorkflow('verify.yml', `${text}\n          GH_TOKEN: \${{ ${token} }}\n`), /github\.token/u);
  }
});

test('发行 workflow 禁止 secrets、额外写权限和绕过验证', () => {
  const text = read('.github/workflows/release.yml');
  assert.throws(() => verifyWorkflow('release.yml', text.replace('github.token', 'secrets.PUBLISH_TOKEN')), /密钥/u);
  assert.throws(() => verifyWorkflow('release.yml', text.replace('  contents: write', '  contents: write\n  packages: write')),
    /写权限/u);
  assert.throws(() => verifyWorkflow('release.yml', text.replace('[verify, docker]', '[verify]')), /依赖/u);
  assert.throws(() => verifyWorkflow('release.yml', text.replace('docker.yml', 'docker.yml@main')), /同一提交/u);
  assert.throws(() => verifyWorkflow('release.yml', text.replace('  release:', '  release:\n    "permissions": {contents: write}')),
    /顶层权限/u);
});

test('Dockerfile 和 Compose 拉取的镜像固定版本标签及摘要', () => {
  const dockerfile = read('deploy/docker/Dockerfile');
  const from = [...dockerfile.matchAll(/^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)/gimu)];
  assert.ok(from.length, '找不到 Dockerfile 基础镜像');
  for (const [, image] of from) assert.match(image, pinnedImage);

  const compose = read('deploy/docker/compose.yaml');
  const images = [...compose.matchAll(/^[ \t]+image:[ \t]+['"]?([^'"\s]+)['"]?[ \t]*$/gmu)];
  assert.ok(images.length, '找不到 Compose 镜像');
  const buildImage = JSON.parse(read('release/public/release.json')).dockerImage;
  const localTag = /^  app:\n(    image: "[^"]+")\n    build:/dmu.exec(compose);
  for (const match of images) {
    const [, image] = match;
    // 公开包的 app 镜像名用于标记同一个服务的构建产物。
    if (image === buildImage && localTag?.indices[1][0] === match.index) continue;
    assert.match(image, pinnedImage);
  }
});

test('Docker CI 在 Compose 冒烟前用已加载的镜像执行锁定运行时验收', () => {
  const workflow = read('.github/workflows/docker.yml');
  const build = workflow.indexOf('          load: true');
  const inspect = workflow.indexOf("          image=$(docker image inspect --format '{{.Id}}' bridge-ci:local)");
  const verify = workflow.indexOf('          docker run --rm --pull=never --network none --entrypoint sh "$image" deploy/docker/verify-runtime.sh');
  const compose = workflow.indexOf('      - name: 校验 Compose 默认配置和 HTTPS 配置');
  assert.ok(build >= 0 && build < inspect && inspect < verify && verify < compose,
    '锁定运行时验收须在镜像加载后按镜像 ID 执行，并先于 Compose 冒烟');
});

test('Dependabot 每周检查 Actions 和 Docker，并分别成组更新小版本和补丁', () => {
  const config = read('.github/dependabot.yml');
  const updates = [...config.matchAll(/^  - package-ecosystem: ([\w-]+)\n((?:^    .*\n)*)/gmu)];
  assert.deepEqual(updates.map(([, ecosystem]) => ecosystem).sort(), ['docker', 'github-actions']);
  for (const [, ecosystem, settings] of updates) {
    const directory = ecosystem === 'docker' ? '/deploy/docker' : '/';
    assert.ok(settings.split('\n').includes(`    directory: ${directory}`));
    assert.match(settings, /^      interval: weekly$/mu);
    assert.match(settings, /^    groups:\n      [\w-]+:\n        update-types: \[minor, patch\]$/mu);
  }
});

test('发布只在同一事件的公开验证和 Docker 验证成功后运行', () => {
  const release = read('.github/workflows/release.yml');
  assert.match(release, /^permissions:\n  contents: read$/mu);
  for (const job of ['verify', 'docker']) {
    assert.ok(release.includes(`  ${job}:\n    uses: ./.github/workflows/${job}.yml\n`));
    assert.match(read(`.github/workflows/${job}.yml`), /^  workflow_call:$/mu);
  }
  assert.match(release, /^  release:\n    needs: \[verify, docker\]\n    permissions:$/mu);
  assert.doesNotMatch(release, /^    (?:if|continue-on-error):/mu);
});

test('公开 PR 和 push 一律核对跟踪锁，不在验收前刷新', { skip: !isExport }, () => {
  for (const file of ['verify', 'docker']) {
    const workflow = read(`.github/workflows/${file}.yml`);
    assert.match(workflow, /^      - name: 核对公开检出的发行锁\n        run: node apps\/scripts\/export\/refresh-public-lock\.cjs --check$/mu);
    assert.doesNotMatch(workflow, /refresh-public-lock\.cjs\s*$/mu);
  }
});

test('矩阵拒绝缺项、替换或重复版本和系统', () => {
  const workflow = read('.github/workflows/verify.yml');
  for (const values of ['24', '24, 25', '24, 26, 26']) {
    const broken = workflow.replace('node: [24, 26]', `node: [${values}]`);
    assert.throws(() => verifyWorkflow('verify.yml', broken), /node 矩阵/u, values);
  }
  for (const values of ['macos-26', 'ubuntu-26.04, macos-26, macos-26']) {
    const broken = workflow.replace('os: [ubuntu-26.04, macos-26]', `os: [${values}]`);
    assert.throws(() => verifyWorkflow('verify.yml', broken), /os 矩阵/u, values);
  }
});

function verifyTriggers(name, text) {
  const triggers = [...text.matchAll(/^on:\n((?:  .*\n)+)/gmu)];
  assert.equal(triggers.length, 1);
  const expected = name === 'release'
    ? ['  push:', '    tags:', "      - 'v*'"]
    : ['  push:', '    branches:', "      - '**'", '    tags-ignore:', "      - 'v*'",
      '  pull_request:', '  workflow_dispatch:', '  workflow_call:'];
  assert.deepEqual(triggers[0][1].trimEnd().split('\n'), expected, name);
}

test('版本标签仅由发行流程调用两项验证，保留所有分支、其他标签、PR 和手动触发', () => {
  for (const name of ['release', 'verify', 'docker']) {
    const file = `.github/workflows/${name}.yml`;
    const workflow = read(file);
    verifyTriggers(name, workflow);
    verifyWorkflow(name + '.yml', workflow);
    if (name !== 'release') {
      assert.throws(() => verifyTriggers(name, workflow.replace("    tags-ignore:\n      - 'v*'\n", '')));
      assert.throws(() => verifyTriggers(name, workflow.replace("    branches:\n      - '**'\n", '')));
    }
  }
  if (!isExport) verifyTriggers('verify', read('release/public/verify.yml'));
});
