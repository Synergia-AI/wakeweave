// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validBoundary = boundary => boundary && Number.isSafeInteger(boundary.seq) && boundary.seq >= 0
  && (boundary.seq === 0 ? boundary.hash === null : typeof boundary.hash === 'string' && /^[a-f0-9]{64}$/.test(boundary.hash));

// Derived JSON state only. Callers must bind boundary to verified original events.
function readSnapshot(directory, { key, version, boundaryMatches }) {
  let fd;
  try {
    fd = fs.openSync(path.join(directory, 'snapshot.json'), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    if (!fs.fstatSync(fd).isFile()) return null;
    const snapshot = JSON.parse(fs.readFileSync(fd, 'utf8'));
    const { checksum, ...body } = snapshot;
    if (body.schemaVersion !== 1 || body.key !== key || body.version !== version
        || !validBoundary(body.boundary) || checksum !== digest(body)
        || !boundaryMatches(body.boundary) || !Object.hasOwn(body, 'state')) return null;
    return { boundary: body.boundary, state: body.state };
  } catch (_) { return null; }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} } }
}
function writeSnapshot(directory, { key, version, boundary, state }) {
  let fd, temporary;
  try {
    if (typeof key !== 'string' || !key || typeof version !== 'string' || !version || !validBoundary(boundary)) return false;
    // Serialization failure is a cache miss, not an original-journal failure.
    const body = JSON.parse(JSON.stringify({ schemaVersion: 1, key, version, boundary, state }));
    if (!Object.hasOwn(body, 'state')) return false;
    const bytes = Buffer.from(JSON.stringify({ ...body, checksum: digest(body) }) + '\n');
    temporary = path.join(directory, '.snapshot-' + crypto.randomUUID() + '.tmp');
    fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (n <= 0) throw new Error('snapshot short write');
      offset += n;
    }
    fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, path.join(directory, 'snapshot.json')); temporary = undefined;
    fd = fs.openSync(directory, 'r'); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    return true;
  } catch (_) { return false; }
  finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
    // Only the unique, uncommitted cache temporary created by this call.
    if (temporary) { try { fs.unlinkSync(temporary); } catch (_) {} }
  }
}
module.exports = { readSnapshot, writeSnapshot };
