// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 按公开目标名识别示例目录及 config.example.json、.env.example 等文件。
const examplePath = /(?:^|\/)(?:examples?|samples?)(?:\/|\.|$)|[.](?:example|sample)(?:\.|$)/iu;
const namedConfig = /(?:^|\/)(?:example|sample)[-_][^/]*\.(?:json|toml|ya?ml|env|conf|ini)$/iu;
const guidePath = /^(?:README(?:\.[\w-]+)?|docs\/guide\/(?:[^/]+\/)*[^/]+)\.md$/iu;
const reservedName = /(?:^|\.)(?:invalid|test|example|localhost|example\.(?:com|net|org))$/iu;
const localOrDocumentationIP = /^(?:127\.\d+\.\d+\.\d+|0\.0\.0\.0|(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d+|\[(?:::1|::|2001:db8:[\da-f:]*)\])$/iu;
const plistDoctype = '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">';

const urlAuthority = /(?:\b[a-z][\w+.-]*:|(?<=["'=`]))\/\/([^/?#\s"'<>|`)]+)/giu;
const sshHost = /\b[\w.-]+@([\w.-]+\.[\w-]+)/gu;
const quotedHost = /\b(?:\w*(?:host(?:name)?|domain|url|origin|endpoint)|raceSsh)["']?\s*:\s*["']([\w.@:[\]-]+)(?!\/\/)(?=["'/])/giu;
const assignedHost = /\b[A-Z_]*(?:HOST(?:NAME)?|DOMAIN|URL|ORIGIN|ENDPOINT)=["']?([\w.@:[\]-]+)(?!\/\/)(?=["'\s/]|$)/gu;
const configHost = /^\s*(?:[\w-]*(?:host(?:name)?|domain|url|origin|endpoint)|raceSsh)\s*[:=]\s*["']?([\w.@:[\]-]+)(?!\/\/)(?=["'\s/]|$)/iu;
const optionHost = /--(?:domain|host)(?:=|\s+)["']?([\w-]+(?:\.[\w-]+)+)/giu;

function allowedAddress(authority) {
  // Docker 档案从环境变量装配访问源，公开文件中没有部署方填入的主机。
  if (/^\$\{[A-Z_]\w*\}(?::\d+)?$/iu.test(authority)) return true;
  const host = URL.parse('http://' + authority)?.hostname.replace(/\.$/u, '');
  if (!host) return false;
  return reservedName.test(host) || localOrDocumentationIP.test(host);
}

function checkExampleAddresses(file, bytes) {
  const guide = guidePath.test(file);
  if (!guide && !examplePath.test(file) && !namedConfig.test(file)) return;
  let fence = null;
  const lines = bytes.toString('utf8').split(/\r?\n/u);
  for (const [index, raw] of lines.entries()) {
    let line = raw;
    if (guide) {
      const marker = /^\s*`{3,}(\w*)/u.exec(raw);
      if (marker) {
        fence = fence === null ? marker[1].toLowerCase() : null;
        continue;
      }
      // 指南里的配置块和行内配置也属于示例。安装命令和正文的项目链接有实际用途。
      if (fence === null) line = [...raw.matchAll(/`([^`]+)`/gu)].map(match => match[1]).join(' ');
      else if (!/^(?:jsonc?|ya?ml|env|toml|ini|js|cjs|javascript)$/u.test(fence)) continue;
    }
    if (file.endsWith('.json')) line = line.replaceAll('\\/', '/');
    // plist 的标准 DTD 是格式标识。其余行仍须逐个检查。
    if (file.endsWith('.plist') && line.trim() === plistDoctype) continue;
    const check = authority => {
      if (!allowedAddress(authority)) {
        throw new Error('公开示例地址须使用保留域名或本机地址：' + file + ':' + (index + 1));
      }
    };
    for (const pattern of [urlAuthority, sshHost, quotedHost, assignedHost, optionHost]) {
      for (const [, authority] of line.matchAll(pattern)) check(authority);
    }
    if (guide || /(?:\.(?:ya?ml|ini|toml|conf)(?:\.|$)|(?:^|\/)\.env\b)/iu.test(file)) {
      const authority = configHost.exec(line)?.[1];
      if (authority) check(authority);
    }
  }
}

module.exports = { checkExampleAddresses };
