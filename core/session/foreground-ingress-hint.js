// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../contracts/diagnostic-error.cjs');
// Advisory bridge -> engine signal: no message contents, no durable queue ownership.
// One file per bridge PID. Stale files cannot hold off a chase after a crash.
const fs = require('node:fs');
const path = require('node:path');
const TTL = 30000;
const dirOf = base => path.join(base, '.heartbeat-bridge', 'foreground-admission');
function pendingGroupIngress(base, now = Date.now()) {
  const dir = dirOf(base);
  try {
    return fs.readdirSync(dir).some(name => {
      if (!/^\d+$/.test(name)) return false;
      try { const age = now - fs.statSync(path.join(dir,name)).mtimeMs; return age >= -TTL && age < TTL; }
      catch { return false; }
    });
  } catch { return false; }
}
function createIngressHint(base, log = () => {}) {
  const dir = dirOf(base), marker = path.join(dir,String(process.pid)), held = new Set();
  let timer, warned = false;
  const touch = () => {
    try {
      fs.mkdirSync(dir,{recursive:true,mode:0o700});
      fs.writeFileSync(marker,'',{mode:0o600}); warned=false;
    } catch (error) { if (!warned) log('[foreground-admission] hint unavailable: '+diagnosticError(error)); warned=true; }
  };
  function finish(id) {
    if (!held.delete(id) || held.size) return;
    clearInterval(timer);
    try { fs.unlinkSync(marker); } catch (error) { if(error.code!=='ENOENT') log('[foreground-admission] release: '+diagnosticError(error)); }
  }
  return { start(id) {
    if (!Number.isSafeInteger(id)) return;
    if (held.size===0) { touch(); timer=setInterval(touch,TTL/3);timer.unref(); }
    held.add(id);
  },finish };
}
module.exports={createIngressHint,pendingGroupIngress};
