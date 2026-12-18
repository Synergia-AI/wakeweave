// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createFlowStore } = require('./group-flow.cjs');
const { createFlowAcknowledgements, acknowledgementKey } = require('./group-flow-ack.cjs');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-ack-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const flowFile = path.join(dir, 'flow.json'); const clock = { value: 100000 };
  const ack = createFlowAcknowledgements({ flowFile, now: () => clock.value, receiptRetryMs: 5 });
  const flow = createFlowStore({ flowFile });
  const prepare = (id = 1, command = '/flow 20', extras = {}) => ack.prepareFlowAcknowledgement({
    sourceChatId: '-1001', sourceMessageId: id, sourceDate: 100, destinationChatId: '-1001',
    command: flow.parseFlowCommand(command), renderResult: (r) => JSON.stringify(r), ...extras,
  });
  return { dir, flowFile, clock, ack, flow, prepare };
}
const message = (job, actor = '9', id = 123) => ({ message_id: id, chat: { id: Number(job.destinationChatId) }, from: { id: Number(actor) } });
const fail = (code) => Object.assign(new Error('synthetic fault'), { code });
const turn = () => new Promise((resolve) => setImmediate(resolve));

test('source user is frozen normalized provenance, never a new key or upgraded legacy authorization', (t) => {
  const f = fixture(t);
  const plan = f.prepare(1, '/flow 8', { sourceUserId: 42 });
  assert.equal(f.ack.readAcknowledgement(plan.key).sourceUserId, '42');
  assert.equal(f.prepare(1, '/flow 8', { sourceUserId: '42' }).key, plan.key);
  assert.throws(() => f.prepare(1, '/flow 8', { sourceUserId: '43' }), { code: 'FLOW_ACK_SOURCE_USER_CONFLICT' });
  assert.equal(f.ack.readAcknowledgement(plan.key).sourceUserId, '42');
  const legacy = f.prepare(2, '/flow 8');
  f.prepare(2, '/flow 8', { sourceUserId: '42' });
  assert.equal(f.ack.readAcknowledgement(legacy.key).sourceUserId, null, 'do not elevate old accepted plan authority');
  for (const invalid of ['-42', '0', ' 42', '4.2', '']) {
    assert.throws(() => f.prepare(3, '/flow 8', { sourceUserId: invalid }), { code: 'FLOW_ACK_INVALID_SOURCE_USER' });
  }
});

