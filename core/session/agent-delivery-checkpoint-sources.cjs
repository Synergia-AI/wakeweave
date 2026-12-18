// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../contracts/diagnostic-error.cjs');

const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs');
const { outboxPath, parseOutboxName, identity, decodeCheckpoint, preserveCheckpoint,
  checkpointMissing, validLedgerId, optionalRead, parseLedger, readOutbox } = require('./agent-delivery-checkpoint-file.cjs');

function createCheckpointSources({ eventLog, uniqueWriter, log, outboxIntervalMs, boundaryId }) {
  let issues = new Set();
  const damagedKeys = new Map();
  let timer, polling = false;
  let scanRevision = 0;

  // 引擎先补存交接件再裁剪观察行。按相反次序取证，覆盖两种名字和已读未消费的轮询。
  async function retentionView() {
    if (polling) return null;
    const revision = scanRevision;
    const folder = outboxPath(eventLog);
    function stamp(file) {
      const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      return stat && [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(':');
    }
    const before = stamp(eventLog);
    if (!before) return null;
    const ledger = await readLedger();
    const directory = stamp(folder);
    const names = directory ? await fs.promises.readdir(folder) : [];
    const protectedKeys = new Set();
    for (const name of names) {
      const row = parseOutboxName(name.split('.tmp-')[0]);
      if (row) protectedKeys.add(identity(row));
    }
    if (polling || revision !== scanRevision || before !== stamp(eventLog) || directory !== stamp(folder)) return null;
    return { ...ledger, protectedKeys };
  }

  async function readWithRetry(read) {
    for (const wait of [0, 50, 150]) {
      if (wait) await delay(wait);
      try { return await read(); }
      catch (error) {
        if (wait === 150) throw error;
        log(`[engine-checkpoint] 读取失败：${diagnosticError(error)}；等待重试`);
      }
    }
  }

  async function loadCheckpoint(file) {
    let stored, damaged = false;
    try { stored = await readWithRetry(async () => decodeCheckpoint(await optionalRead(file))); }
    catch (error) {
      if (error.code) {
        log('[engine-checkpoint] 检查点不可读，暂停通知待人工核对，恢复原件后重连');
        return { unavailable: true };
      }
      // 保全损坏原件以供人工核对，正式名由下一次原子提交替换。
      await preserveCheckpoint(file);
      damaged = true;
      log('[engine-checkpoint] 读取失败；已保全原件；现存通知待人工核对');
    }
    return { stored, damaged };
  }

  function checkedLedger(bytes) {
    if (boundaryId() > 0 && !bytes) throw new Error('观察账缺席或为空，等待核对原边界');
    return parseLedger(bytes, boundaryId(), { strict: true });
  }
  const readLedger = async () => checkedLedger(await optionalRead(eventLog));

  // 只给与实际回收重叠的枚举保留凭据。旧回执、外部移走或回收失败都不能消除告警。
  const removing = new Map();
  const scans = new Set();
  function trackRemoval(row, removal) {
    const key = identity(row);
    const result = removal.then(() => true, () => false);
    removing.set(key, result);
    for (const scan of scans) scan.set(key, result);
    result.then(() => removing.delete(key));
  }

  async function scanOutbox(damaged = false) {
    const current = new Set();
    function onIssue(row) {
      const key = identity(row);
      current.add(key);
      if (damaged) {
        const { ledgerId, eventId, witness } = row;
        damagedKeys.set(key, { ledgerId, eventId, witness });
      }
      if (!issues.has(key)) {
        log(`[engine-checkpoint] 通知状态不可用；待人工核对 ${row.file ?? key}：${row.reason} size=${row.size ?? "?"} sha256=${row.sha256 ?? "?"}；${row.retained ? '已隔离保全' : '保留正式原件'}`);
      }
    }
    const scan = new Map(removing);
    scans.add(scan);
    try {
      const outbox = await readOutbox(eventLog, { preserve: uniqueWriter, onIssue,
        wasRemoved: row => !damaged && scan.get(identity(row)) });
      issues = current;
      return outbox;
    } finally {
      scans.delete(scan);
    }
  }

  function unavailable(error) {
    log(`[engine-checkpoint] 通知状态不可用；无法读取待交接目录：${diagnosticError(error)}`);
    return [];
  }

  function holdDelivery(file, loaded, ledger, outbox, ledgerId, advertisedId) {
    if (loaded.unavailable) return true;
    if (ledgerId && !validLedgerId(advertisedId)) return true;
    try {
      return loaded.fresh && !loaded.damaged
        && checkpointMissing(file, ledger, outbox);
    } catch { return true; }
  }

  function initial(requireEvidence = false) {
    if (requireEvidence) return Promise.all([readWithRetry(readLedger), readWithRetry(() => scanOutbox(true))]);
    return Promise.all([
      readWithRetry(readLedger).catch(error => {
        log(`[engine-checkpoint] 观察账读取失败，降级运行，暂停回放和推进检查点，继续领取通知：${diagnosticError(error)}`);
        return null;
      }),
      readWithRetry(scanOutbox).catch(unavailable),
    ]);
  }

  function watch({ active, hasPending, accept, schedule, resume }) {
    function poll() {
      if (!active()) return;
      timer = setTimeout(async () => {
        try {
          polling = true;
          scanRevision++;
          const rows = await scanOutbox().catch(unavailable);
          if (!active()) return;
          const fresh = rows.filter(row => !hasPending(row));
          let ledger;
          if (resume) {
            // 同一条连接定期重读，交接目录为空或故障时也要探测。换文件期间的缺席不算恢复。
            const bytes = await optionalRead(eventLog).catch(() => null);
            if (!active()) return;
            if (bytes !== null) {
              try { ledger = checkedLedger(bytes); }
              catch (error) {
                // 残行不能恢复回放，但独立的交接原件仍需领取。
                log(`[engine-checkpoint] 复查观察账失败，继续降级：${diagnosticError(error)}`);
              }
            }
            if (ledger) {
              resume(ledger, rows);
              resume = null;
            }
          } else if (fresh.length) {
            ledger = await readWithRetry(readLedger).catch(() => null);
            if (!active()) return;
          }
          if (!fresh.length) return;
          for (const row of fresh) {
            // 与实时帧并行发现的原件沿用第一次领取时的观察证据。
            if (!hasPending(row)) accept(row, ledger);
          }
          schedule();
        } catch (error) {
          log(`[engine-checkpoint] 复查观察账和待交接目录失败：${diagnosticError(error)}`);
        } finally {
          polling = false;
          poll();
        }
      }, outboxIntervalMs);
      timer.unref();
    }
    poll();
  }

  return { trackRemoval, holdDelivery, loadCheckpoint, damagedKeys, readWithRetry, readLedger, retentionView, initial, watch, stop: () => clearTimeout(timer) };
}

module.exports = { createCheckpointSources };
