// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 另存每拍的九维派生值，心跳曲线无需逐拍还原全量状态。
// 心跳页画九维曲线只要这几个数，不用再把整份脑子一拍拍还原出来（一整天原来要让引擎分几段各卡几秒）。
// 每行绑着账本原件那一拍的 seq、hash、at，带一个校验和防意外损坏；对不上的当没有，那一拍退回去还原，顺手补一行。
// 只写跟记录对得上的那份：控制器写一拍时用 matchRecordedMind 核过哈希才追加；还原出来的本来就每拍核过 afterHash。
// 整个目录删掉也只是退回还原读法，不丢任何东西；账本原件一个字不动。存档脚本只认 events.*.jsonl，不会收进这里。
// 派生文件按东八区周一的日期分片，每行一拍。
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { readMindStates, matchRecordedMind } = require('./heartbeat-mind-delta');

const DRIVERS_DIR = 'mind-drivers';
const MIND_TYPES = new Set(['heartbeat_init', 'heartbeat_mind', 'heartbeat_clock_recovered']);
const KEEP_WEEKS = 6; // 内存里最多留几周的行（一周几千行、每行不到 1KB），用到哪周读哪周
const seriesStates = new WeakMap(); // store -> { directory, writable, weeks: Map(week -> Map(seq -> line)) }

