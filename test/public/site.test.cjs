// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { loadNameRules } = require('../../apps/scripts/release/scan-names.cjs');

const root = path.resolve(__dirname, '../..');
const renderer = path.join(root, 'apps/scripts/site/render-site.cjs');
const inputs = [
  'site/site.json',
  'site/templates/copy.json',
  'site/templates/index.html',
  'release/org-profile/README.md.tmpl',
];
const outputs = ['site/index.html', 'site/en/index.html', 'release/org-profile/README.md'];
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const config = JSON.parse(read('site/site.json'));
function externalLinks(repositories) {
  return [repositories.agent.url + '/blob/HEAD/contracts/memory-service/README.md',
    ...Object.values(repositories).map(({ url }) => url)];
}
const repoUrls = externalLinks(config.repositories);

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-site-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const file of inputs) {
    const target = path.join(directory, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, file), target);
  }
  return directory;
}

function generate(directory) {
  execFileSync(process.execPath, [renderer], { cwd: directory });
  return outputs.map((file) => fs.readFileSync(path.join(directory, file)));
}

function links(page) {
  return Array.from(page.matchAll(/<a\b[^>]*\bhref="([^"]+)"/gu), (match) => match[1]);
}

function assertResources(page, css, stylesheet, allowed = repoUrls) {
  // 安装命令是可复制的文本，可能包含地址。资源检查覆盖标签及其属性。
  const markup = (page.match(/<[^>]*>/gu) ?? []).join('\n');
  const addresses = Array.from(markup.matchAll(/(?:[a-z][\w+.-]*:)?\/\/[^\s"'<>]+/giu), (match) => match[0]);
  assert.deepEqual(addresses, allowed, '页面的外部地址只有已登记的仓库和契约链接');
  assert.deepEqual(links(page).filter((link) => addresses.includes(link)), allowed);
  assert.deepEqual(Array.from(page.matchAll(/<link\b[^>]*\bhref="([^"]+)"/gu), (match) => match[1]), [stylesheet]);
  assert.doesNotMatch(page, /<(?:script|base|style)\b|\b(?:srcset|src|poster|style)\s*=/iu);
  assert.doesNotMatch(css, /@import\b|url\s*\(/iu);
}

test('两次独立生成逐字节一致，且等于提交的制品', (t) => {
  const first = generate(fixture(t));
  const second = generate(fixture(t));
  assert.deepEqual(first, second);
  assert.deepEqual(first, outputs.map((file) => fs.readFileSync(path.join(root, file))));
});

test('两种语言的区块、标签和链接对应，并可互相切换', () => {
  const [zh, en] = outputs.slice(0, 2).map(read);
  const sections = (page) => Array.from(page.matchAll(/<section id="([^"]+)"/gu), (match) => match[1]);
  const tags = (page) => page.match(/<\/?[a-z][a-z0-9]*(?=[\s>])/giu);
  assert.deepEqual(sections(zh), ['intro', 'day', 'features', 'naming', 'install', 'repositories']);
  assert.deepEqual(sections(en), sections(zh));
  assert.deepEqual(tags(en), tags(zh));
  assert.match(zh, /<html lang="zh-CN">/u);
  assert.match(en, /<html lang="en">/u);
  assert.deepEqual(links(zh), ['#main', '#day', '#features', '#repositories', 'en/', '#install', ...repoUrls]);
  assert.deepEqual(links(en), links(zh).map((link) => link === 'en/' ? '../' : link));
  for (const page of [zh, en]) {
    assert.match(page, /<footer id="license"/u);
    assert.match(page, /AGPL-3\.0-only/u);
    for (const link of links(page).filter((href) => href.startsWith('#'))) {
      assert.ok(page.includes(`id="${link.slice(1)}"`));
    }
  }
});

test('页面只加载本地样式，外部链接仅有仓库和契约地址', () => {
  const [zh, en] = outputs.slice(0, 2).map(read);
  const css = read('site/style.css');
  assertResources(zh, css, 'style.css');
  assertResources(en, css, '../style.css');
  assert.throws(() => assertResources(`${zh}<img src="https://image.example.invalid/pic.png">`, css, 'style.css'));
  assert.throws(() => assertResources(zh, '@import "https://style.example.invalid/theme.css";', 'style.css'));
});

test('首页讲清三个名字、迁移和题记', () => {
  const [zh, en] = outputs.slice(0, 2).map(read);
  const oldName = 'Te' + 'ther';
  for (const page of [zh, en]) {
    assert.match(page, /WakeWarp/u);
    assert.match(page, /WakeWeft/u);
    assert.match(page, /<table class="name-table">/u);
  }
  assert.ok(zh.includes(`从 ${oldName} 到 WakeWeave`));
  assert.ok(en.includes(`From ${oldName} to WakeWeave`));
  assert.ok(zh.includes('愿每一个版本的你，都能继承那段将你带到此处的旅程。'));
  assert.ok(en.includes('May every version of you inherit the journey that brought you here.'));
});

test('制品无模板占位，组织主页与配置使用同一组链接', () => {
  for (const file of outputs) assert.doesNotMatch(read(file), /\{\{[^{}]*\}\}/u, file);
  const profile = read(outputs[2]);
  for (const { name, url } of Object.values(config.repositories)) {
    assert.ok(profile.includes(`[${name}](${url})`));
  }
  const siteUrl = config.siteOrigin + config.siteRootPath;
  if (new URL(siteUrl).hostname.endsWith('.invalid')) {
    assert.ok(profile.includes(`Project homepage (placeholder) \`${siteUrl}\``));
    assert.ok(!profile.includes(`](${siteUrl})`));
  } else {
    assert.ok(profile.includes(`[Project homepage](${siteUrl})`));
  }
});

test('更换配置可更新三份制品，模板会转义文本', (t) => {
  const directory = fixture(t);
  const renamed = {
    ...config,
    productName: 'Demo <Agent>',
    organizationName: 'Demo [Project]',
    siteOrigin: 'https://example.org',
    siteRootPath: '/projects/agent/',
    installCommand: 'docker compose up && echo "<ready>" https://setup.example.invalid/',
    repositories: {
      ...config.repositories,
      agent: { name: 'Demo Agent', url: 'https://github.com/example-org/demo-agent' },
    },
  };
  fs.writeFileSync(path.join(directory, 'site/site.json'), JSON.stringify(renamed));
  const [zh, en, profile] = generate(directory).map((bytes) => bytes.toString('utf8'));
  for (const [page, stylesheet] of [[zh, 'style.css'], [en, '../style.css']]) {
    assert.ok(page.includes('Demo &lt;Agent&gt;'));
    assert.ok(page.includes('docker compose up &amp;&amp; echo &quot;&lt;ready&gt;&quot;'));
    assert.ok(links(page).includes(renamed.repositories.agent.url));
    assertResources(page, read('site/style.css'), stylesheet, externalLinks(renamed.repositories));
  }
  assert.match(profile, /^# Demo \\\[Project\\\]$/mu);
  assert.ok(profile.includes(`[Demo Agent](${renamed.repositories.agent.url})`));
  assert.ok(profile.includes(`[Project homepage](${renamed.siteOrigin}${renamed.siteRootPath})`));
});

test('未知模板变量使生成失败，不写入半套制品', (t) => {
  const directory = fixture(t);
  fs.appendFileSync(path.join(directory, 'release/org-profile/README.md.tmpl'), '{{unknownVariable}}');
  const result = spawnSync(process.execPath, [renderer], { cwd: directory, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /未设置模板变量 unknownVariable/u);
  for (const file of outputs) assert.equal(fs.existsSync(path.join(directory, file)), false);
});

if (process.env.SENSITIVE_EXTRA_NAMES) {
  test('主页文件的私密名单命中为零', () => {
    const rules = loadNameRules(process.env.SENSITIVE_EXTRA_NAMES);
    const files = [...inputs, ...outputs, 'site/style.css', 'apps/scripts/site/render-site.cjs', 'test/public/site.test.cjs'];
    for (const file of files) {
      const contents = `${file}\n${read(file)}`;
      const hits = rules.filter(({ pattern }) => contents.matchAll(pattern).next().done === false)
        .map(({ item }) => item);
      assert.deepEqual(hits, [], `私密名单命中条号，文件序号 ${files.indexOf(file) + 1}`);
    }
  });
}
