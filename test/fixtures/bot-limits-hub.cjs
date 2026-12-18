// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 成员名与示例档案的成员键一致。
const example = `{
  "familyDefault": 4,
  "people": {"agent": {"default": 3, "groups": {"example-room": 2}}},
  "groups": [{"chatId": "example-room", "title": "示例讨论区", "members": ["agent"]}]
}
`;

// 用 ref/hub-bot-limits.py 的 _write 规则序列化写入结果，额外覆盖按字符串排序的数字群 ID。
const saved = `{
  "familyDefault": 4,
  "groups": [
    {
      "chatId": "example-room",
      "members": [
        "agent",
        "peer"
      ],
      "title": "示例讨论区"
    }
  ],
  "people": {
    "agent": {
      "default": 3,
      "groups": {
        "10": 1,
        "2": 2,
        "example-room": 0
      }
    },
    "peer": {
      "default": 7,
      "groups": {
        "example-room": 8
      }
    }
  },
  "updatedAt": 1700000000000,
  "updatedBy": "owner"
}
`;

// 无效值取自 ref/hub-bot-limits.py 的 _valid 规则。null 的删除语义由 PATCH 处理。
const invalidJsonValues = ['true', 'false', '"3"', '3.5', '1.0', '1e0', '-1', '101', '{}', '[]'];

module.exports = { example, saved, invalidJsonValues };
