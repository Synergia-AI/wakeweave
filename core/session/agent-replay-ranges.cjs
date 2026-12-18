// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function unreceivedRanges(ranges, from, through, seen) {
  const observed = [...seen].sort((a, b) => a - b);
  const skipped = [];
  for (const range of ranges) {
    if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger)) continue;
    let first = Math.max(from + 1, range[0]);
    const end = Math.min(through, range[1]);
    for (const id of observed) {
      if (id < first) continue;
      if (id > end) break;
      if (id > first) skipped.push([first, id - 1]);
      first = id + 1;
    }
    if (first <= end) skipped.push([first, end]);
  }
  return skipped;
}

module.exports = { unreceivedRanges };