test('source/destination key and atomic flow + frozen ACK preserve independent identities', (t) => {
  const f = fixture(t); const first = f.prepare();
  assert.equal(f.flow.flowLimitFor('-1001', 101000), 20);
  const state = f.flow.readFlow(); assert.equal(state.acknowledgements[first.key].status, 'pending');
  assert.equal(state.groups['-1001'].sourceMessageId, 1);
  assert.equal(fs.statSync(f.flowFile).mode & 0o777, 0o600);
  assert.notEqual(first.key, f.prepare(1, '/flow 20', { sourceChatId: '-1002' }).key);
  assert.notEqual(first.key, f.prepare(1, '/flow 20', { destinationChatId: '-1002' }).key);
  assert.notEqual(first.key, acknowledgementKey('-1001', 1, '-1001', 5));
  f.flow.applyFlowCommand('-1003', { action: 'set', limit: 4 });
  assert.equal(Object.keys(f.flow.readFlow().acknowledgements).length, 3);
});
test('duplicate/status/clear freeze original result; newer flow never erases old pending ACK', (t) => {
  const f = fixture(t); const first = f.prepare();
  f.clock.value += 999999;
  const duplicate = f.prepare(1, '/flow 20', { renderResult: () => { throw new Error('must not render twice'); } });
  assert.equal(duplicate.text, first.text); assert.equal(duplicate.result.reason, 'duplicate');
  assert.equal(duplicate.result.expiresAt, first.result.expiresAt);
  const status = f.prepare(2, '/flow'); const cleared = f.prepare(3, '/flow off');
  assert.equal(cleared.result.had, true);
  assert.equal(f.prepare(3, '/flow off').text, cleared.text);
  assert.equal(f.prepare(2, '/flow').text, status.text);
  const old = f.prepare(1); assert.equal(old.result.reason, 'stale');
  assert.equal(f.ack.readAcknowledgement(old.key).status, 'pending');
  assert.equal(f.flow.flowLimitFor('-1001'), null);
});
test('unaccepted stale and conflicting same-key commands do not create/change a plan', (t) => {
  const f = fixture(t); const latest = f.prepare(5);
  assert.equal(f.prepare(4).key, null);
  const before = fs.readFileSync(f.flowFile, 'utf8');
  assert.throws(() => f.prepare(5, '/flow off'), { code: 'FLOW_ACK_COMMAND_CONFLICT' });
  assert.equal(fs.readFileSync(f.flowFile, 'utf8'), before);
  assert.equal(Object.keys(f.flow.readFlow().acknowledgements).length, 1);
  assert.equal(f.ack.readAcknowledgement(latest.key).status, 'pending');
});
for (const point of ['render', 'write', 'fsync-file', 'rename']) test(`prepare failure at ${point} commits neither flow nor ACK`, (t) => {
  const f = fixture(t); const originals = { writeFileSync: fs.writeFileSync, fsyncSync: fs.fsyncSync, renameSync: fs.renameSync };
  try {
    if (point === 'write') fs.writeFileSync = function (fd, ...args) { if (typeof fd === 'number') throw fail('EIO'); return originals.writeFileSync.call(fs, fd, ...args); };
    if (point === 'fsync-file') fs.fsyncSync = function (fd) { if (fs.fstatSync(fd).isFile()) throw fail('EIO'); return originals.fsyncSync.call(fs, fd); };
    if (point === 'rename') fs.renameSync = function (a, b) { if (b === f.flowFile) throw fail('EIO'); return originals.renameSync.call(fs, a, b); };
    assert.throws(() => f.prepare(1, '/flow 20', point === 'render' ? { renderResult() { throw fail('FIXTURE'); } } : {}));
  } finally { Object.assign(fs, originals); }
  assert.equal(fs.existsSync(f.flowFile), false);
  assert.equal(f.prepare().status, 'pending');
});
test('failed directory barrier after rename exposes only the complete pair and re-prepare retries barrier', (t) => {
  const f = fixture(t); const real = fs.fsyncSync;
  try { fs.fsyncSync = function (fd) { if (fs.fstatSync(fd).isDirectory()) throw fail('EIO'); return real.call(fs, fd); };
    assert.throws(() => f.prepare(), { code: 'EIO' });
  } finally { fs.fsyncSync = real; }
  const state = f.flow.readFlow(); assert.equal(state.groups['-1001'].limit, 20);
  assert.equal(Object.values(state.acknowledgements)[0].status, 'pending');
  assert.equal(f.prepare().result.reason, 'duplicate');
});
for (const response of ['false', 'undefined', 'skipped', 'wrong-chat', 'wrong-sender', 'missing-id']) test(`${response} is never a successful Telegram receipt`, async (t) => {
  const f = fixture(t); const p = f.prepare();
  const values = { false: false, undefined, skipped: { skipped: true }, 'wrong-chat': { message_id: 1, chat: { id: -9 } },
    'wrong-sender': { message_id: 1, chat: { id: -1001 }, from: { id: 10 } }, 'missing-id': { chat: { id: -1001 } } };
  const result = await f.ack.deliverFlowAcknowledgement(p.key, { actorId: '9', sendOnce: async () => values[response] });
  assert.equal(result.status, 'pending'); assert.equal(f.ack.readAcknowledgement(p.key).receipt, null);
});
test('failed send survives reloaded consumer; durable success suppresses all replays', async (t) => {
  const f = fixture(t); const p = f.prepare(); let calls = 0;
  await f.ack.deliverFlowAcknowledgement(p.key, { actorId: '9', sendOnce: async () => { calls++; throw fail('ECONNRESET'); } });
  const next = createFlowAcknowledgements({ flowFile: f.flowFile, now: () => f.clock.value });
  const sendOnce = async (job) => { calls++; return message(job, '10'); };
  await next.recoverPendingFlowAcknowledgements({ actorId: '10', mayDeliver: () => true, sendOnce });
  assert.equal(calls, 1);
  f.clock.value += 500;
  await next.recoverPendingFlowAcknowledgements({ actorId: '10', mayDeliver: () => true, sendOnce });
  assert.equal(calls, 2); assert.equal(next.readAcknowledgement(p.key).receipt.actorId, '10');
  await next.deliverFlowAcknowledgement(p.key, { actorId: '9', sendOnce }); assert.equal(calls, 2);
});
test('full retry_after survives store restart without a 30s/60s cap', async (t) => {
  const f = fixture(t); const p = f.prepare(); const until = f.clock.value + 172800000;
  await f.ack.deliverFlowAcknowledgement(p.key, { actorId: '9', sendOnce: async () => { throw Object.assign(fail('RATE_LIMIT'), { status: 429, retryAfter: 172800 }); } });
  assert.equal(f.ack.readAcknowledgement(p.key).nextAttemptAt, until);
  const next = createFlowAcknowledgements({ flowFile: f.flowFile, now: () => until - 1 });
  let calls = 0; await next.recoverPendingFlowAcknowledgements({ actorId: '9', mayDeliver: () => true, sendOnce: async () => { calls++; } });
  assert.equal(calls, 0);
});
for (const point of ['rename', 'directory-fsync']) test(`accepted Message + ${point} errors retries persistence only under the same sender lock`, async (t) => {
  const f = fixture(t); const p = f.prepare(); let calls = 0, faults = 0;
  const realRename = fs.renameSync, realFsync = fs.fsyncSync; let accepted = false;
  try {
    if (point === 'rename') fs.renameSync = function (a, b) {
      if (b === f.flowFile && accepted && faults++ < 2) throw fail('EIO');
      return realRename.call(fs, a, b);
    };
    if (point === 'directory-fsync') fs.fsyncSync = function (fd) {
      if (accepted && fs.fstatSync(fd).isDirectory() && faults++ < 2) throw fail('EIO');
      return realFsync.call(fs, fd);
    };
    const sendOnce = async (job) => { calls++; accepted = true; return message(job); };
    const first = f.ack.deliverFlowAcknowledgement(p.key, { actorId: '9', sendOnce });
    const other = createFlowAcknowledgements({ flowFile: f.flowFile });
    assert.equal(first, other.deliverFlowAcknowledgement(p.key, { actorId: '10', sendOnce }));
    assert.equal((await first).status, 'delivered'); assert.equal(calls, 1); assert(faults >= 3);
  } finally { fs.renameSync = realRename; fs.fsyncSync = realFsync; }
});
test('accepted-but-response-lost follows at-least-once, not a false exactly-once claim', async (t) => {
  const f = fixture(t); const p = f.prepare(); let accepted = 0;
  await f.ack.deliverFlowAcknowledgement(p.key, { actorId: '9', sendOnce: async () => { accepted++; throw fail('ECONNRESET'); } });
  assert.equal(f.ack.readAcknowledgement(p.key).lastOutcome, 'unknown'); f.clock.value += 1000;
  await f.ack.deliverFlowAcknowledgement(p.key, { actorId: '9', sendOnce: async (job) => { accepted++; return message(job); } });
  assert.equal(accepted, 2); assert.equal(f.ack.readAcknowledgement(p.key).status, 'delivered');
});
test('recovery respects caller authorization, preserves pending, and refuses corrupt records', async (t) => {
  const f = fixture(t); const p = f.prepare(); let calls = 0;
  await assert.rejects(f.ack.recoverPendingFlowAcknowledgements({}), { code: 'FLOW_ACK_MISSING_AUTHORIZATION' });
  await f.ack.recoverPendingFlowAcknowledgements({ actorId: '9', mayDeliver: () => false, sendOnce: () => { calls++; } });
  assert.equal(calls, 0); assert.equal(f.ack.readAcknowledgement(p.key).status, 'pending');
  const state = f.flow.readFlow(); state.acknowledgements[p.key].status = 'invented'; fs.writeFileSync(f.flowFile, JSON.stringify(state));
  await assert.rejects(f.ack.recoverPendingFlowAcknowledgements({ actorId: '9', mayDeliver: () => true, sendOnce: () => { calls++; } }), { code: 'FLOW_ACK_LEDGER_CORRUPT' });
  assert.equal(calls, 0);
});

