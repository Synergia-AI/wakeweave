// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const OPS = new Map([
  ['begin_agy_enrollment', (service) => service.begin()],
  ['read_agy_enrollment', (service, payload) => service.read(payload.enrollmentId)],
  ['submit_agy_enrollment_code', (service, payload) => service.submit(payload.enrollmentId, payload.code)],
  ['cancel_agy_enrollment', (service, payload) => service.cancel(payload.enrollmentId)],
]);

function enrollmentCommands({ getEngine, authorizeManagement, respond }) {
  return [...OPS].map(([op, run]) => [op, (socket, msg) => {
    try {
      authorizeManagement(msg);
    } catch {
      return respond(socket, msg.requestId, false, { error: 'forbidden', message: '加号请求未通过管理权限校验。' });
    }
    const service = getEngine().agyEnrollment;
    if (!service) {
      return respond(socket, msg.requestId, false, { error: 'unavailable', message: '当前引擎没有启用 agy 加号。' });
    }
    let result;
    try {
      result = run(service, msg.payload || {});
    } catch {
      // 固定回复，不能把收码路径中的异常正文带进 RPC 或日志。
      result = { ok: false, error: 'internal', message: '加号出现内部错误。' };
    }
    const { ok, ...fields } = result;
    return respond(socket, msg.requestId, ok, fields);
  }]);
}

module.exports = { enrollmentCommands };
