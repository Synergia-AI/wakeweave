#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// dep-graph.cjs —— 重构第二阶段的依赖测量工具（零依赖，只读）。
//
// 输入：搬家之后默认读真实目录树：模块 = 实际目录（见 module-of-dir.cjs），文件取 git ls-files；
//       给 --map <归属表> 时仍按「原路径读源码、套归属表」算（搬家前的虚拟图，历史对照用；归属表格式：原路径<TAB>目标路径<TAB>模块<TAB>标记）。
// 做法：读每个代码文件，静态抽出 require / import() / require.resolve / ESM import，
//       另把参数不是字面量的 require、以路径 fork/spawn/execFile 的调用单列为「动态」；
//       再套上模块归属，算模块级依赖边、互相依赖的模块对、文件级强连通分量（循环）、
//       违反依赖方向的边、各模块入度出度、被最多模块直接引用的文件。
// 输出：--json <文件> 写完整 JSON；默认往 stdout 打一份可读摘要。
// --check：有循环或方向违规时非零退出；配 --baseline <文件> 时只拦「比基线多出来的」。
// --write-baseline <文件>：把当前的循环和违规写成基线（键用目标路径，搬家后仍稳定）。
//
// 用法：
//   node apps/scripts/refactor/dep-graph.cjs [--root <仓库根>] [--map <tsv>] [--json <out.json>]
//        [--check] [--baseline <基线.json>] [--write-baseline <基线.json>] [--quiet] [--tree]
// --tree：另打一份目标目录树（每个目录的文件数、代码文件数、总行数）。
//
// 已知局限（只记录，不掩饰）：去注释用的是轻量状态机，正则字面量里出现引号或 // 时可能误判；
// 参数是变量的 require 只能列出位置，无法解析目标。

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { moduleOfPath } = require('./module-of-dir.cjs');

const CODE_RE = /\.(c?js|mjs)$/;
const RESOLVE_EXTS = ['', '.js', '.cjs', '.mjs', '.json', '/index.js', '/index.cjs'];

// ── 归属表 ──────────────────────────────────────────────────────────────
function parseMap(text) {
  const rows = [];
  const problems = [];
  text.split('\n').forEach((line, i) => {
    if (!line.trim() || line.startsWith('#')) return;
    const cols = line.split('\t');
    if (cols.length < 3) { problems.push(`第 ${i + 1} 行列数不足`); return; }
    rows.push({ source: cols[0], target: cols[1], module: cols[2], marks: (cols[3] || '').split(',').filter(Boolean) });
  });
  const seenSource = new Map();
  const seenTarget = new Map();
  for (const row of rows) {
    if (seenSource.has(row.source)) problems.push(`原路径重复：${row.source}`);
    if (seenTarget.has(row.target)) problems.push(`目标路径冲突：${row.target}（${seenTarget.get(row.target)} 与 ${row.source}）`);
    seenSource.set(row.source, row);
    seenTarget.set(row.target, row.source);
  }
  return { rows, bySource: seenSource, problems };
}

// 真实目录树当归属表用：每个被 git 跟踪的文件，路径就是它自己的目标路径，模块按目录判断。
// 仓库根下的代码文件是入口薄壳，只转发、不是依赖关系的一部分，不参与。
function treeMapText(root) {
  let rawFiles;
  if (fs.existsSync(path.join(root, '.git'))) {
    rawFiles = execFileSync('git', ['-C', root, 'ls-files', '-z'], { maxBuffer: 1 << 28 }).toString('utf8').split('\0').filter(Boolean);
  } else if (fs.existsSync(path.join(root, 'public-export.lock.json'))) {
    rawFiles = (JSON.parse(fs.readFileSync(path.join(root, 'public-export.lock.json'), 'utf8')).files || []).map((f) => f.path);
  } else {
    rawFiles = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === '.git' || e.name === 'node_modules') continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile()) rawFiles.push(path.relative(root, full).split(path.sep).join('/'));
      }
    };
    walk(root);
  }
  return rawFiles.filter((f) => fs.existsSync(path.join(root, f)) && !(CODE_RE.test(f) && !f.includes('/')))
    .map((f) => `${f}\t${f}\t${moduleOfPath(f)}\t`).join('\n');
}

