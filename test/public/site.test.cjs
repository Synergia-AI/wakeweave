// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { loadNameRules, maskSiteCredits } = require('../../apps/scripts/release/scan-names.cjs');

const root = path.resolve(__dirname, '../..');
const renderer = path.join(root, 'apps/scripts/site/render-site.cjs');
const inputs = [
  'site/site.json',
  'site/templates/copy.json',
  'site/templates/day.html',
  'site/templates/architecture.html',
  'site/templates/features.html',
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

function guides(url, english) {
  const ext = english ? '.en.md' : '.md';
  return ['ai-guide', 'setup-with-ai'].map((name) => `${url}/blob/main/docs/${name}${ext}`);
}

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

const styles = ['tokens.css', 'style.css', 'reading.css', 'voyage.css'];
const scripts = ['motion.js', 'voyage.js'];
const localFiles = [...styles, ...scripts].map((name) => 'site/' + name);

function assertResources(page, copy, pageDir, allowed = repoUrls) {
  const prefix = pageDir === 'site' ? '' : '../';
  const assetsPrefix = prefix + 'assets';
  const cssList = styles.map((name) => read('site/' + name));
  const expectedLinks = [copy.tokensStylesheet, copy.stylesheet, copy.readingStylesheet, copy.voyageStylesheet];
  const expectedScripts = [copy.motionScript, copy.voyageScript];
  assert.deepEqual([...expectedLinks, ...expectedScripts].map((url) => url.split('?')[0]),
    [...styles, ...scripts].map((name) => prefix + name));
  // 安装命令是可复制的文本，可能包含地址。资源检查覆盖标签及其属性。
  const markup = (page.match(/<[^>]*>/gu) ?? []).join('\n');
  const addresses = Array.from(markup.matchAll(/(?:[a-z][\w+.-]*:)?\/\/[^\s"'<>]+/giu), (match) => match[0]);
  const allowedSet = new Set([...allowed, ...guides(allowed[1], pageDir === 'site/en')]);
  assert.deepEqual([...new Set(addresses)].sort(), [...allowedSet].sort(), '页面的外部地址只有已登记的仓库、指南和契约链接');
  assert.deepEqual(links(page).filter((link) => allowedSet.has(link)), addresses);
  assert.deepEqual(Array.from(page.matchAll(/<link\b[^>]*\bhref="([^"]+)"/gu), (match) => match[1]), expectedLinks);
  assert.deepEqual(Array.from(page.matchAll(/<script\b[^>]*>[\s\S]*?<\/script>/giu), (m) => m[0]),
    expectedScripts.map((src) => `<script src="${src}" defer></script>`),
    '只按顺序加载两份本地脚本，不接受内联脚本或额外属性');
  for (const name of scripts) assert.ok(fs.statSync(path.join(root, 'site', name)).isFile());
  const imgSrcs = Array.from(page.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/giu), (m) => m[1]);
  assert.ok(imgSrcs.length > 0, '页面应加载本地手绘素材');
  for (const src of imgSrcs) {
    assert.ok(src.startsWith(`${assetsPrefix}/`) && !src.includes('..'.repeat(2)), `图片须为本地相对路径：${src}`);
    const clean = src.split('?')[0];
    assert.ok(fs.statSync(path.join(root, pageDir, clean), { throwIfNoEntry: false })?.isFile(), `图片素材缺失：${clean}`);
  }
  assert.doesNotMatch(page, /<(?:base|style)\b|\b(?:srcset|poster|style)\s*=/iu);
  assertLocalStyles(cssList);
}

function assertLocalStyles(cssList) {
  for (const css of cssList) assert.doesNotMatch(css, /@import\b|url\s*\(/iu);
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
  assert.deepEqual(sections(zh), ['intro', 'day', 'architecture', 'features', 'naming', 'install', 'repositories']);
  assert.deepEqual(sections(en), sections(zh));
  assert.deepEqual(tags(en), tags(zh));
  assert.match(zh, /<html lang="zh-CN">/u);
  assert.match(en, /<html lang="en">/u);
  assert.deepEqual(links(zh), [
    '#main', '#intro', '#day', '#features', '#naming', '#repositories', 'en/',
    '#install', '#architecture', repoUrls[0], repoUrls[1], repoUrls[0], ...guides(repoUrls[1], false),
  ]);
  assert.deepEqual(links(en), [
    ...links(zh).slice(0, -2).map((link) => link === 'en/' ? '../' : link),
    ...guides(repoUrls[1], true),
  ]);
  for (const page of [zh, en]) {
    assert.match(page, /<footer id="license"/u);
    assert.match(page, /AGPL-3\.0-only/u);
    for (const link of links(page).filter((href) => href.startsWith('#'))) {
      assert.ok(page.includes(`id="${link.slice(1)}"`));
    }
  }
});

test('页面只加载本地样式、脚本与素材，外部链接仅有仓库、指南和契约地址', () => {
  const [zh, en] = outputs.slice(0, 2).map(read);
  const copy = JSON.parse(read('site/templates/copy.json'));
  assertResources(zh, copy.zh, 'site');
  assertResources(en, copy.en, 'site/en');
  assert.throws(() => assertResources(`${zh}<img src="https://image.example.invalid/pic.png">`, copy.zh, 'site'));
  assert.throws(() => assertResources(`${zh}<script>bad()</script>`, copy.zh, 'site'));
  assert.throws(() => assertResources(en.replace('../voyage.js', '../other.js'), copy.en, 'site/en'));
  assert.throws(() => assertResources(zh.replace('voyage.css', 'other.css'), copy.zh, 'site'));
  assert.throws(() => assertLocalStyles(['@import "https://style.example.invalid/theme.css";']));
});

test('双语首屏分别绘制海水和海沫，罗盘仍可进入架构总览', () => {
  for (const file of outputs.slice(0, 2)) {
    const page = read(file);
    for (const name of ['flow', 'sea-foam']) {
      assert.equal(page.split(`<canvas class="${name}"`).length - 1, 1);
    }
    assert.doesNotMatch(page, /class="hero__canvas"/u);
    assert.match(page, /<a class="hero__compass" href="#architecture" title="[^"]+" aria-label="[^"]+">/u);
    assert.match(page, /href="#install"/u);
    assert.equal(page.match(/class="swallow swallow--/gu).length, 10);
  }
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
  const copy = JSON.parse(read('site/templates/copy.json'));
  for (const [page, langCopy, pageDir] of [
    [zh, copy.zh, 'site'],
    [en, copy.en, 'site/en'],
  ]) {
    assert.ok(page.includes('Demo &lt;Agent&gt;'));
    assert.ok(page.includes('docker compose up &amp;&amp; echo &quot;&lt;ready&gt;&quot;'));
    assert.ok(links(page).includes(renamed.repositories.agent.url));
    assertResources(page, langCopy, pageDir, externalLinks(renamed.repositories));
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
  test('主页除指定署名外无私密名单命中', () => {
    const rules = loadNameRules(process.env.SENSITIVE_EXTRA_NAMES);
    const files = [...inputs, ...outputs, ...localFiles, 'apps/scripts/site/render-site.cjs', 'test/public/site.test.cjs'];
    for (const file of files) {
      const contents = `${file}\n${maskSiteCredits(file, read(file))}`;
      const hits = rules.filter(({ pattern }) => contents.matchAll(pattern).next().done === false)
        .map(({ item }) => item);
      assert.deepEqual(hits, [], `私密名单命中条号，文件序号 ${files.indexOf(file) + 1}`);
    }
  });
}
test('两版官网逐字保留各自 README 的题记、共创署名、登船邀请与指南', () => {
  const normalize = (text) => text.replace(/\s+/gu, ' ').replaceAll('。 ', '。').trim();
  for (const [html, suffix] of [[outputs[0], ''], [outputs[1], '.en']]) {
    const page = read(html);
    const visible = normalize(page.replace(/<[^>]+>/gu, '').replaceAll('&amp;', '&').replaceAll('&#39;', "'"));
    const lines = read(`README${suffix}.md`).split('\n');
    for (const pattern of [/^> .*docs\/ai-guide/u, /^> (?:献给|To \*\*)/u, /^WakeWeave .*[（(]ChatGPT[）)]/u, /^> (?:登船试用|Come aboard)/u]) {
      const line = lines.find((value) => pattern.test(value));
      assert.ok(line, String(pattern));
      const expected = normalize(line.replace(/^> /u, '').replaceAll('**', '').replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1'));
      assert.ok(visible.includes(expected), `${html} 缺少 README 内容：${expected}`);
    }
    for (const guide of ['ai-guide', 'setup-with-ai']) {
      const file = `docs/${guide}${suffix}.md`;
      assert.ok(read(file).trim());
      assert.ok(links(page).includes(`${config.repositories.agent.url}/blob/main/${file}`));
    }
  }
});

test('署名只在指定文件的原句中生效，重复、改写或挪到别处仍受检查', () => {
  const file = outputs[0];
  const line = read(file).split('\n').find((value) => value.includes('（ChatGPT）'));
  assert.ok(line);
  const clean = maskSiteCredits(file, line);
  assert.notEqual(clean, line);
  assert.ok(clean.includes('（ChatGPT）'));
  assert.equal(maskSiteCredits('elsewhere.html', line), line);
  assert.equal(maskSiteCredits(file, line + '!'), line + '!');
  assert.equal(maskSiteCredits(file, line + '\n' + line), clean + '\n' + line);
});
