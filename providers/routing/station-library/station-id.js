// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function stationId(label, reserved) {
  let stem = label.normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  // 现有引擎的「站:模型」解析要求站键首字符是字母。
  if (!stem) stem = 'station';
  else if (!/^[a-z]/.test(stem) || stem.length === 1) stem = 'station-' + stem;
  const head = (length) => stem.slice(0, length).replace(/-+$/, '');
  let id = head(32);
  for (let sequence = 2; reserved.has(id); sequence++) {
    const suffix = '-' + sequence;
    id = head(32 - suffix.length) + suffix;
  }
  return id;
}

module.exports = { stationId };
