// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { createSwitchJournal, journalPath } = require('../../../../providers/agy/switch-journal/store.js');

const AT = 1893456000000;
const EMAIL = 'synthetic.account@example.invalid';
const eventAt = (at, kind = 'lane_backend') => ({
  kind, at, lane: 'dm', from: 'api', to: 'agy', reason: 'manual-panel', outcome: 'ok',
});

function setup(t) {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'switch-journal-'));
  t.after(() => temp.remove());
  const file = journalPath(temp.path);
  return { dir: temp.path, file, journal: createSwitchJournal({ file }) };
}

test('501 次写入后盘上保留 500 条；坏尾行、重复序号、继续写与稳定翻页', (t) => {
  const { file, journal } = setup(t);
  assert.equal(journal.backfill(Array.from({ length: 499 }, (_, i) => eventAt(AT + i + 1))), 499);
  journal.record(eventAt(AT + 500));
  journal.record(eventAt(AT + 501));
  assert.equal(journal.errors, 0);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const rows = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  assert.equal(rows.length, 500);
  assert.equal(JSON.parse(rows[0]).seq, 2);
  fs.appendFileSync(file, rows.at(-1) + '\n{"seq":502');
  const fresh = createSwitchJournal({ file });
  const page = fresh.read({ limit: 500 });
  assert.equal(page.events.length, 100);
  assert.equal(page.events[0].seq, 501);
  assert.equal(page.nextCursor, 402);
  fresh.record(eventAt(AT + 502));
  const next = journal.read({ cursor: page.nextCursor, limit: 2 });
  assert.deepEqual(next.events.map(({ seq }) => seq), [401, 400]);
  assert.equal(next.nextCursor, 400);
  assert.equal(journal.read({ limit: 1 }).events[0].seq, 502);
  assert.equal(journal.read({ cursor: 4 }).nextCursor, null);
  assert.equal(fs.readFileSync(file, 'utf8').trimEnd().split('\n').length, 500);
  assert.equal(journal.backfill([eventAt(AT - 1000)]), 0);
});

test('追加新事件后仍按发生时点保留最新 500 条，旧回填不会挤掉较新的实时报账', (t) => {
  const { journal } = setup(t);
  journal.record(eventAt(AT + 600));
  assert.equal(journal.backfill(Array.from({ length: 505 }, (_, i) => eventAt(AT + i))), 499);
  journal.record(eventAt(AT + 601));
  assert.equal(journal.read({ cursor: 2 }).events[0].seq, 1);
  assert.equal(journal.read({ limit: 1 }).events[0].seq, 501);
  assert.equal(journal.backfill(Array.from({ length: 505 }, (_, i) => eventAt(AT + i))), 0);
});

test('回填只采有证据的旧记录，缺字段为 unknown，默认演练不写任何文件', (t) => {
  const { dir, file, journal } = setup(t);
  const iso = new Date(AT).toISOString();
  const rounds = [
    { v: 1, at: iso, entry: 'terminal', turnId: 'abcd1234:17', causalKey: 'causal-1',
      outcome: 'agy-error-fallback', reason: 'quota:AGY_QUOTA' },
    { v: 1, at: iso, entry: 'group', outcome: 'agy-accepted' },
    { v: 1, at: iso, entry: 'heartbeat', outcome: 'api-ineligible', reason: 'heartbeat-burst' },
  ];
  const timeline = {
    type: 'provider-attempt-timeline', at: new Date(AT + 10).toISOString(), totalElapsedMs: 55,
    attempts: [{ sequence: 1, station: 'example' }],
    notes: [{ kind: 'agy-main', outcome: 'fallback', afterSequence: 0, offsetMs: 5, reason: 'timeout:AGY_TIMEOUT' }],
  };
  const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
  fs.writeFileSync(path.join(dir, '.agy-rounds.jsonl'), jsonl(rounds) + '{"坏尾行"');
  fs.writeFileSync(path.join(dir, '.provider-timeline.jsonl'), jsonl([
    { ...timeline, scene: { causalIds: ['causal-1'], trustZone: 'terminal' } },
    { ...timeline, scene: { heartbeat: true, causalIds: ['causal-2'] } },
    { ...timeline, notes: [] },
    { ...timeline, attempts: [] },
  ]));
  fs.writeFileSync(path.join(dir, '.agy-account-pool.json'), JSON.stringify({
    active: 'acct9', accounts: { acct3: {} },
    lastSwitch: { from: EMAIL, to: 'acct2', detail: EMAIL },
  }));
  const script = path.resolve(__dirname, '../../../../apps/scripts/agy/backfill-switch-journal.cjs');
  const cli = (...args) => execFileSync(process.execPath, [script, '--dir', dir, ...args], {
    encoding: 'utf8',
  });
  const before = fs.readdirSync(dir).sort();
  const output = cli();
  assert.equal(output.includes(EMAIL), false);
  const preview = output.trimEnd().split('\n').map(JSON.parse);
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
  assert.deepEqual(preview.map(({ kind, lane, reason, source }) => [kind, lane, reason, source]), [
    ['round_fallback', 'dm', 'quota', 'backfill'],
    ['round_fallback', 'heartbeat', 'timeout', 'backfill'],
    ['account_switch', 'unknown', 'unknown', 'backfill'],
  ]);
  assert.equal(preview[0].roundId, 'abcd1234:17');
  assert.match(preview[1].roundId, /^causal:[a-f0-9]{24}$/);
  assert.equal(preview[2].at, 'unknown');
  assert.equal(preview[2].from, 'unknown');
  assert.equal(preview[2].outcome, 'unknown');
  // 先写一条与旧日志有相同回合编号的实时报账；回填重跑也不重复。
  journal.record(preview[0]);
  assert.deepEqual(JSON.parse(cli('--write')), { written: 2 });
  assert.deepEqual(JSON.parse(cli('--write')), { written: 0 });
  assert.equal(fs.readFileSync(file, 'utf8').includes(EMAIL), false);
  assert.equal(journal.read().events.length, 3);
});
