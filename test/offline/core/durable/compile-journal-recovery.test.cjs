// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const zlib = require('node:zlib');
const {
  appendBoundedJsonl, compactBoundedJsonl, compressOldArchives, inspectBoundedJsonl, stateFileFor,
} = require('../../../../core/durable/compile-manifest-journal.js');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'compile-journal-recovery-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, 'manifests.jsonl');
}

function content(file) {
  return file.endsWith('.gz') ? zlib.gunzipSync(fs.readFileSync(file)) : fs.readFileSync(file);
}

function mode(file) {
  return fs.statSync(file).mode & 0o777;
}

for (const crashHook of ['afterArchiveCommitted', 'afterActiveReplaced']) {
  test(`new process recovers durable rotation after ${crashHook}`, (t) => {
    const file = fixture(t);
    const limits = { maxRecords: 2, retainRecords: 1 };
    const rows = Array.from({ length: 5 }, (_, sequence) => JSON.stringify({
      compiledAt: `2026-01-01T00:00:0${sequence}.000Z`, sequence, text: '合成🦊',
    }) + '\n');
    fs.writeFileSync(file, rows.join(''), { mode: 0o600 });
    const script = `
      const { compactBoundedJsonl } = require(process.argv[1]);
      compactBoundedJsonl(process.argv[2], {
        ...JSON.parse(process.argv[3]), [process.argv[4]]: () => process.exit(86),
      });
    `;
    const crashed = spawnSync(process.execPath, [
      '-e', script, require.resolve('../../../../core/durable/compile-manifest-journal.js'), file, JSON.stringify(limits), crashHook,
    ], { encoding: 'utf8', timeout: 5000 });
    assert.ifError(crashed.error);
    assert.equal(crashed.status, 86, crashed.stderr);
    const interrupted = inspectBoundedJsonl(file);
    assert.equal(interrupted.archiveFiles.length, 1);
    const shard = interrupted.archiveFiles[0];
    assert.equal(content(shard).toString(), rows.slice(0, 4).join(''));
    assert.equal(fs.existsSync(stateFileFor(file)), false);

    const lock = `${file}.rotation-lock`;
    const owner = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'));
    assert.equal(owner.pid, crashed.pid);
    assert.throws(() => compactBoundedJsonl(file, { ...limits, timeoutMs: 1 }),
      { code: 'COMPILE_MANIFEST_LOCK_TIMEOUT' });
    const staleTime = new Date(Date.now() - 180_000);
    fs.utimesSync(lock, staleTime, staleTime);
    const resumed = compactBoundedJsonl(file, limits);
    assert.equal(resumed.compacted, crashHook === 'afterArchiveCommitted');
    if (resumed.compacted) assert.equal(resumed.archiveExisted, true);
    assert.equal(fs.existsSync(lock), false);
    assert.deepEqual(inspectBoundedJsonl(file).archiveFiles, [shard]);
    assert.equal(content(file).toString(), rows[4]);
    assert.equal(Buffer.concat([content(shard), content(file)]).toString(), rows.join(''));
    assert.deepEqual([mode(shard), mode(file), mode(stateFileFor(file))], [0o600, 0o600, 0o600]);

    // Invalid state can be rebuilt by the next append; durable archive bytes must stand.
    fs.writeFileSync(stateFileFor(file), '{stale-state');
    const appended = appendBoundedJsonl(file, { sequence: 5 }, limits);
    assert.equal(appended.activeRecords, 2);
    assert.equal(appended.archivedRecords, 0);
    assert.equal(content(file).toString(), rows[4] + '{"sequence":5}\n');
    assert.equal(content(shard).toString(), rows.slice(0, 4).join(''));
  });
}

test('archive compression verifies both copies before removing the uncompressed original', (t) => {
  const file = fixture(t);
  for (let sequence = 0; sequence < 3; sequence += 1) {
    appendBoundedJsonl(file, { sequence }, { maxRecords: 2 });
  }
  const before = inspectBoundedJsonl(file);
  assert.equal(before.archiveFiles.length, 1);
  const [raw] = before.archiveFiles;
  const gzip = `${raw}.gz`;
  const original = content(raw);
  const incorrect = zlib.gzipSync(Buffer.alloc(original.length, 0x61));
  fs.writeFileSync(gzip, incorrect, { mode: 0o600 });
  const options = { now: Date.now() + 10_000, olderThanMs: 1 };
  assert.throws(() => compressOldArchives(before.archiveDirectory, options),
    /compile_manifest_archive_content_mismatch/);
  assert.deepEqual(content(raw), original);
  assert.deepEqual(fs.readFileSync(gzip), incorrect);

  // Retry the same interrupted two-copy state, this time with a committed equivalent gzip.
  fs.writeFileSync(gzip, zlib.gzipSync(original));
  assert.deepEqual(compressOldArchives(before.archiveDirectory, options), [raw]);
  assert.equal(fs.existsSync(raw), false);
  assert.deepEqual(inspectBoundedJsonl(file).archiveFiles, [gzip]);
  assert.deepEqual(content(gzip), original);
  assert.equal(mode(gzip), 0o600);
});
