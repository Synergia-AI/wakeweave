// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

module.exports = Object.freeze({
  "sharedGroupIdField": "FAMILY_GROUP_ID",
  "sharedGroupSendMethod": "sendWithFamilyGroupRateLimit",
  "serviceName": "project-coord",
  "clientTokenDir": ".companion-project",
  "environmentPrefix": "PROJECT_",
  "controlTargets": Object.freeze(["peera", "peerb", "peerc"]),

  "clientUrl": "http://127.0.0.1:18030",
  "port": 18030,
  "dbFile": "/srv/example/coord.sqlite",
  "tokenFile": "/srv/example/coord.token",
  "host": "127.0.0.1",
  "raceSsh": "example.invalid",
  "raceUser": "example",
  "raceDir": "/srv/example/coord",
  "raceSpecialHome": "/srv/example/peer-home",
  "raceHomePrefix": "/srv/example/"
});
