// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// The capability cannot arrive through daemon JSON. Enumerable Symbol keys
// survive internal {...context} copies, but never cross JSON or enter history.
const CAPABILITY = Symbol('engine-owned-heartbeat');
const runtimes = new WeakSet();
function bindHeartbeatContext(context, runtime) {
  if (!runtime || typeof runtime !== 'object' || typeof runtime.runId !== 'string' || !runtime.runId
      || typeof runtime.boundary !== 'function' || !runtime.readSignal) throw new Error('Invalid heartbeat runtime capability');
  runtimes.add(runtime);
  return Object.freeze({ ...context, [CAPABILITY]: runtime });
}
function heartbeatRuntime(context) {
  const runtime = context?.[CAPABILITY];
  return runtime && runtimes.has(runtime) ? runtime : null;
}
function carryHeartbeatContext(from, to) {
  const runtime = heartbeatRuntime(from);
  if (runtime) to[CAPABILITY] = runtime;
  return to;
}
function heartbeatBoundary(context) {
  const runtime = heartbeatRuntime(context);
  const reason = runtime?.boundary();
  if (reason) {
    const error = new Error(`heartbeat stopped: ${reason}`);
    error.code = 'HEARTBEAT_YIELD'; error.stopReason = reason;
    throw error;
  }
  return runtime;
}

module.exports = { bindHeartbeatContext, heartbeatRuntime, carryHeartbeatContext, heartbeatBoundary };
