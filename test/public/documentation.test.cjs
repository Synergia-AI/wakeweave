// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { lockName } = require('../../apps/scripts/export/agent-public-lock.cjs');
const { codeRoot } = require('../../core/config/deploy-root.js');

const root = codeRoot();
const guide = 'docs/guide';
const readmes = ['README.md', 'README.en.md'];
const index = `${guide}/README.md`;

function markdownLines(markdown) {
  let fence = '';
  return markdown.replace(/<!--[\s\S]*?-->/gu, comment => comment.replace(/[^\n]/gu, ''))
    .split(/\r?\n/u)
    .map(line => {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
      if (!fence && marker) {
        fence = marker[1];
        return '';
      }
      if (!fence) return line;
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
      return '';
    });
}

const normalizeLabel = label => label.trim().replace(/\s+/gu, ' ').toLowerCase();
const referenceDefinition = /^ {0,3}\[([^\]^]+)\]:\s*(?:<([^>]+)>|(\S+))/u;
const inlineCode = /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/gu;
const markdownLink = /(?<!\\)\[((?:\\.|[^\[\]\\]|\[[^\]]*\])+)\](?:\(\s*(?:<([^>]*)>|((?:\\.|[^()\s\\]|\([^()]*\))*))(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)|\[([^\]]*)\])?/gu;
const autolink = /<((?:[a-z][a-z\d+.-]*:|\/\/)[^<>\s]+)>/giu;
const htmlLink = /<(?:a|img|link|script)\s+[^>]*?\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/giu;