test('transient post-commit owner-unlink error does not strand our live-PID transaction lock', async (t) => {
  const f = fixture(t); const p = f.prepare(); const real = fs.unlinkSync;
  let accepted = false, faults = 0, calls = 0;
  try {
    fs.unlinkSync = function (file) {
      if (accepted && String(file).startsWith(`${f.flowFile}.lock/`) && faults++ === 0) throw fail('EIO');
      return real.call(fs, file);
    };
    const result = await f.ack.deliverFlowAcknowledgement(p.key, { actorId: '9', sendOnce: async (job) => {
      accepted = true; calls++; return message(job);
    } });
    assert.equal(result.status, 'delivered'); assert.equal(calls, 1); assert(faults >= 2);
  } finally { fs.unlinkSync = real; }
});

const WORKER = String.raw`
const fs=require('node:fs');
if(process.env.FORCE_FS==='1')Object.defineProperty(process,'platform',{value:'linux'});
const {createFlowAcknowledgements}=require(process.env.ACK_MODULE);
const ack=createFlowAcknowledgements({flowFile:process.env.FLOW_FILE});
const mode=process.env.MODE, point=process.env.POINT, actor=process.env.ACTOR||'9';
const command={action:'set',limit:20,asked:20,clamped:false};
if(point==='prepare-before-rename'){
 const renameBeforePrepare=fs.renameSync;
 fs.renameSync=function(a,b){if(b===process.env.FLOW_FILE){process.send({type:'checkpoint',stage:point});Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);}return renameBeforePrepare.call(fs,a,b);};
}
const prepared=mode==='recover'||mode==='reclaimer'
 ?{key:ack.acknowledgementKey('-1001',1,'-1001')}
 :ack.prepareFlowAcknowledgement({sourceChatId:'-1001',sourceMessageId:1,sourceDate:100,destinationChatId:'-1001',command,renderResult:()=> 'synthetic frozen acknowledgement'});
function halt(stage){process.send({type:'checkpoint',stage});
 if(mode==='reclaimer'){while(!fs.existsSync(process.env.CONTROL))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);}
 else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);
}
const open=fs.openSync,close=fs.closeSync,rename=fs.renameSync,unlink=fs.unlinkSync;
let kernelFd;
fs.openSync=function(file,...args){const fd=open.call(fs,file,...args);if(String(file).endsWith('.kernel')){kernelFd=fd;if(point==='kernel-open')halt(point);}return fd;};
fs.closeSync=function(fd){if(fd===kernelFd&&point==='kernel-close')halt(point);return close.call(fs,fd);};
fs.renameSync=function(a,b){let status;if(b===process.env.FLOW_FILE)status=Object.values(JSON.parse(fs.readFileSync(a,'utf8')).acknowledgements||{})[0]?.status;
 if(point==='accepted-before-receipt'&&status==='delivered')halt(point);
 const result=rename.call(fs,a,b);
 if((point==='sending-renamed'&&status==='sending')||(point==='receipt-renamed'&&status==='delivered'))halt(point);
 return result;};
fs.unlinkSync=function(file){const result=unlink.call(fs,file);if(point==='reclaim-unlink'&&String(file).includes('.ack-locks/')&&String(file).endsWith('.owner'))halt(point);return result;};
let go,finish;const start=new Promise(r=>{go=r}),held=new Promise(r=>{finish=r});
process.on('message',m=>{if(m==='go')go();if(m==='finish')finish();});
process.send({type:'ready',key:prepared.key});
(async()=>{await start;const options={actorId:actor,mayDeliver:()=>true,sendOnce:async(job)=>{process.send({type:'sending'});if(mode==='hold')await held;process.send({type:'accepted'});return {message_id:123,chat:{id:Number(job.destinationChatId)},from:{id:Number(actor)}}}};
 const result=mode==='recover'?await ack.recoverPendingFlowAcknowledgements(options):await ack.deliverFlowAcknowledgement(prepared.key,options);
 process.send({type:'done',result},()=>process.exit(0));
})().catch(error=>{process.send({type:'error',code:error.code||error.name},()=>process.exit(1));});
`;
function worker(t, f, options = {}) {
  const env = { PATH: process.env.PATH, HOME: f.dir,
    ...(process.env.OPENSSL_CONF !== undefined ? { OPENSSL_CONF: process.env.OPENSSL_CONF } : {}),
    ACK_MODULE: path.join(__dirname, 'group-flow-ack.cjs'),
    FLOW_FILE: f.flowFile, MODE: 'normal', CONTROL: path.join(f.dir, 'continue-reclaimer'), ...options };
  const child = spawn(process.execPath, ['-e', WORKER], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const events = []; let stderr = ''; child.stderr.on('data', (b) => { stderr += b; });
  child.on('message', (event) => events.push(event));
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  t.after(async () => { if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL'); await exited; });
  async function wait(type) {
    const deadline = Date.now() + 10000;
    for (;;) {
      const found = events.find((event) => event.type === type); if (found) return found;
      const error = events.find((event) => event.type === 'error'); if (error) throw new Error(JSON.stringify(error));
      if (child.exitCode != null || child.signalCode != null) throw new Error(`fixture exited: ${stderr}`);
      if (Date.now() > deadline) throw new Error(`fixture wait timeout: ${type} ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  return { child, events, wait, exited, go: () => child.send('go'), finish: () => child.send('finish') };
}

test('two real processes prepare concurrently, only one in-flight sender; later replay skips durable receipt', async (t) => {
  const f = fixture(t); const first = worker(t, f, { MODE: 'hold' }), second = worker(t, f, { ACTOR: '10' });
  await Promise.all([first.wait('ready'), second.wait('ready')]);
  first.go(); await first.wait('sending'); second.go();
  assert.equal((await second.wait('done')).result.status, 'busy');
  assert.equal(second.events.filter((e) => e.type === 'sending').length, 0);
  first.finish(); assert.equal((await first.wait('done')).result.status, 'delivered');
  await Promise.all([first.exited, second.exited]);
  const third = worker(t, f); await third.wait('ready'); third.go();
  assert.equal((await third.wait('done')).result.status, 'delivered');
  assert.equal(third.events.filter((e) => e.type === 'sending').length, 0);
  assert.equal(Object.keys(f.flow.readFlow().acknowledgements).length, 1);
});
for (const point of ['kernel-open', 'sending-renamed', 'accepted-before-receipt', 'receipt-renamed', 'kernel-close']) {
  test(`actual SIGKILL at ${point} releases owner and preserves accepted/unknown boundary`, { skip: process.platform !== 'darwin' }, async (t) => {
    const f = fixture(t); const first = worker(t, f, { POINT: point });
    await first.wait('ready'); first.go(); await first.wait('checkpoint'); first.child.kill('SIGKILL'); await first.exited;
    const second = worker(t, f, { MODE: 'recover', ACTOR: '10' }); await second.wait('ready'); second.go(); await second.wait('done'); await second.exited;
    const sends = second.events.filter((e) => e.type === 'sending').length;
    assert.equal(sends, ['receipt-renamed', 'kernel-close'].includes(point) ? 0 : 1);
    const key = acknowledgementKey('-1001', 1, '-1001');
    assert.equal(f.ack.readAcknowledgement(key).status, 'delivered');
    assert.equal((await f.ack.deliverFlowAcknowledgement(key, { actorId: '9', sendOnce() { throw fail('MUST_NOT_SEND'); } })).status, 'delivered');
  });
}
test('filesystem fallback kill during stale owner unlink remains recoverable without orphan guard', async (t) => {
  const f = fixture(t); const first = worker(t, f, { MODE: 'hold', FORCE_FS: '1' });
  await first.wait('ready'); first.go(); await first.wait('sending'); first.child.kill('SIGKILL'); await first.exited;
  const reclaimer = worker(t, f, { FORCE_FS: '1', POINT: 'reclaim-unlink' });
  await reclaimer.wait('ready'); reclaimer.go(); await reclaimer.wait('checkpoint'); reclaimer.child.kill('SIGKILL'); await reclaimer.exited;
  const next = worker(t, f, { FORCE_FS: '1', MODE: 'recover', ACTOR: '10' });
  await next.wait('ready'); next.go(); await next.wait('done');
  assert.equal(next.events.filter((e) => e.type === 'sending').length, 1);
  assert.equal(f.ack.readAcknowledgement(acknowledgementKey('-1001', 1, '-1001')).status, 'delivered');
});
test('delayed filesystem reclaimer never removes a newly published live owner', async (t) => {
  const f = fixture(t); const first = worker(t, f, { MODE: 'hold', FORCE_FS: '1' });
  await first.wait('ready'); first.go(); await first.wait('sending'); first.child.kill('SIGKILL'); await first.exited;
  const old = worker(t, f, { MODE: 'reclaimer', FORCE_FS: '1', POINT: 'reclaim-unlink' });
  await old.wait('ready'); old.go(); await old.wait('checkpoint');
  const live = worker(t, f, { MODE: 'hold', FORCE_FS: '1', ACTOR: '10' });
  await live.wait('ready'); live.go(); await live.wait('sending');
  fs.writeFileSync(path.join(f.dir, 'continue-reclaimer'), 'synthetic continue');
  assert.equal((await old.wait('done')).result.status, 'busy');
  assert.equal(old.events.filter((e) => e.type === 'sending').length, 0);
  live.finish(); assert.equal((await live.wait('done')).result.status, 'delivered');
});

test('actual SIGKILL before atomic prepare rename commits neither half; dead short lock is recovered', async (t) => {
  const f = fixture(t); const first = worker(t, f, { POINT: 'prepare-before-rename' });
  await first.wait('checkpoint'); first.child.kill('SIGKILL'); await first.exited;
  assert.equal(fs.existsSync(f.flowFile), false);
  const prepared = f.prepare(); assert.equal(prepared.status, 'pending');
  assert.equal(f.flow.readFlow().groups['-1001'].limit, 20);
});
test('optional topic identity is verified and async authorization false stays pending', async (t) => {
  const f = fixture(t); const prepared = f.prepare(1, '/flow 20', { destinationThreadId: 7 });
  let calls = 0;
  await f.ack.recoverPendingFlowAcknowledgements({ actorId: '9', mayDeliver: async () => false, sendOnce: () => { calls++; } });
  assert.equal(calls, 0);
  assert.equal((await f.ack.deliverFlowAcknowledgement(prepared.key, { actorId: '9', sendOnce: async (job) => message(job) })).status, 'pending');
  f.clock.value += 1000;
  assert.equal((await f.ack.deliverFlowAcknowledgement(prepared.key, { actorId: '9', sendOnce: async (job) => ({ ...message(job), message_thread_id: 7 }) })).status, 'delivered');
});
