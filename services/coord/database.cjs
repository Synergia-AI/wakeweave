// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA_VERSION = 1;

function openDatabase(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  const sql = (text) => db.exec(text);
  sql('PRAGMA journal_mode=WAL');
  sql('PRAGMA synchronous=FULL');
  sql('PRAGMA busy_timeout=5000');
  sql(`
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS flow_state (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS flow_ack (
      key TEXT PRIMARY KEY, job TEXT NOT NULL, status TEXT NOT NULL, next_attempt_at INTEGER NOT NULL DEFAULT 0,
      lease_token TEXT, lease_actor TEXT, lease_expires_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS rate_limit (
      chat_id TEXT PRIMARY KEY, last_sent_at INTEGER NOT NULL DEFAULT 0, grants INTEGER NOT NULL DEFAULT 0,
      lease_token TEXT, lease_actor TEXT, lease_expires_at INTEGER, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS migration (
      pair TEXT PRIMARY KEY, from_chat TEXT NOT NULL, to_chat TEXT NOT NULL, row_json TEXT NOT NULL,
      notification TEXT NOT NULL, lease_token TEXT, lease_actor TEXT, lease_expires_at INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS control_command (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, target TEXT NOT NULL, kind TEXT NOT NULL, idem_key TEXT NOT NULL UNIQUE,
      payload TEXT NOT NULL, issued_by TEXT, created_at INTEGER NOT NULL,
      observed_at INTEGER, observed_by TEXT, consumed_at INTEGER, consumed_by TEXT, receipts TEXT NOT NULL DEFAULT '[]');
    CREATE INDEX IF NOT EXISTS control_command_target ON control_command (target, seq);
    CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, principal TEXT, host TEXT, op TEXT NOT NULL, key TEXT, outcome TEXT);
    CREATE INDEX IF NOT EXISTS idx_audit_at ON audit (at);
  `);
  const meta = db.prepare('SELECT v FROM meta WHERE k = ?').get('schema');
  if (!meta) db.prepare('INSERT INTO meta (k, v) VALUES (?, ?)').run('schema', String(SCHEMA_VERSION));
  if (!db.prepare('SELECT id FROM flow_state WHERE id = 1').get()) {
    db.prepare('INSERT INTO flow_state (id, json, revision, updated_at) VALUES (1, ?, 0, ?)').run(JSON.stringify({ groups: {} }), Date.now());
  }
  if (!db.prepare("PRAGMA table_info(rate_limit)").all().some(column => column.name === 'request_key')) {
    sql('ALTER TABLE rate_limit ADD COLUMN request_key TEXT');
  }
  return { db, sql };
}

module.exports = { openDatabase, SCHEMA_VERSION };