// 东八区那一周周一的日期；跟账本换段、周存档是同一个周
function weekOf(at) {
  const day = new Date(at + 8 * 3600 * 1000), back = (day.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() - back)).toISOString().slice(0, 10);
}
// FNV-1a 32 位，只防意外损坏（截断、错位、坏字节），不是防篡改
function fnv(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 0x01000193) >>> 0; }
  return hash.toString(16).padStart(8, '0');
}
function lineOf(record, value) {
  const body = JSON.stringify({ seq: record.seq, hash: record.hash, at: record.at, updatedAt: value.updatedAt, drivers: value.drivers });
  return `${body.slice(0, -1)},"sum":"${fnv(body)}"}`;
}
// 只有真账本（有目录、原件数组、seq 就是位置加一）才用这份序列；测试替身照旧去还原
function seriesOf(store) {
  if (typeof store?.directory !== 'string' || !store.directory || !Array.isArray(store.records)) return null;
  let series = seriesStates.get(store);
  if (!series) {
    series = { directory: path.join(store.directory, DRIVERS_DIR), writable: store.readOnly !== true, weeks: new Map() };
    seriesStates.set(store, series);
  }
  return series;
}
function recordAt(store, seq) {
  const record = Number.isSafeInteger(seq) && seq > 0 ? store.records[seq - 1] : null;
  return record && record.seq === seq && MIND_TYPES.has(record.type) ? record : null;
}
function loadWeek(series, week) {
  let lines = series.weeks.get(week);
  if (lines) { series.weeks.delete(week); series.weeks.set(week, lines); return lines; }
  lines = new Map();
  let text = '';
  try { text = fs.readFileSync(path.join(series.directory, `${week}.jsonl`), 'utf8'); } catch (_) { /* 还没有这一周 */ }
  for (const line of text.split('\n')) {
    const match = /^\{"seq":(\d+),/.exec(line);
    if (match) lines.set(Number(match[1]), line); // 同一拍后写的盖掉先写的；整行等用到时再解析、再核
  }
  series.weeks.set(week, lines);
  while (series.weeks.size > KEEP_WEEKS) series.weeks.delete(series.weeks.keys().next().value);
  return lines;
}
function seriesGet(series, store, seq) {
  const record = recordAt(store, seq);
  if (!record) return null;
  const line = loadWeek(series, weekOf(record.at)).get(seq);
  if (!line) return null;
  let entry;
  try { entry = JSON.parse(line); } catch (_) { return null; }
  if (!entry || typeof entry !== 'object' || typeof entry.sum !== 'string') return null;
  const { sum, ...body } = entry;
  if (fnv(JSON.stringify(body)) !== sum || body.seq !== seq || body.hash !== record.hash || body.at !== record.at) return null;
  return { updatedAt: body.updatedAt, drivers: body.drivers };
}
function append(series, record, value) {
  if (!series.writable) return false;
  const week = weekOf(record.at), file = path.join(series.directory, `${week}.jsonl`), line = lineOf(record, value);
  fs.mkdirSync(series.directory, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(file, 'a+', 0o600);
  try {
    // 上一行要是没写完（崩溃留下的半截），先补一个换行，别让这一行跟它粘在一起
    const size = fs.fstatSync(fd).size, last = Buffer.alloc(1);
    const lead = size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10 ? '\n' : '';
    const bytes = Buffer.from(`${lead}${line}\n`);
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (n <= 0) throw new Error('drivers short write');
      offset += n;
    }
  } finally { fs.closeSync(fd); }
  series.weeks.get(week)?.set(record.seq, line);
  return true;
}
// 控制器每写一拍调一次：手上那份跟这一拍记录的 afterHash 对得上才追加。不读账本、不抛错。
function appendMindDrivers(store, seq, mind) {
  try {
    const series = seriesOf(store), record = series && recordAt(store, seq);
    if (!record || !series.writable) return false;
    const found = matchRecordedMind(record.payload, mind);
    return !!found && append(series, record, { updatedAt: found.mind.updatedAt, drivers: found.mind.drivers });
  } catch (_) { return false; }
}
// 这几拍的九维：先查序列，查不到、对不上的才还原整份脑子（还原是每拍核过 afterHash 的），并顺手补一行。
function readMindDrivers(store, sequences) {
  const out = new Map(), misses = [], series = seriesOf(store);
  for (const seq of sequences) {
    const hit = series ? seriesGet(series, store, seq) : null;
    if (hit) out.set(seq, hit); else misses.push(seq);
  }
  for (let start = 0; start < misses.length; start += 64) {
    const batch = misses.slice(start, start + 64);
    const states = readMindStates(store, batch);
    for (const seq of batch) {
      const mind = states.get(seq), value = { updatedAt: mind?.updatedAt, drivers: mind?.drivers };
      out.set(seq, value);
      const record = series && recordAt(store, seq);
      if (record) { try { append(series, record, value); } catch (_) { /* 只是没缓存上 */ } }
    }
  }
  return new Map(sequences.map(seq => [seq, out.get(seq)]));
}
// 一次性补建：账本只读打开，从旧往新一小段一小段还原（接着上一段的位置往下套，整本只套一遍），每周写一个文件。
// 已有的行按 seq 合进来，这次还原的盖掉旧的；临时文件写满、fsync、改名。上线前在旧引擎还在跑的时候做（旧引擎不认这个目录）。
function backfillMindDrivers(store, { chunk = 25 } = {}) {
  const series = seriesOf(store);
  if (!series) throw new Error('heartbeat_mind_drivers_unavailable');
  series.writable = true; // 只写派生序列；账本原件仍是只读打开
  const seqs = store.records.filter(record => MIND_TYPES.has(record.type)).map(record => record.seq);
  const byWeek = new Map();
  for (let i = 0; i < seqs.length; i += chunk) {
    const part = seqs.slice(i, i + chunk), states = readMindStates(store, part);
    for (const seq of part) {
      const record = store.records[seq - 1], mind = states.get(seq), week = weekOf(record.at);
      if (!byWeek.has(week)) byWeek.set(week, new Map());
      byWeek.get(week).set(seq, lineOf(record, { updatedAt: mind?.updatedAt, drivers: mind?.drivers }));
    }
  }
  fs.mkdirSync(series.directory, { recursive: true, mode: 0o700 });
  series.weeks.clear();
  let lines = 0;
  for (const [week, fresh] of byWeek) {
    const merged = new Map(loadWeek(series, week));
    for (const [seq, line] of fresh) merged.set(seq, line);
    const text = [...merged.entries()].sort((a, b) => a[0] - b[0]).map(([, line]) => line).join('\n') + '\n';
    const temporary = path.join(series.directory, `.drivers-${crypto.randomUUID()}.tmp`);
    let fd;
    try {
      fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      fs.writeFileSync(fd, text); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      fs.renameSync(temporary, path.join(series.directory, `${week}.jsonl`));
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
      try { fs.unlinkSync(temporary); } catch (_) { /* 已改名 */ }
    }
    lines += merged.size;
  }
  const dirFd = fs.openSync(series.directory, 'r'); fs.fsyncSync(dirFd); fs.closeSync(dirFd);
  series.weeks.clear();
  return { beats: seqs.length, weeks: byWeek.size, lines };
}

module.exports = { DRIVERS_DIR, weekOf, readMindDrivers, appendMindDrivers, backfillMindDrivers };

// 一次性补建由服务账号在完整暂存树运行，只读打开账本，因此不用停引擎：
//   node heartbeat-mind-drivers.js --backfill <账本目录>
if (require.main === module) {
  const [flag, directory] = process.argv.slice(2);
  if (flag !== '--backfill' || !directory) { console.error('用法：node heartbeat-mind-drivers.js --backfill <账本目录>'); process.exit(2); }
  const { HeartbeatStore } = require('../core/heartbeat-store');
  let store;
  for (let attempt = 0; attempt < 5 && !store; attempt++) {
    try { store = new HeartbeatStore({ directory, readOnly: true }); }
    catch (error) { if (!/readonly_incomplete/.test(error.message) || attempt === 4) throw error; } // 引擎正好写到一半，再读一次
  }
  const started = Date.now();
  console.log(JSON.stringify({ ...backfillMindDrivers(store), elapsedMs: Date.now() - started }));
}
