// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const crypto = require('node:crypto');
const path = require('node:path');
const { CHECKPOINT_DIR, CHECKPOINT_EVERY, TAIL_NAME, sparseName, listCheckpoints, readCheckpoint, writeCheckpoint } = require('./heartbeat-mind-checkpoint');
const json = value => JSON.parse(JSON.stringify(value));
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const fail = () => { throw new Error('heartbeat_mind_delta_invalid'); };
// 差量第 2 版由按路径定位的小操作组成，
// 只记真正变了的那个字段。实测第 1 版 99.8% 的改动只是某个念头的强度，却把整条念头连全文重存。
//   ['set', path, value]   路径上的对象键或数组下标设成新值（下标等于长度时是追加）
//   ['del', path]          删掉对象的一个键
//   ['len', path, n]       数组截到 n 条（只截短；变长靠 set 追加）
//   ['roll', path, k, vs]  滚动列表：丢掉前 k 条，末尾接上 vs
// 写之前必须能一字不差还原（afterHash 对上），否则退回第 1 版或整份。
const V2_OPS = new Set(['set', 'del', 'len', 'roll']);
const pathKey = key => typeof key === 'string' || (Number.isSafeInteger(key) && key >= 0);
function v2Step(container, key) {
  if (Array.isArray(container)) {
    if (!Number.isSafeInteger(key) || key < 0 || key >= container.length) fail();
  } else if (!object(container) || typeof key !== 'string' || !Object.hasOwn(container, key)) fail();
  const next = container[key];
  if (!object(next) && !Array.isArray(next)) fail();
  return next;
}
// owned / knownHash 只给回放内部用（见下面 readMindStates）：owned 时直接改 before，不先复制；
// knownHash 是上一拍刚核过的 afterHash，等于 before 的哈希，就不再把整份脑子重算一遍。afterHash 照样每拍核。
function applyMindDeltaV2(before, patch, owned = false, knownHash = null) {
  if (!object(before) || !object(patch) || patch.beforeHash !== (knownHash ?? digest(before))
      || typeof patch.afterHash !== 'string' || !/^[a-f0-9]{64}$/.test(patch.afterHash) || !Array.isArray(patch.ops)) fail();
  const root = owned ? before : json(before);
  for (const op of patch.ops) {
    if (!Array.isArray(op) || !V2_OPS.has(op[0]) || !Array.isArray(op[1]) || !op[1].length || !op[1].every(pathKey)) fail();
    const [kind, path] = op;
    let parent = root;
    for (const key of path.slice(0, -1)) parent = v2Step(parent, key);
    const key = path.at(-1);
    if (kind === 'set') {
      if (op.length !== 3) fail();
      if (Array.isArray(parent)) {
        if (!Number.isSafeInteger(key) || key > parent.length) fail();
      } else if (!object(parent) || typeof key !== 'string') fail();
      Object.defineProperty(parent, key, { value: json(op[2]), enumerable: true, configurable: true, writable: true });
    } else if (kind === 'del') {
      if (op.length !== 2 || !object(parent) || typeof key !== 'string' || !Object.hasOwn(parent, key)) fail();
      delete parent[key];
    } else {
      const array = v2Step(parent, key);
      if (!Array.isArray(array)) fail();
      if (kind === 'len') {
        if (op.length !== 3 || !Number.isSafeInteger(op[2]) || op[2] < 0 || op[2] > array.length) fail();
        array.length = op[2];
      } else {
        if (op.length !== 4 || !Number.isSafeInteger(op[2]) || op[2] < 0 || op[2] > array.length || !Array.isArray(op[3])) fail();
        array.splice(0, op[2]);
        for (const value of op[3]) array.push(json(value));
      }
    }
  }
  if (digest(root) !== patch.afterHash) fail();
  return root;
}
const V2_MAX_DEPTH = 12;
const size = value => JSON.stringify(value).length;
// 滚动列表：旧列表丢掉前 k 条以后，正好是新列表的开头，剩下的是新接上的。
// 代价：每个跟新列表第一项相同的 k 都要往后逐项比；旧列表里有很多重复项、跟新列表有长公共前缀时，
// 最坏需要做平方级比较。全账本重编码的平均耗时包含核对，不能用它推断单拍最坏耗时。
function rollOf(path, a, b) {
  if (!a.length || !b.length || equal(a[0], b[0])) return null;
  const first = JSON.stringify(b[0]);
  for (let k = 1; k <= a.length; k++) {
    if (JSON.stringify(a[k]) !== first && k < a.length) continue;
    const kept = a.length - k;
    if (kept > b.length) continue;
    let same = true;
    for (let i = 0; i < kept && same; i++) same = equal(a[k + i], b[i]);
    if (same) return [['roll', path, k, b.slice(kept)]];
  }
  return null;
}
function diffInto(ops, path, a, b) {
  if (equal(a, b)) return true;
  if (path.length > V2_MAX_DEPTH) { ops.push(['set', path, b]); return true; }
  if (object(a) && object(b)) {
    const aKeys = Object.keys(a), bKeys = Object.keys(b);
    const kept = aKeys.filter(key => Object.hasOwn(b, key)), added = bKeys.filter(key => !Object.hasOwn(a, key));
    // 删改加以后键的先后要跟新值一样，不一样就整个换（套回去的字节必须一字不差）
    if (!equal(bKeys, [...kept, ...added])) { ops.push(['set', path, b]); return true; }
    for (const key of aKeys) if (!Object.hasOwn(b, key)) ops.push(['del', [...path, key]]);
    for (const key of kept) diffInto(ops, [...path, key], a[key], b[key]);
    for (const key of added) ops.push(['set', [...path, key], b[key]]);
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const each = b.length < a.length ? [['len', path, b.length]] : [];
    for (let i = 0; i < b.length; i++) {
      if (i >= a.length) each.push(['set', [...path, i], b[i]]);
      else diffInto(each, [...path, i], a[i], b[i]);
    }
    const roll = rollOf(path, a, b);
    ops.push(...(roll && size(roll) < size(each) ? roll : each));
    return true;
  }
  ops.push(['set', path, b]);
  return true;
}
function makeMindDeltaV2(before, after) {
  const ops = [];
  const aKeys = Object.keys(before), bKeys = Object.keys(after);
  const kept = aKeys.filter(key => Object.hasOwn(after, key)), added = bKeys.filter(key => !Object.hasOwn(before, key));
  if (!equal(bKeys, [...kept, ...added])) return null; // 最外层键顺序变了：交给第 1 版或整份
  for (const key of aKeys) if (!Object.hasOwn(after, key)) ops.push(['del', [key]]);
  for (const key of kept) diffInto(ops, [key], before[key], after[key]);
  for (const key of added) ops.push(['set', [key], after[key]]);
  const patch = { version: 2, beforeHash: digest(before), afterHash: digest(after), ops };
  try { return equal(applyMindDeltaV2(before, patch), after) ? patch : null; }
  catch (_) { return null; }
}
function applyMindDelta(before, patch) { return applyMindDeltaWith(before, patch, false, null); }
function applyMindDeltaWith(before, patch, owned, knownHash) {
  if (object(patch) && patch.version === 2) return applyMindDeltaV2(before, patch, owned, knownHash);
  if (!object(before) || !object(patch) || patch.version !== 1 || patch.beforeHash !== (knownHash ?? digest(before))
      || typeof patch.afterHash !== 'string' || !/^[a-f0-9]{64}$/.test(patch.afterHash)
      || !Array.isArray(patch.set) || !Array.isArray(patch.remove) || !Array.isArray(patch.arrays)) fail();
  const next = owned ? before : json(before), keys = new Set();
  const take = key => { if (typeof key !== 'string' || keys.has(key)) fail(); keys.add(key); };
  const set = (target, key, value) => Object.defineProperty(target, key,
    { value: json(value), enumerable: true, configurable: true, writable: true });
  for (const entry of patch.set) {
    if (!Array.isArray(entry) || entry.length !== 2) fail(); take(entry[0]); set(next, entry[0], entry[1]);
  }
  for (const key of patch.remove) { take(key); if (!Object.hasOwn(next, key)) fail(); delete next[key]; }
  for (const change of patch.arrays) {
    if (!object(change)) fail(); take(change.key);
    if (!Object.hasOwn(next, change.key) || !Array.isArray(next[change.key])
        || !Number.isSafeInteger(change.length) || change.length < 0 || change.length > 0xffffffff
        || !Array.isArray(change.changes)) fail();
    const array = next[change.key], indexes = new Set(), previousLength = array.length;
    let appended = 0;
    for (const entry of change.changes) {
      if (!Array.isArray(entry) || entry.length !== 2 || !Number.isSafeInteger(entry[0])
          || entry[0] < 0 || entry[0] >= change.length || indexes.has(entry[0])) fail();
      indexes.add(entry[0]); if (entry[0] >= previousLength) appended++;
    }
    // JSON base arrays are dense; each new index must have a real value.
    // Validate coverage before changing length, without scanning a forged huge gap.
    if (appended !== Math.max(0, change.length - previousLength)) fail();
    array.length = change.length;
    for (const [index, value] of change.changes) set(array, index, value);
  }
  if (digest(next) !== patch.afterHash) fail();
  return next;
}
function makeMindDelta(before, after, { version = 1 } = {}) {
  if (!object(before) || !object(after)) fail();
  // Match the existing journal's JSON transport; this is not a model/history filter.
  before = json(before); after = json(after);
  if (version === 2) {
    const v2 = makeMindDeltaV2(before, after);
    if (v2) return v2;
  }
  const patch = { version: 1, beforeHash: digest(before), afterHash: digest(after), set: [], remove: [], arrays: [] };
  for (const key of Object.keys(before)) if (!Object.hasOwn(after, key)) patch.remove.push(key);
  for (const key of Object.keys(after)) {
    if (Object.hasOwn(before, key) && equal(before[key], after[key])) continue;
    if (Object.hasOwn(before, key) && Array.isArray(before[key]) && Array.isArray(after[key])) {
      const changes = [];
      for (let index = 0; index < after[key].length; index++) {
        if (index >= before[key].length || !equal(before[key][index], after[key][index])) changes.push([index, after[key][index]]);
      }
      patch.arrays.push({ key, length: after[key].length, changes });
    } else patch.set.push([key, after[key]]);
  }
  // Unusual object-key reordering can use the existing complete checkpoint.
  // Never emit an encoding that cannot reproduce the exact committed JSON state.
  try { return equal(applyMindDelta(before, patch), after) ? patch : null; }
  catch (_) { return null; }
}
function applyMindRecord(previous, payload) {
  if (!Object.hasOwn(payload, 'mindDelta')) return payload.mind;
  if (Object.hasOwn(payload, 'mind') || !object(payload.operation)) fail();
  return applyMindDelta(previous, payload.mindDelta);
}
// ---- 还原「某一拍当时的脑子」----
// 账本通常只存差量。还原目标拍时，从目标之前最近的已知状态开始，按顺序套用差量。
//   内存里的两个游标：tail 是读到最新那拍的，page 是正在翻的旧页，分开记，翻旧页不再挪动最新那个；
//   盘上的检查点（heartbeat-mind-checkpoint.js），用之前拿原件核；都没有才从头套。
// 套的时候自己持有那份脑子、不再每拍复制，上一拍刚核过的 afterHash 就当这一拍的 beforeHash；每拍照样核 afterHash。
// The store owns immutable, hash-verified originals; no source records expire.
const MIND_TYPES = new Set(['heartbeat_init', 'heartbeat_mind', 'heartbeat_clock_recovered']);
const historyCursors = new WeakMap(); // store -> { tail, page }
const checkpointDisks = new WeakMap(); // store -> { directory, seqs, known, tail, writable }
const lastWritten = new WeakMap(); // store -> { record, mind }：控制器刚写进去的那拍，停机存 tail 用

