// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/**
 * 收件箱的记录投影。一个实例对应一个收件箱，所有方法同步执行。
 * recover 对应已有实现的 restore，project 对应 index，调用顺序由收件箱保证。
 *
 * @typedef {object} DurableRecordType
 * @property {string} type 记录族的名字，仅供装配识别，不写入账本
 * @property {(record: object) => void} validate 在追加前检查整行
 * @property {(record: object) => boolean} [locates] 热写投影需要本次追加的位置
 * @property {(record: object, source?: {raw: Buffer, file: string, offset: number}) => void} index 追加成功后发布投影
 * @property {(record: object, source?: {raw: Buffer, file: string, offset: number}) => void} restore 启动时按原文件顺序从每行恢复投影
 * @property {(fd: number, file: string, offset: number, length: number) => boolean} [restoreRange] 跨块行可按打开的文件范围恢复；返回假则交回普通解码
 * @property {(raw: Buffer, file: string, offset: number) => boolean} [restoreSnapshot] 仅处理不含普通收件字段的专属快照；返回真表示已完成同一套恢复校验
 * @property {(record: object, file: string, offset: number, publish: Function[]) => string} [encodeSnapshot] 生成等价 JSON；新位置在原子替换后发布
 * @property {() => boolean} preventsCompaction 投影状态是否阻止压缩
 * @property {() => object[]} retainedRecords 按落盘顺序返回压缩时需保留的记录
 * @property {(record: object) => void} validateActivity 检查可随入站 update 一起落盘的活动
 * @property {(activity: object) => void} recordHeartbeatActivity update 已存在时补写活动记录
 */

const DURABLE_RECORD_TYPE_METHODS = Object.freeze([
  'validate', 'index', 'restore', 'preventsCompaction', 'retainedRecords',
  'validateActivity', 'recordHeartbeatActivity',
]);

/** 缺类型或方法就抛 TypeError，齐了原样返回。 */
function assertDurableRecordType(recordType) {
  if (!recordType || typeof recordType !== 'object') throw new TypeError('DurableRecordType 必须是对象');
  if (typeof recordType.type !== 'string' || !recordType.type.trim()) throw new TypeError('DurableRecordType 缺 type');
  const missing = DURABLE_RECORD_TYPE_METHODS.filter((name) => typeof recordType[name] !== 'function');
  if (missing.length) throw new TypeError(`DurableRecordType ${recordType.type} 缺方法：${missing.join('、')}`);
  return recordType;
}

module.exports = { DURABLE_RECORD_TYPE_METHODS, assertDurableRecordType };
