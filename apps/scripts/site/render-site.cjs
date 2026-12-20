// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const htmlEntities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value) => value.replace(/[&<>"']/gu, (character) => htmlEntities[character]);
const escapeMarkdown = (value) => value.replace(/[\\[\]<>*_&`|]/gu, '\\$&');
const legacyProductName = 'Te' + 'ther';

function resolveCopy(copy, config) {
  return Object.fromEntries(Object.entries(copy).map(([key, value]) => [key, typeof value === 'string'
    ? value.replaceAll('[[productName]]', config.productName)
      .replaceAll('[[legacyProductName]]', legacyProductName)
    : value]));
}

function render(template, values, escape) {
  const output = template.replace(/\{\{([\w.]+)\}\}/gu, (_, key) => {
    let value = values;
    for (const part of key.split('.')) {
      value = Object.hasOwn(value ?? {}, part) ? value[part] : undefined;
    }
    if (typeof value !== 'string' || !value.trim()) throw new Error(`未设置模板变量 ${key}`);
    return escape(value, key);
  });
  if (/\{\{[^{}]*\}\}/u.test(output)) throw new Error('页面还有未替换的模板占位');
  return output;
}

function httpsAddress(value, key) {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
      || !/^\/[\w./%~-]*$/u.test(url.pathname) || value !== url.href) {
    throw new Error(`${key} 须为规范的 HTTPS 地址`);
  }
  return url;
}

function renderSiteFiles(read, config) {
  const copy = JSON.parse(read('site/templates/copy.json'));
  const html = read('site/templates/index.html').replace(
    /\{\{section\.(day|architecture|features)\}\}/gu,
    (_, section) => read(`site/templates/${section}.html`)
      .replace(/^<!-- SPDX-License-Identifier: AGPL-3\.0-only -->\n/u, '').trimEnd(),
  );
  const org = read('release/org-profile/README.md.tmpl');
  httpsAddress(config.repositories?.agent?.url, 'repositories.agent.url');
  const memoryContractUrl = config.repositories.agent.url + '/blob/HEAD/contracts/memory-service/README.md';
  const siteUrl = `${config.siteOrigin}${config.siteRootPath}`;
  const homepage = httpsAddress(siteUrl, '主页');
  if (homepage.origin !== config.siteOrigin || homepage.pathname !== config.siteRootPath
      || !homepage.pathname.endsWith('/')) {
    throw new Error('siteOrigin 须为 HTTPS 源，siteRootPath 须为以斜杠开头和结尾的路径');
  }
  const homepageLink = homepage.hostname.endsWith('.invalid')
    ? `Project homepage (placeholder) \`${siteUrl}\``
    : `[Project homepage](${siteUrl})`;

  return [
    ['site/index.html', render(html, { ...config, memoryContractUrl, legacyProductName,
      pageUrl: siteUrl, copy: resolveCopy(copy.zh, config) }, escapeHtml)],
    ['site/en/index.html', render(html, { ...config, memoryContractUrl, legacyProductName,
      pageUrl: siteUrl + 'en/', copy: resolveCopy(copy.en, config) }, escapeHtml)],
    ['release/org-profile/README.md', render(org, { ...config, legacyProductName, homepageLink }, (value, key) =>
      key === 'homepageLink' || key.endsWith('.url') ? value : escapeMarkdown(value))],
  ];
}

function renderSite(root) {
  const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
  const config = JSON.parse(read('site/site.json'));
  for (const [name, contents] of renderSiteFiles(read, config)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
}

module.exports = { renderSiteFiles };

if (require.main === module) {
  try {
    renderSite('.');
  } catch (error) {
    console.error(`主页生成失败：${error.message}`);
    process.exitCode = 1;
  }
}
