// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { Duplex } = require('node:stream');
const { createMemoryWorker } = require('../../../../apps/workers/agent-memory-worker.js');
const { createBridgeMemoryCards } = require('../../../../apps/engine/composition/bridge-memory-composition.js');
const { MemoryWorkerQueue } = require('../../../../memory/worker/memory-worker-queue.js');
const { processMemoryStage } = require('../../../../memory/worker/memory-worker-stages.js');
const { requestFoldCandidate } = require('../../../../providers/helpers/fold-request.js');

const messages = [{ role: 'user', content: '离线写卡材料' }];
const meta = { cardType: 'day', period: { key: '2026-10-01' }, sourceIds: ['fixture'] };
const body = '离线卡片正文。'.repeat(35);
const progress = { stage: 'cards', cardSteps: 2, cardResults: [{ status: 'generated' }] };

function wireHttp(phase, sample, stop) {
  // 用内存 Duplex 代替建连。ClientRequest、解析器和销毁链路仍是 Node 的实际实现。
  http.Agent.prototype.createConnection = (_options, done) => {
    sample.connects += 1;
    if (phase === 'before-connect') {
      setImmediate(() => stop(() => done(Object.assign(new Error('合成建连中断'), { code: 'ECONNREFUSED' }))));
      return;
    }
    let bytes = Buffer.alloc(0);
    let seen = false;
    let socket;
    socket = new Duplex({
      read() {},
      write(chunk, encoding, callback) {
        bytes = Buffer.concat([bytes, chunk]);
        const headEnd = bytes.indexOf('\r\n\r\n');
        const length = Number(/^Content-Length: (\d+)\r?$/im.exec(bytes.toString())?.[1]);
        if (!seen && headEnd >= 0 && bytes.length >= headEnd + 4 + length) {
          seen = true;
          sample.http.push(bytes.subarray(headEnd + 4).toString());
          setImmediate(() => {
            if (phase === 'before-headers') return stop();
            if (phase === 'retry' || phase === 'retry-failure') {
              socket.push('HTTP/1.1 503 Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
              return;
            }
            if (phase === 'before-body-end') {
              socket.push('HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 9999\r\n\r\n: held\n\n');
              setImmediate(stop);
              return;
            }
            const response = JSON.stringify({ choices: [{ message: { content: body }, finish_reason: 'stop' }] });
            socket.push(`HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(response)}\r\n\r\n${response}`);
          });
        }
        callback();
      },
      destroy(error, callback) {
        if (error?.code === 'ABORT_ERR') sample.aborted += 1;
        callback(error);
      },
    });
    socket.setTimeout = () => socket;
    if (phase === 'before-connected-socket') {
      socket.connecting = true;
      setImmediate(() => {
        stop(() => {
          socket.connecting = false;
          socket.emit('connect');
        });
      });
    }
    return socket;
  };
}

async function main(root, kind, phase) {
  const queue = new MemoryWorkerQueue({ directory: path.join(root, 'queue') });
  const recovered = queue.recoverAllRunning();
  if (phase === 'before-publish' || phase === 'before-client-request') {
    const persist = queue.persistCardWriterResume.bind(queue);
    queue.persistCardWriterResume = (...args) => {
      persist(...args);
      if (phase === 'before-publish' || Object.values(args[1]).some(record => ['prepared', 'sent'].includes(record.state?.phase))) {
        if (phase === 'before-client-request') fs.writeSync(1, JSON.stringify({ connects: sample.connects }));
        process.exit(86);
      }
    };
  }
  const sample = { recovered, http: [], connects: 0, fold: 0, aborted: 0, published: [], station: null, error: null };
  const { promise: finished, resolve: finish, reject } = Promise.withResolvers();
  let worker;
  function stop(afterStop) {
    if (sample.stopAt !== undefined) return;
    sample.stopAt = performance.now();
    worker.close().then(stopped => {
      afterStop?.();
      finish({ ...sample, stopped, elapsed: performance.now() - sample.stopAt });
    }, reject);
  }
  function log(line) {
    if (phase === 'relay-wait' && line.startsWith('[memory-worker] 开始 job=')) setImmediate(stop);
    const dispatch = /^\[(opus|sol)-card-writer\] [a-f0-9]{8} 投递/.exec(line);
    if (dispatch) {
      const [, writer] = dispatch;
      sample.published.push(writer);
      if (phase === 'new-material') {
        const relay = path.join(root, writer);
        const requestDir = path.join(relay, 'requests');
        const names = fs.readdirSync(requestDir).filter(name => name.endsWith('.json'));
        const name = names.find(name => JSON.parse(fs.readFileSync(path.join(requestDir, name))).prompt.endsWith('新来源'));
        const id = name.slice(0, -5);
        fs.writeFileSync(path.join(relay, 'responses', name), JSON.stringify({ id, ok: true, text: body }));
      }
      if (kind === 'http' && writer === 'opus') {
        const relay = path.join(root, writer);
        const [name] = fs.readdirSync(path.join(relay, 'requests'));
        const id = name.slice(0, -5);
        fs.writeFileSync(path.join(relay, 'responses', name), JSON.stringify({ id, ok: false, error: '离线回退' }));
        fs.unlinkSync(path.join(relay, 'requests', name));
      }
    }
    if (phase === 'before-send' && /\[miyaip-card-writer\] 投递|\[provider\].* start$/.test(line)) stop();
    if (phase === 'retry' && /\[miyaip-card-writer\] 第 1 次没成/.test(line)) setImmediate(stop);
  }
  wireHttp(phase, sample, stop);

  globalThis.fetch = async (_url, { signal }) => {
    sample.fold += 1;
    const hold = () => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { sample.aborted += 1; reject(signal.reason); }, { once: true });
      setImmediate(stop);
    });
    if (phase === 'before-headers') return hold();
    return { ok: true, status: 200, text: phase === 'before-body-end' ? hold : async () =>
      JSON.stringify({ choices: [{ message: { content: body }, finish_reason: 'stop' }] }) };
  };

  const manager = createBridgeMemoryCards({
    historyFile: path.join(root, 'history'), memoryCardDir: path.join(root, 'cards'), characterRoster: '',
    solCardDir: path.join(root, 'sol'), opusCardDir: path.join(root, 'opus'),
    memoryDayCardWriter: kind === 'http' ? 'opus' : kind,
    memoryDayCardWriterFallback: kind === 'http' ? 'miyaip' : '',
    miyaipCardWriter: { url: 'http://fixture.invalid/v1', key: 'fixture', retryDelayMs: 350, maxAttempts: 2 },
  }, {
    history: {},
    fold: input => requestFoldCandidate({
      provider: { url: 'https://fixture.invalid', apiKey: 'fixture' },
      station: 'offline-fold', model: 'fixture', messages: input, requestTimeoutMs: 60_000,
    }),
    log,
    traceLog: log,
  });
  const backend = {
    async maintainMemoryCards() {
      const write = manager.solCardWriter || manager.generateCard;
      try {
        const response = await write(phase === 'new-material' ? [{ role: 'user', content: '新来源' }] : messages, meta);
        sample.station = response._providerMeta?.station ?? kind;
        sample.text = response.choices[0].message.content;
        return { status: 'generated' };
      } catch (error) {
        sample.error = error.code || error.message;
        return { status: 'failed' };
      }
    },
  };
  const engine = {
    processMemoryWorkerJob: (job, controls) => processMemoryStage({ job, backend, ...controls }),
    close() {},
  };
  worker = createMemoryWorker({ queue, engine, log });
  worker.tick().then(() => {
    if (sample.stopAt === undefined) stop();
  }, reject);
  return finished;
}

if (require.main === module) {
  main(...process.argv.slice(2)).then(sample => {
    fs.writeSync(1, JSON.stringify(sample) + '\n');
    process.exit(sample.stopped ? 0 : 1);
  }, error => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { body, progress };