// ── 去注释（保留字符串，以便后面认字面量） ────────────────────────────────
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop; continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && src[j] !== c) { if (src[j] === '\\') j++; if (c !== '`' && src[j] === '\n') break; j++; }
      out += src.slice(i, j + 1); i = j + 1; continue;
    }
    out += c; i++;
  }
  return out;
}

// 去完注释后的代码里，字符串字面量占的区间（用来排除「字符串里写着 require(...)」这类假依赖）
function stringRanges(code) {
  const ranges = [];
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c !== '"' && c !== "'" && c !== '`') continue;
    let j = i + 1;
    while (j < code.length && code[j] !== c) { if (code[j] === '\\') j++; if (c !== '`' && code[j] === '\n') break; j++; }
    ranges.push([i, j]);
    i = j;
  }
  return ranges;
}
function inString(ranges, index) {
  let lo = 0; let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (index < ranges[mid][0]) hi = mid - 1; else if (index > ranges[mid][1]) lo = mid + 1; else return true;
  }
  return false;
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

// ── 从一个文件里抽依赖 ───────────────────────────────────────────────────
const LITERAL = String.raw`(['"])([^'"\n]+)\1|\x60([^\x60$\n]+)\x60`;
const STATIC_PATTERNS = [
  { kind: 'require', re: new RegExp(String.raw`(?<![\w$.])require\s*\(\s*(?:${LITERAL})\s*\)`, 'g') },
  { kind: 'require.resolve', re: new RegExp(String.raw`require\.resolve\s*\(\s*(?:${LITERAL})`, 'g') },
  { kind: 'import()', re: new RegExp(String.raw`(?<![\w$.])import\s*\(\s*(?:${LITERAL})\s*\)`, 'g') },
  { kind: 'import', re: new RegExp(String.raw`^\s*(?:import|export)\s[^;'"]*?from\s*(?:${LITERAL})`, 'gm') },
];
const DYNAMIC_REQUIRE = /(?<![\w$.])(require|import)\s*\(\s*(?!['"`][^'"`]*['"`]\s*\))([^)]{0,160})\)/g;
const PROCESS_CALL = /\b(fork|spawn|spawnSync|execFile|execFileSync|exec|execSync|Worker)\s*\(([^;]{0,240})/g;
const PATH_CALL = /path\.(?:join|resolve)\(\s*([A-Za-z_$][\w$]*)\s*((?:,\s*(?:'[^'\n]*'|"[^"\n]*"|`[^`$\n]*`)\s*)*)\)/g;
const ALIAS_DEF = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]{0,200})/g;
const DIR_EXPR = /path\.(?:join|resolve)\(\s*__dirname\s*((?:,\s*(?:'[^'\n]*'|"[^"\n]*")\s*)*)\)|path\.dirname\(\s*__dirname\s*\)|__dirname\b/;

function literalsOf(argText) {
  return [...String(argText || '').matchAll(/['"`]([^'"`\n]*)['"`]/g)].map((x) => x[1]);
}

// 「以位置找代码」：base 是 __dirname 或者等于 path.join(__dirname, …字面量) 的变量。
function dirAliases(code, ranges = []) {
  const aliases = new Map([['__dirname', '.']]);
  let m;
  ALIAS_DEF.lastIndex = 0;
  while ((m = ALIAS_DEF.exec(code))) {
    if (inString(ranges, m.index)) continue; // 字符串里写的 const ROOT = … 是被测代码的样本，不是这个文件自己的别名
    const d = m[2].match(DIR_EXPR);
    if (!d || /require\s*\(/.test(m[2].slice(0, d.index))) continue;
    aliases.set(m[1], d[0].startsWith('path.dirname') ? '..' : path.posix.join('.', ...literalsOf(d[1])));
  }
  return aliases;
}
function pathSpec(aliases, base, args) {
  if (!aliases.has(base)) return null;
  const lits = literalsOf(args);
  if (!lits.length) return null;
  const joined = path.posix.join(aliases.get(base), ...lits);
  return joined.startsWith('.') ? joined : `./${joined}`;
}

function extract(src) {
  const code = stripComments(src);
  const ranges = stringRanges(code);
  const aliases = dirAliases(code, ranges);
  const found = [];
  for (const { kind, re } of STATIC_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(code))) {
      const at = m.index + m[0].search(/\S/);
      if (inString(ranges, at)) continue;
      found.push({ kind, spec: m[2] || m[3], line: lineOf(code, m.index) });
    }
  }
  const dynamic = [];
  let m;
  DYNAMIC_REQUIRE.lastIndex = 0;
  while ((m = DYNAMIC_REQUIRE.exec(code))) {
    if (inString(ranges, m.index)) continue;
    const expr = m[2].trim();
    if (!expr) continue;
    const line = lineOf(code, m.index);
    const pc = expr.match(/^path\.(?:join|resolve)\(\s*([A-Za-z_$][\w$]*)\s*((?:,\s*(?:'[^'\n]*'|"[^"\n]*"|`[^`$\n]*`)\s*)*)\)?\s*$/);
    const cat = expr.match(/^([A-Za-z_$][\w$]*)\s*\+\s*['"`]\/?([^'"`\n]+)['"`]\s*$/);
    const fallback = expr.match(/\|\|\s*['"`](\.{1,2}\/[^'"`\n]+)['"`]\s*$/);
    const spec = pc ? pathSpec(aliases, pc[1], pc[2])
      : cat ? pathSpec(aliases, cat[1], `'${cat[2]}'`)
        : fallback ? fallback[1] : null;
    if (spec) found.push({ kind: `${m[1]}(path.join)`, spec, line });
    dynamic.push({ kind: spec ? `path-${m[1]}` : `dynamic-${m[1]}`, expr: expr.slice(0, 120), line, literal: spec });
  }
  PROCESS_CALL.lastIndex = 0;
  while ((m = PROCESS_CALL.exec(code))) {
    if (inString(ranges, m.index)) continue;
    const args = m[2];
    let spec = null;
    PATH_CALL.lastIndex = 0;
    let pm;
    while (!spec && (pm = PATH_CALL.exec(args))) { const s = pathSpec(aliases, pm[1], pm[2]); if (s && CODE_RE.test(s)) spec = s; }
    const lit = args.match(/['"`]([^'"`\n]*\.(?:c?js|mjs))['"`]/);
    if (!spec && lit) spec = lit[1].startsWith('.') || lit[1].startsWith('/') ? lit[1] : `./${lit[1]}`;
    const usesDir = /__dirname|__filename|process\.execPath|process\.argv\[1\]/.test(args);
    if (!spec && !usesDir) continue;
    dynamic.push({ kind: `spawn:${m[1]}`, expr: args.replace(/\s+/g, ' ').slice(0, 120), line: lineOf(code, m.index), literal: spec });
  }
  PATH_CALL.lastIndex = 0;
  while ((m = PATH_CALL.exec(code))) {
    const spec = pathSpec(aliases, m[1], m[2]);
    if (!spec || !CODE_RE.test(spec)) continue;
    const line = lineOf(code, m.index);
    if (dynamic.some((d) => d.line === line && d.literal === spec)) continue;
    dynamic.push({ kind: 'dirname-path', expr: m[0].slice(0, 120), line, literal: spec });
  }
  return { found, dynamic };
}

function resolveSpec(root, fromFile, spec, known) {
  if (!spec.startsWith('.') && !spec.startsWith('/')) return { type: 'package', spec };
  const base = spec.startsWith('/') ? spec : path.join(path.dirname(fromFile), spec);
  const norm = path.normalize(base);
  for (const ext of RESOLVE_EXTS) {
    const cand = path.normalize(norm + ext);
    if (known.has(cand)) return { type: 'internal', file: cand };
  }
  if (norm.startsWith('..')) return { type: 'external', file: norm };
  const abs = path.join(root, norm);
  for (const ext of RESOLVE_EXTS) if (fs.existsSync(abs + ext) && fs.statSync(abs + ext).isFile()) return { type: 'untracked', file: norm + ext };
  return { type: 'missing', file: norm };
}

// ── 图算法 ───────────────────────────────────────────────────────────────
function tarjan(nodes, adj) {
  let index = 0;
  const idx = new Map(); const low = new Map(); const onStack = new Set(); const stack = []; const out = [];
  function strong(v) {
    // 迭代版，避免深递归
    const work = [[v, 0]];
    idx.set(v, index); low.set(v, index); index++; stack.push(v); onStack.add(v);
    while (work.length) {
      const frame = work[work.length - 1];
      const [node] = frame;
      const next = [...(adj.get(node) || [])];
      if (frame[1] < next.length) {
        const w = next[frame[1]++];
        if (!idx.has(w)) { idx.set(w, index); low.set(w, index); index++; stack.push(w); onStack.add(w); work.push([w, 0]); }
        else if (onStack.has(w)) low.set(node, Math.min(low.get(node), idx.get(w)));
        continue;
      }
      work.pop();
      if (work.length) { const parent = work[work.length - 1][0]; low.set(parent, Math.min(low.get(parent), low.get(node))); }
      if (low.get(node) === idx.get(node)) {
        const comp = [];
        let w;
        do { w = stack.pop(); onStack.delete(w); comp.push(w); } while (w !== node);
        if (comp.length > 1 || (adj.get(node) || new Set()).has(node)) out.push(comp.sort());
      }
    }
  }
  for (const v of nodes) if (!idx.has(v)) strong(v);
  return out;
}

// 依赖方向：apps → 各模块 → core；core 不许指向模块；contracts 不许指向实现；
// 人格包只依赖自身和 core/contracts，不能反向引用引擎或其他运行模块。
// 生产代码不许指向 apps（apps 之间除外）和 test；legacy 视为隔离区，只报不进主图方向规则。
const NON_PRODUCTION = new Set(['test', 'docs', 'deploy', 'legacy']);
function top(module) { return module.split('/')[0]; }
function directionViolation(fromModule, toModule) {
  const a = top(fromModule); const b = top(toModule);
  if (fromModule === toModule) return null;
  if (a === 'test') return null;
  if (a === 'shared' && (b === 'persona' || toModule === 'apps/engine')) return 'shared-to-engine-or-persona';
  if (b === 'test') return 'production-to-test';
  if (fromModule === 'core/contracts') return 'contracts-to-implementation';
  if (a === 'persona' && b !== 'persona' && toModule !== 'core/contracts') return 'persona-to-engine';
  if (a === 'core' && b !== 'core') return 'core-to-module';
  if (b === 'apps' && a !== 'apps' && !NON_PRODUCTION.has(a)) return 'module-to-apps';
  if (a !== 'legacy' && b === 'legacy') return 'to-legacy';
  return null;
}

function personaPackViolation(from, to) {
  if (!/^persona\/example(?:\/|$)/.test(to.target)) return null;
  if (NON_PRODUCTION.has(top(from.module)) || from.target.startsWith('persona/')) return null;
  if (/^apps\/shared\/install-[\w-]+-persona-pack\.js$/.test(from.target)) return null;
  return 'engine-to-persona-pack';
}

// ── 主分析 ───────────────────────────────────────────────────────────────
function analyze({ root, mapText }) {
  const map = parseMap(mapText);
  const known = new Set(map.rows.map((r) => r.source));
  const fileEdges = []; const dynamicRefs = []; const externalEdges = []; const unresolved = [];
  for (const row of map.rows) {
    const abs = path.join(root, row.source);
    if (!CODE_RE.test(row.source)) {
      if (!fs.existsSync(abs)) map.problems.push(`表里的文件不存在：${row.source}`);
      continue;
    }
    let src;
    try { src = fs.readFileSync(abs, 'utf8'); } catch { map.problems.push(`读不到：${row.source}`); continue; }
    const { found, dynamic } = extract(src);
    for (const ref of found) {
      const res = resolveSpec(root, row.source, ref.spec, known);
      if (res.type === 'internal') fileEdges.push({ from: row.source, to: res.file, kind: ref.kind, line: ref.line });
      else if (res.type === 'external') externalEdges.push({ from: row.source, to: res.file, kind: ref.kind, line: ref.line });
      else if (res.type !== 'package') unresolved.push({ from: row.source, spec: ref.spec, type: res.type, line: ref.line });
    }
    for (const ref of dynamic) {
      let resolved = null;
      if (ref.literal) {
        const res = resolveSpec(root, row.source, ref.literal.startsWith('.') ? ref.literal : `./${ref.literal}`, known);
        if (res.type === 'internal') resolved = res.file;
      }
      dynamicRefs.push({ from: row.source, ...ref, resolved });
    }
  }
  // 去重（同一对文件多次 require 只算一条边）
  const edgeKey = new Map();
  for (const e of fileEdges) { const k = `${e.from}\u0000${e.to}`; if (!edgeKey.has(k)) edgeKey.set(k, e); }
  const edges = [...edgeKey.values()];
  const rowOf = (f) => map.bySource.get(f);
  const adj = new Map();
  for (const e of edges) { if (!adj.has(e.from)) adj.set(e.from, new Set()); adj.get(e.from).add(e.to); }
  const sccs = tarjan([...known].filter((f) => CODE_RE.test(f)), adj)
    .map((c) => c.map((f) => rowOf(f).target).sort());

  const modEdges = new Map();
  const violations = [];
  const referrers = new Map();
  for (const e of edges) {
    const a = rowOf(e.from); const b = rowOf(e.to);
    if (!referrers.has(e.to)) referrers.set(e.to, new Set());
    referrers.get(e.to).add(a.module);
    const rules = [directionViolation(a.module, b.module), personaPackViolation(a, b)];
    for (const rule of rules.filter(Boolean)) {
      violations.push({ rule, from: a.target, to: b.target, fromModule: a.module, toModule: b.module, line: e.line });
    }
    if (a.module === b.module) continue;
    const k = `${a.module} -> ${b.module}`;
    if (!modEdges.has(k)) modEdges.set(k, { from: a.module, to: b.module, count: 0, examples: [] });
    const me = modEdges.get(k); me.count++;
    if (me.examples.length < 3) me.examples.push(`${a.target} → ${b.target}`);
  }
  const moduleEdges = [...modEdges.values()].sort((x, y) => y.count - x.count);
  // 互相依赖和模块级循环只看生产模块之间（测试、文档、legacy 引用谁都不算耦合）
  const prod = (m) => !NON_PRODUCTION.has(top(m)) && m !== '(root)';
  const mutualPairs = [];
  for (const me of moduleEdges.filter((e) => prod(e.from) && prod(e.to))) {
    const back = modEdges.get(`${me.to} -> ${me.from}`);
    if (back && me.from < me.to) mutualPairs.push({ a: me.from, b: me.to, aToB: me.count, bToA: back.count, aToBExamples: me.examples, bToAExamples: back.examples });
  }
  const modAdj = new Map();
  for (const me of moduleEdges.filter((e) => prod(e.from) && prod(e.to))) { if (!modAdj.has(me.from)) modAdj.set(me.from, new Set()); modAdj.get(me.from).add(me.to); }
  const modules = [...new Set(map.rows.map((r) => r.module))].sort();
  const moduleSccs = tarjan(modules.filter(prod), modAdj);
  const degree = modules.map((m) => {
    const out = moduleEdges.filter((e) => e.from === m); const inn = moduleEdges.filter((e) => e.to === m);
    const files = map.rows.filter((r) => r.module === m);
    const lines = files.reduce((s, r) => s + countLines(path.join(root, r.source)), 0);
    return { module: m, files: files.length, lines, outModules: out.length, outEdges: out.reduce((s, e) => s + e.count, 0), inModules: inn.length, inEdges: inn.reduce((s, e) => s + e.count, 0) };
  });
  const topReferenced = [...referrers.entries()]
    .map(([f, mods]) => ({ file: rowOf(f).target, source: f, module: rowOf(f).module, referencingModules: [...mods].filter((m) => m !== rowOf(f).module).sort() }))
    .map((x) => ({ ...x, count: x.referencingModules.length }))
    .sort((x, y) => y.count - x.count || x.file.localeCompare(y.file)).slice(0, 20);
  const sharedTargets = {};
  for (const e of externalEdges) sharedTargets[e.to] = (sharedTargets[e.to] || 0) + 1;
  return {
    problems: map.problems,
    summary: {
      mapRows: map.rows.length, codeFiles: [...known].filter((f) => CODE_RE.test(f)).length, modules: modules.length,
      productionModules: modules.filter(prod).length,
      fileEdges: edges.length, productionFileEdges: edges.filter((e) => prod(rowOf(e.from).module) && prod(rowOf(e.to).module)).length,
      moduleEdges: moduleEdges.length, productionModuleEdges: moduleEdges.filter((e) => prod(e.from) && prod(e.to)).length, mutualModulePairs: mutualPairs.length,
      fileCycles: sccs.length, filesInCycles: sccs.reduce((s, c) => s + c.length, 0), moduleCycles: moduleSccs.length,
      directionViolations: violations.length, dynamicRefs: dynamicRefs.length, externalEdges: externalEdges.length, unresolved: unresolved.length,
    },
    fileEdges: edges.map((e) => ({ ...e, fromTarget: rowOf(e.from).target, toTarget: rowOf(e.to).target })),
    dynamicRefs, externalEdges, sharedTargets, unresolved, moduleEdges, mutualPairs, fileCycles: sccs, moduleCycles: moduleSccs,
    violations, degree, topReferenced,
  };
}

function countLines(abs) {
  try { const t = fs.readFileSync(abs, 'utf8'); return t.length ? t.split('\n').length - (t.endsWith('\n') ? 1 : 0) : 0; } catch { return 0; }
}

// ── 基线 ─────────────────────────────────────────────────────────────────
function baselineOf(result) {
  return {
    schema: 1,
    cycles: result.fileCycles.map((c) => c.join(' | ')).sort(),
    violations: [...new Set(result.violations.map((v) => `${v.rule}: ${v.from} -> ${v.to}`))].sort(),
  };
}
function compareBaseline(result, baseline) {
  const now = baselineOf(result);
  const was = { cycles: new Set(baseline.cycles || []), violations: new Set(baseline.violations || []) };
  return {
    newCycles: now.cycles.filter((c) => !was.cycles.has(c)),
    newViolations: now.violations.filter((v) => !was.violations.has(v)),
    fixedCycles: [...was.cycles].filter((c) => !now.cycles.includes(c)),
    fixedViolations: [...was.violations].filter((v) => !now.violations.includes(v)),
  };
}

// ── 可读摘要 ─────────────────────────────────────────────────────────────
function renderSummary(r) {
  const s = r.summary;
  const L = [];
  L.push('== dep-graph 摘要 ==');
  L.push(`归属表行数 ${s.mapRows}，代码文件 ${s.codeFiles}，模块 ${s.modules}（其中生产模块 ${s.productionModules}）`);
  L.push(`文件级边 ${s.fileEdges}（生产代码之间 ${s.productionFileEdges}），模块级边 ${s.moduleEdges}（生产模块之间 ${s.productionModuleEdges}）`);
  L.push(`互相依赖的生产模块对 ${s.mutualModulePairs}`);
  L.push(`文件级循环（强连通分量）${s.fileCycles}（涉及 ${s.filesInCycles} 个文件），生产模块级循环（强连通分量）${s.moduleCycles}`);
  L.push(`方向违规 ${s.directionViolations}，动态引用 ${s.dynamicRefs}，指向仓库外（shared 等）${s.externalEdges}，解析不了 ${s.unresolved}`);
  if (r.problems.length) { L.push(`-- 归属表问题 ${r.problems.length} --`); r.problems.slice(0, 20).forEach((p) => L.push(`  ${p}`)); }
  L.push('-- 互相依赖的模块对 --');
  for (const p of r.mutualPairs) L.push(`  ${p.a} ⇄ ${p.b}  (${p.aToB} / ${p.bToA})`);
  L.push('-- 方向违规（按规则计数）--');
  const byRule = {};
  for (const v of r.violations) byRule[`${v.rule}  ${v.fromModule} -> ${v.toModule}`] = (byRule[`${v.rule}  ${v.fromModule} -> ${v.toModule}`] || 0) + 1;
  Object.entries(byRule).sort((a, b) => b[1] - a[1]).forEach(([k, n]) => L.push(`  ${n}\t${k}`));
  L.push('-- 生产模块级强连通分量 --');
  r.moduleCycles.forEach((c, i) => L.push(`  #${i + 1} (${c.length}) ${c.join(', ')}`));
  L.push('-- 文件级循环 --');
  r.fileCycles.forEach((c, i) => L.push(`  #${i + 1} (${c.length}) ${c.slice(0, 6).join(', ')}${c.length > 6 ? ' …' : ''}`));
  L.push('-- 被最多模块直接引用的文件（前 20）--');
  r.topReferenced.forEach((t) => L.push(`  ${t.count}\t${t.file}`));
  return L.join('\n');
}

// 目标目录树：每个目录（含所有上级）的文件数和总行数，按目标路径汇总
function renderTree(root, mapText) {
  const dirs = new Map();
  for (const row of parseMap(mapText).rows) {
    const lines = countLines(path.join(root, row.source));
    const parts = row.target.split('/').slice(0, -1);
    const keys = parts.length ? parts.map((_, i) => parts.slice(0, i + 1).join('/')) : ['(仓库根)'];
    for (const k of keys) { const d = dirs.get(k) || { files: 0, lines: 0, code: 0 }; d.files++; d.lines += lines; if (CODE_RE.test(row.source)) d.code++; dirs.set(k, d); }
  }
  const L = ['== 目标目录树（文件数 / 其中代码文件 / 总行数）=='];
  for (const [k, d] of [...dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const depth = k === '(仓库根)' ? 0 : k.split('/').length - 1;
    L.push(`${'  '.repeat(depth)}${k.split('/').pop()}/\t${d.files}\t${d.code}\t${d.lines}`);
  }
  return L.join('\n');
}

function parseArgs(argv) {
  const a = { root: path.resolve(__dirname, '..', '..', '..'), map: null, json: null, check: false, baseline: null, writeBaseline: null, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--root') a.root = path.resolve(argv[++i]);
    else if (k === '--map') a.map = path.resolve(argv[++i]);
    else if (k === '--json') a.json = path.resolve(argv[++i]);
    else if (k === '--check') a.check = true;
    else if (k === '--baseline') a.baseline = path.resolve(argv[++i]);
    else if (k === '--write-baseline') a.writeBaseline = path.resolve(argv[++i]);
    else if (k === '--quiet') a.quiet = true;
    else if (k === '--tree') a.tree = true;
    else throw new Error(`不认识的参数：${k}`);
  }
  return a;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const mapText = args.map ? fs.readFileSync(args.map, 'utf8') : treeMapText(args.root);
  const result = analyze({ root: args.root, mapText });
  if (args.json) fs.writeFileSync(args.json, `${JSON.stringify(result, null, 2)}\n`);
  if (args.writeBaseline) fs.writeFileSync(args.writeBaseline, `${JSON.stringify(baselineOf(result), null, 2)}\n`);
  if (!args.quiet) console.log(renderSummary(result));
  if (args.tree) console.log(renderTree(args.root, mapText));
  if (!args.check) return;
  let failed = result.problems.length > 0;
  if (args.baseline) {
    const diff = compareBaseline(result, JSON.parse(fs.readFileSync(args.baseline, 'utf8')));
    console.log(`-- 对基线：新增循环 ${diff.newCycles.length}，新增违规 ${diff.newViolations.length}；已消除循环 ${diff.fixedCycles.length}，已消除违规 ${diff.fixedViolations.length}`);
    diff.newCycles.forEach((c) => console.log(`  新循环：${c}`));
    diff.newViolations.forEach((v) => console.log(`  新违规：${v}`));
    failed = failed || diff.newCycles.length > 0 || diff.newViolations.length > 0;
  } else {
    failed = failed || result.fileCycles.length > 0 || result.violations.length > 0;
  }
  if (failed) process.exitCode = 1;
}

module.exports = { treeMapText, parseMap, stripComments, stringRanges, extract, analyze, baselineOf, compareBaseline, directionViolation, renderSummary, renderTree };
if (require.main === module) main();
