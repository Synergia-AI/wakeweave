// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const fakeKey = 'offline-fixture-only-1234';
const at = '2026-12-01T00:00:00.000Z';

module.exports = function stationLibraryContract(createStationLibrary) {
  test('线路库契约：增改验删、版本、只读和凭据投影', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'station-contract-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    let attempts = 0;
    const library = createStationLibrary({
      root, now: () => new Date(at),
      verifier: { async verify({ apiKey }) {
        attempts++;
        if (apiKey !== fakeKey) return { ok: false, method: null, models: [], at, error: { kind: 'auth', status: 401 } };
        return { ok: true, method: 'models', models: ['example-a', 'example-b'], at, error: null };
      } },
    });
    const initial = await library.list();
    const input = { label: 'Example Station', baseUrl: 'https://fixtures.invalid/', apiKey: fakeKey };
    const added = await library.add(input);
    assert.deepEqual(added.station, {
      id: 'example-station', label: 'Example Station', baseUrl: 'https://fixtures.invalid/v1',
      apiStyle: 'openai-chat', source: 'library', keyHint: '…1234', models: ['example-a', 'example-b'],
      status: 'ok', verification: added.verification,
    });
    assert.deepEqual(added.verification, { ok: true, method: 'models', models: ['example-a', 'example-b'], at, error: null });
    const duplicate = await library.add(input);
    assert.match(duplicate.station.id, /^[a-z0-9-]{2,32}$/);
    assert.notEqual(duplicate.station.id, added.station.id);
    const { id } = added.station;

    const renamed = await library.update(id, { label: 'Renamed' });
    assert.equal(renamed.station.label, 'Renamed');
    assert.equal(renamed.station.id, id);
    assert.equal(attempts, 2);
    const nextAddress = 'https://second.invalid/v1/';
    await assert.rejects(library.update(id, { baseUrl: nextAddress }), { code: 'invalid', field: 'apiKey' });
    assert.equal(attempts, 2);
    const moved = await library.update(id, { baseUrl: nextAddress, apiKey: fakeKey });
    assert.equal(moved.station.baseUrl, 'https://second.invalid/v1');
    const rejectedCredential = 'offline-rejected-5678';
    const beforeRejected = library.list();
    const failed = await library.update(id, { apiKey: rejectedCredential });
    assert.deepEqual(failed.station, moved.station);
    assert.equal(failed.verification.error.kind, 'auth');
    assert.deepEqual(library.list(), beforeRejected);
    assert.equal(attempts, 4);

    const restored = await library.update(id, { apiKey: fakeKey });
    const verified = await library.verify(id);
    assert.equal(restored.station.status, 'ok');
    assert.deepEqual(verified, restored);
    const listed = await library.list();
    assert(listed.revision > initial.revision);
    assert(listed.stations.some((station) => station.id === id));
    assert(!JSON.stringify([added, moved, failed, verified, listed]).includes(fakeKey));
    await assert.rejects(async () => library.remove(id, { usedBy: ['group'] }), { code: 'in_use', usedBy: ['group'] });
    assert.equal((await library.list()).revision, listed.revision);
    await library.remove(id, { usedBy: [] });
    assert(!(await library.list()).stations.some((station) => station.id === id));
    await assert.rejects(async () => library.verify(id), { code: 'not_found' });
  });
};