function recordedHash(payload) {
  if (!object(payload)) return null;
  if (Object.hasOwn(payload, 'mindDelta')) {
    const hash = payload.mindDelta?.afterHash;
    return typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash) ? hash : null;
  }
  return object(payload.mind) ? digest(payload.mind) : null;
}
// 手上这份脑子是不是正好就是这一拍记录里的那份：哈希对上记录自己的 afterHash（整份存的就对整份）。对上才返回 JSON 副本。
function matchRecordedMind(payload, candidate) {
  if (!object(candidate)) return null;
  const want = recordedHash(payload);
  if (!want) return null;
  const mind = json(candidate);
  return digest(mind) === want ? { mind, hash: want } : null;
}
function cursorValid(cursor, records) {
  return !!cursor && cursor.records === records && cursor.index >= 1 && cursor.index <= records.length
    && cursor.first === records[0] && cursor.boundary === records[cursor.index - 1]
    && cursor.boundaryHash === cursor.boundary?.hash;
}
// 只有真账本（有目录、有按类型的索引、seq 就是位置加一）才用盘上的检查点；测试替身照旧只在内存里套。
function checkpointDisk(store) {
  if (typeof store?.directory !== 'string' || !store.directory || !(store.recordsByType instanceof Map) || !Array.isArray(store.records)) return null;
  let disk = checkpointDisks.get(store);
  if (!disk) {
    const directory = path.join(store.directory, CHECKPOINT_DIR), seqs = listCheckpoints(directory);
    disk = { directory, seqs, known: new Set(seqs), tail: undefined, writable: store.readOnly !== true };
    checkpointDisks.set(store, disk);
  }
  return disk;
}
// 到 seq 为止（含）一共有多少条脑子类记录。记录只往后追加，所以序号固定，检查点就按它每 200 条放一份。
function mindOrdinal(store, seq) {
  let count = 0;
  for (const type of MIND_TYPES) {
    const list = store.recordsByType.get(type) || [];
    let lo = 0, hi = list.length;
    while (lo < hi) { const middle = (lo + hi) >> 1; if (list[middle].seq <= seq) lo = middle + 1; else hi = middle; }
    count += lo;
  }
  return count;
}
function latestMindRecord(store) {
  let latest = null;
  for (const type of MIND_TYPES) {
    const record = store.recordsByType.get(type)?.at(-1);
    if (record && (!latest || record.seq > latest.seq)) latest = record;
  }
  return latest;
}
function writeSparse(disk, record, mind, hash) {
  if (!disk.writable || disk.known.has(record.seq)) return false;
  if (!writeCheckpoint(disk.directory, sparseName(record.seq), { seq: record.seq, hash: record.hash, mindHash: hash ?? digest(mind), mind })) return false;
  disk.known.add(record.seq); disk.seqs.push(record.seq); disk.seqs.sort((a, b) => a - b);
  return true;
}
// 盘上那份能不能用：原件那一拍还在、hash 对得上、是脑子类记录，整份脑子的哈希还要等于那一拍记录的 afterHash。
// 它证明的只是「这一拍的脑子就是这一拍记录自己写的那份」，不证明之前的差量链都套得通：之前要是有一拍坏了，
// 从已核验的检查点重新起步，可读取坏链之后的记录。需要验证更早的整条链时，应从更早的已知点开始。
function verifiedCheckpoint(records, body) {
  if (!body) return null;
  const seq = body.boundary.seq, record = records[seq - 1];
  if (!record || record.seq !== seq || record.hash !== body.boundary.hash || !MIND_TYPES.has(record.type)) return null;
  const want = recordedHash(record.payload);
  if (!want || body.mindHash !== want || digest(body.mind) !== want) return null;
  return { index: seq, mind: body.mind, hash: want, from: 'disk' };
}
// 离 lo 最近、又比 floor（内存游标已经能给的位置）更近的盘上检查点；核不过的记下来，这个进程里不再试。
function diskStart(disk, records, lo, floor) {
  if (disk.tail === undefined) disk.tail = readCheckpoint(disk.directory, TAIL_NAME)?.boundary.seq ?? null;
  const candidates = [];
  if (disk.tail !== null && disk.tail <= lo && disk.tail > floor) candidates.push({ seq: disk.tail, name: TAIL_NAME });
  for (let i = disk.seqs.length - 1, tried = 0; i >= 0 && tried < 3; i--) {
    const seq = disk.seqs[i];
    if (seq > lo) continue;
    if (seq <= floor) break;
    candidates.push({ seq, name: sparseName(seq) }); tried++;
  }
  candidates.sort((a, b) => b.seq - a.seq);
  // 单独通过哈希核验仍不够，还要按检查点实际绑定的拍号判定。文件名可能把一份核得过的
  // 第 400 拍，或者 tail 在记下拍号和读正文之间被换成了新的一份，都会从过了头的地方起步，lo 那拍就一直读不出来。
  for (const candidate of candidates) {
    const start = verifiedCheckpoint(records, readCheckpoint(disk.directory, candidate.name));
    if (candidate.name === TAIL_NAME) {
      disk.tail = start ? start.index : null; // 换成新的了就记新拍号；这次用不上只是跳过，不算坏
      if (start && start.index <= lo && start.index > floor) return start;
      continue;
    }
    if (start && start.index === candidate.seq) return start;
    // 核不过、或者名不副实：这个进程里不再拿它当起点；之后走过那个位置会重写一份对的
    disk.known.delete(candidate.seq); disk.seqs = disk.seqs.filter(seq => seq !== candidate.seq);
  }
  return null;
}
function decode(store, targets, last, { fromScratch = false } = {}) {
  const states = new Map();
  const originals = Array.isArray(store.records);
  const records = originals ? store.records : store.entries({ types: [...MIND_TYPES] });
  const lo = [...targets].reduce((min, seq) => Math.min(min, seq), last);
  const cursors = (originals && historyCursors.get(store)) || {};
  const disk = originals ? checkpointDisk(store) : null;
  // 读到最新那拍（或更往后）的记进 tail；只是在翻旧页的记进 page，不挪 tail
  const slot = !cursorValid(cursors.tail, records) || last >= cursors.tail.boundary.seq ? 'tail' : 'page';
  let start = { index: 0, mind: null, hash: null, from: null };
  if (!fromScratch) {
    for (const name of ['tail', 'page']) {
      const cursor = cursors[name];
      if (!cursorValid(cursor, records) || cursor.index <= start.index) continue;
      if (![...targets].every(seq => seq > cursor.boundary.seq || cursor.states.has(seq))) continue;
      start = { index: cursor.index, mind: cursor.mind, hash: cursor.hash, from: name, cursor };
    }
    const fromDisk = disk ? diskStart(disk, records, lo, start.index) : null;
    if (fromDisk && fromDisk.index <= lo && fromDisk.index > start.index) start = fromDisk; // 再兜一道：起点绝不越过最早要的那拍
  }
  let { index, mind, hash } = start;
  if (start.cursor) {
    for (const seq of targets) if (start.cursor.states.has(seq)) states.set(seq, start.cursor.states.get(seq));
    // 借另一个游标起步时先复制一份，那个游标照旧能用；接着走自己这个就直接往下改
    if (start.from !== slot) mind = json(mind);
  }
  if (start.from === 'disk' && targets.has(index)) states.set(index, structuredClone(mind));
  try {
    const writing = !!disk?.writable;
    let ordinal = writing ? mindOrdinal(store, records[index - 1]?.seq ?? 0) : 0;
    // Read verified originals without manufacturing expanded raw envelopes.
    for (; index < records.length && records[index].seq <= last; index++) {
      const record = records[index];
      if (!MIND_TYPES.has(record.type)) continue;
      const payload = record.payload;
      if (!Object.hasOwn(payload, 'mindDelta')) { mind = payload.mind === undefined ? undefined : json(payload.mind); hash = null; }
      else {
        if (Object.hasOwn(payload, 'mind') || !object(payload.operation)) fail();
        mind = applyMindDeltaWith(mind, payload.mindDelta, true, hash);
        hash = payload.mindDelta.afterHash;
      }
      if (targets.has(record.seq)) states.set(record.seq, structuredClone(mind));
      // 顺路补检查点：走过第 200、400……条脑子类记录、盘上又还没有的，就存一份
      if (writing && ++ordinal % CHECKPOINT_EVERY === 0 && object(mind) && !disk.known.has(record.seq)) {
        if (hash === null) hash = digest(mind);
        writeSparse(disk, record, mind, hash);
      }
    }
    if (states.size !== targets.size) throw new Error('heartbeat_mind_source_unavailable');
    if (originals) historyCursors.set(store, { ...cursors, [slot]: { records, first: records[0], index,
      boundary: records[index - 1], boundaryHash: records[index - 1]?.hash, mind, hash,
      // 普通翻页保留复用；大范围查询的全部状态只交给本次调用方。
      states: states.size <= 64 ? states : new Map() } });
    return states;
  } catch (error) {
    // 套到一半失败的那份已经被改过：两个游标都不再拿来当起点。Failed tail decoding must never become the next successful read's base.
    historyCursors.delete(store);
    throw error;
  }
}
function readMindStates(store, sequences) {
  const targets = new Set(sequences);
  if (!targets.size) return new Map();
  if ([...targets].some(seq => !Number.isSafeInteger(seq) || seq < 1)) fail();
  const last = [...targets].reduce((latest, seq) => Math.max(latest, seq), 0);
  if (Array.isArray(store.records)) {
    const cursors = historyCursors.get(store);
    for (const cursor of [cursors?.tail, cursors?.page]) {
      if (cursorValid(cursor, store.records) && [...targets].every(seq => cursor.states.has(seq)))
        return new Map([...targets].map(seq => [seq, structuredClone(cursor.states.get(seq))]));
    }
  }
  const states = decode(store, targets, last);
  return new Map([...states].map(([seq, state]) => [seq, structuredClone(state)]));
}
function readMindAt(store, seq) { return readMindStates(store, [seq]).get(seq); }
// 控制器每写一拍脑子告诉这里一声（不套、不读账本）：记下它停机时存 tail 用；正好是第 200、400……条就顺手存一份检查点。
function noteMindWritten(store, seq, mind) {
  try {
    if (!Array.isArray(store?.records) || !Number.isSafeInteger(seq)) return false;
    const record = store.records[seq - 1];
    if (!record || record.seq !== seq || !MIND_TYPES.has(record.type)) return false;
    lastWritten.set(store, { record, mind });
    const disk = checkpointDisk(store);
    if (!disk || !disk.writable || disk.known.has(seq) || mindOrdinal(store, seq) % CHECKPOINT_EVERY !== 0) return false;
    const found = matchRecordedMind(record.payload, mind);
    return !!found && writeSparse(disk, record, found.mind, found.hash);
  } catch (_) { return false; }
}
// 引擎正常停的时候存最新一拍。手上没有核得过的那份就不存，绝不为了存它去套账本。
function persistMindTail(store) {
  try {
    const disk = checkpointDisk(store);
    if (!disk || !disk.writable) return false;
    const latest = latestMindRecord(store);
    if (!latest) return false;
    let found = null;
    const written = lastWritten.get(store);
    if (written?.record === latest) found = matchRecordedMind(latest.payload, written.mind);
    const tail = historyCursors.get(store)?.tail;
    if (!found && cursorValid(tail, store.records) && tail.boundary === latest && object(tail.mind)) found = { mind: tail.mind, hash: tail.hash ?? digest(tail.mind) };
    if (!found && !Object.hasOwn(latest.payload, 'mindDelta') && object(latest.payload.mind)) found = { mind: latest.payload.mind, hash: digest(latest.payload.mind) };
    if (!found || !writeCheckpoint(disk.directory, TAIL_NAME, { seq: latest.seq, hash: latest.hash, mindHash: found.hash, mind: found.mind })) return false;
    disk.tail = latest.seq;
    return true;
  } catch (_) { return false; }
}
// 一次性补建（heartbeat-mind-checkpoint.js --backfill 调）：账本只读打开，从头套一遍，把缺的检查点都补上。
function backfillMindCheckpoints(store) {
  const disk = checkpointDisk(store);
  if (!disk) throw new Error('heartbeat_mind_checkpoint_unavailable');
  disk.writable = true; // 只写派生检查点；账本原件仍是只读打开
  const latest = latestMindRecord(store);
  if (!latest) return { latestSeq: 0, sparse: disk.seqs.length, written: 0, tail: false };
  const before = disk.seqs.length;
  decode(store, new Set([latest.seq]), latest.seq, { fromScratch: true });
  const tail = persistMindTail(store);
  return { latestSeq: latest.seq, sparse: disk.seqs.length, written: disk.seqs.length - before, tail };
}
module.exports = { makeMindDelta, makeMindDeltaV2, applyMindDelta, applyMindRecord, readMindStates, readMindAt,
  matchRecordedMind, noteMindWritten, persistMindTail, backfillMindCheckpoints };