function links(lines) {
  const references = new Map();
  for (const line of lines) {
    const match = referenceDefinition.exec(line);
    if (match && !references.has(normalizeLabel(match[1]))) {
      references.set(normalizeLabel(match[1]), match[2] ?? match[3]);
    }
  }

  const found = [];
  lines.forEach((line, index) => {
    if (referenceDefinition.test(line)) return;
    const add = href => {
      if (href !== undefined) {
        found.push({ href: href.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^`_{|}~])/gu, '$1'), line: index + 1 });
      }
    };
    const text = line.replace(inlineCode, code => ' '.repeat(code.length))
      .replace(markdownLink, (match, label, bracketed, bare, ref) => {
        add(bracketed ?? bare ?? references.get(normalizeLabel(ref || label)));
        return ' '.repeat(match.length);
      });
    for (const match of text.matchAll(htmlLink)) add(match[1] ?? match[2] ?? match[3]);
    for (const match of text.matchAll(autolink)) add(match[1]);
  });
  return found;
}

function headings(lines) {
  return lines.flatMap((line, index) => {
    const atx = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/u.exec(line);
    if (atx) return [{ level: atx[1].length, title: atx[2].replace(/\s+#+$/u, '') }];
    if (!line.trim() || line.startsWith('    ')) return [];
    const underline = /^ {0,3}(=+|-+)\s*$/u.exec(lines[index + 1] ?? '');
    return underline ? [{ level: underline[1][0] === '=' ? 1 : 2, title: line.trim() }] : [];
  });
}

function anchors(lines) {
  const seen = new Set();
  for (const { title } of headings(lines)) {
    const base = title.toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replaceAll(' ', '-');
    let slug = base;
    for (let suffix = 1; seen.has(slug); suffix++) slug = `${base}-${suffix}`;
    seen.add(slug);
  }
  for (const line of lines) {
    for (const match of line.matchAll(/<a\s+[^>]*?\b(?:id|name)=["']([^"']+)["'][^>]*>/giu)) seen.add(match[1]);
  }
  return seen;
}

function relativeTarget(page, href) {
  if (/^(?:[a-z][a-z\d+.-]*:|\/)/iu.test(href)) return null;
  const [queryPath, fragment] = href.split(/#(.*)/u);
  const local = decodeURIComponent(queryPath.split('?')[0]);
  const absolute = local ? path.resolve(root, path.dirname(page), local) : path.join(root, page);
  return { file: path.relative(root, absolute), fragment: decodeURIComponent(fragment ?? '') };
}

function read(page) {
  const source = fs.readFileSync(path.join(root, page), 'utf8');
  // 模板中的地址由站点渲染器填充。填充后的两份 HTML 也在发行锁内检查。
  return markdownLines(page.startsWith('site/templates/') && page.endsWith('.html')
    ? source.replace(/\b(href|src)="[^"]*\{\{[^{}"]+\}\}[^"]*"/gu, '$1=""') : source);
}

function brokenLinks(page, lines, published) {
  const broken = [];
  for (const { href, line } of links(lines)) {
    const issue = message => broken.push(`${page}:${line} ${href}（${message}）`);
    let target;
    try {
      target = relativeTarget(page, href);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      issue('无效的 URL 编码');
      continue;
    }
    if (!target) continue;
    let { file, fragment } = target;
    if (page.endsWith('.html') && href.split(/[?#]/u)[0].endsWith('/')) file = path.join(file, 'index.html');
    if (file === '..' || file.startsWith(`..${path.sep}`)
      || (published && !published.has(file))
      || !fs.statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile()) {
      issue('目标文件不存在或在仓库外');
    } else if (fragment && /\.md$/iu.test(file) && !anchors(read(file)).has(fragment)) {
      issue('目标章节不存在');
    }
  }
  return broken;
}

function guides() {
  return fs.readdirSync(path.join(root, guide), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
    .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)))
    .sort();
}

function structure(lines) {
  return { headingLevels: headings(lines).map(({ level }) => level), linkCount: links(lines).length };
}

test('公开文档的相对链接指向存在的文件和 Markdown 章节', () => {
  const pages = [...readmes, 'SECURITY.md', 'CONTRIBUTING.md', ...guides()];
  const broken = pages.flatMap(page => brokenLinks(page, read(page)));
  assert.deepEqual(broken, []);
});

// 以发行锁为准，维护树、运行生成的文件均不能补足导出物中的断链。
test('导出物中每份文档的相对链接及英文安装入口均可在包内解析', { skip: !fs.existsSync(path.join(root, lockName)) }, () => {
  const lock = JSON.parse(fs.readFileSync(path.join(root, lockName), 'utf8'));
  const published = new Set(lock.files.map(entry => entry.path));
  const pages = [...published].filter(file => file.endsWith('.md') || file.endsWith('.html'));
  const broken = pages.flatMap(page => brokenLinks(page, read(page), published));
  for (const page of ['README.en.md', 'docs/guide/README.en.md']) {
    if (!published.has(page)) { broken.push(page); continue; }
    const destinations = links(read(page)).map(({ href }) => relativeTarget(page, href)?.file);
    for (const target of ['docs/guide/install.en.md', 'docs/setup-with-ai.en.md']) {
      if (!destinations.includes(target) || !published.has(target)) broken.push(`${page} → ${target}`);
    }
  }
  assert.deepEqual(broken, []);
});

test('指南目录对每篇指南恰好链接一次', () => {
  const listed = links(read(index)).flatMap(({ href }) => {
    const target = relativeTarget(index, href);
    return target?.file.startsWith(`${guide}/`) && !target.fragment ? [target.file] : [];
  }).sort();
  assert.deepEqual(listed, guides().filter(page => page !== index));
});

test('双语升级排障说明常见日志，目录能直接跳到', () => {
  for (const [suffix, anchor, wait, ignore] of [
    ['.md', '升级日志说明', /等待|等它|等对应/u, /可以忽略/u],
    ['.en.md', 'upgrade-log-messages', /wait|while replay finishes/iu, /can ignore/u],
  ]) {
    const indexPage = `${guide}/README${suffix}`;
    const installPage = `${guide}/install${suffix}`;
    assert.ok(links(read(indexPage)).some(({ href }) => href === `install${suffix}#${anchor}`));
    const install = read(installPage);
    assert.ok(anchors(install).has(anchor));
    const coordination = install.find(line => line.includes('COORD_UNAVAILABLE'));
    assert.match(coordination ?? '', /\[flow-ack\] 恢复失败.*\[migrate\] 通知仍待恢复/u);
    assert.match(coordination, ignore);
    const replay = install.find(line => line.includes('[engine-checkpoint] 缺少首次换版种子；请求现存事件'));
    assert.match(replay ?? '', /delivery=confirmed.*\.agent-notification-checkpoint\.json/u);
    assert.match(replay, wait);
    const relay = install.find(line => line.includes('[memory-worker] 文件中继临时票据对账未完成'));
    assert.match(relay ?? '', /`done`.*`failed`/u);
    assert.match(relay, wait);
  }
});

test('公开说明不提包里没有的测试、工具和仓库', () => {
  for (const page of [...readmes, 'CONTRIBUTING.md', ...guides()]) {
    assert.deepEqual(read(page).flatMap((line, index) =>
      /维护树|维护检出|维护仓库的|maintenance tree|maintenance checkout|[a-z]-console\b(?!\.)/iu.test(line) ? [`${page}:${index + 1}`] : []), []);
  }
});

test('英文指南目录和架构页的模块链接均指向公开英文参考', () => {
  const originals = guides().filter(page => page.startsWith(`${guide}/modules/`) && !page.endsWith('.en.md'));
  const english = page => page.replace(/\.md$/u, '.en.md');
  for (const name of ['README.en.md', 'architecture.en.md']) {
    const page = `${guide}/${name}`;
    const destinations = new Set(links(read(page)).map(({ href }) => relativeTarget(page, href)?.file));
    assert.deepEqual(originals.filter(original => destinations.has(original) || !destinations.has(english(original))), [], page);
  }
});

test('双语 README 的标题层级、章节数和链接数一致', () => {
  const [zh, en] = readmes.map(page => structure(read(page)));
  assert.deepEqual(en, zh);
});

test('链接检查跳过示例代码和外链，能发现缺失文件和章节', () => {
  const lines = markdownLines([
    '<!-- [注释](missing.md) -->',
    '```md',
    '[示例](missing.md)',
    '```',
    '`[行内示例](missing.md)`',
    '[外链](https://example.invalid/file.md)',
    '[章节][上手]',
    '[上手]: docs/guide/install.md#%E5%8D%87%E7%BA%A7%E5%92%8C%E5%81%9C%E6%AD%A2',
    '[坏路径](docs/guide/missing.md)',
    '<a href="docs/guide/install.md#missing">坏章节</a>',
  ].join('\n'));
  assert.deepEqual(brokenLinks('README.md', lines), [
    'README.md:9 docs/guide/missing.md（目标文件不存在或在仓库外）',
    'README.md:10 docs/guide/install.md#missing（目标章节不存在）',
  ]);
});
