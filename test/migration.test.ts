import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { migrate, openUnmigrated, SCHEMA_VERSION } from '../src/db.ts';

function v2Database() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-migrate-'));
  const dbPath = path.join(directory, 'v2.sqlite');
  const db = openUnmigrated(dbPath);
  db.exec(fs.readFileSync(new URL('./fixtures/schema-v2.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('./fixtures/triggers-v2.sql', import.meta.url), 'utf8'));
  const now = '2020-01-01T00:00:00.000Z';
  db.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES ('user-1', 'admin', 'Admin', 'administrator', 'hash', 1, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO parts (
      id, catalog_number, description, unit_of_measure, category, kit_kind, sealed_set_size, created_at, updated_at
    ) VALUES ('part-1', 'STUD-1', 'Wheel stud set', 'sealed set of 5', 'wheel-stud', 'sealed_stud_set', 5, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO kits (
      id, human_label, part_id, status, location, notes, created_at, updated_at
    ) VALUES ('kit-1', 'SET-1', 'part-1', 'sealed', 'cabinet', '', ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO maintenance_rules (
      id, name, part_id, category, action, procedure_source, procedure_revision, safety_critical, rule_status,
      illustrative_draft, created_by_user_id, created_at, updated_at
    ) VALUES ('rule-1', 'Old stud rule', 'part-1', 'wheel-stud', 'inspect', 'old notes', 'v0', 1, 'active', 0, 'user-1', ?, ?)`,
    [now, now],
  );
  return db;
}

function userVersion(db: ReturnType<typeof v2Database>): number {
  return (db.one('PRAGMA user_version') as { user_version: number }).user_version;
}

function schemaVersion(db: ReturnType<typeof v2Database>): string {
  return (db.one(`SELECT value FROM schema_meta WHERE key = 'schema_version'`) as { value: string }).value;
}

test('a version 2 database with master triggers upgrades in one transaction', () => {
  const db = v2Database();
  assert.equal(schemaVersion(db), '2');
  assert.equal(userVersion(db), 0);
  migrate(db);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assert.equal(userVersion(db), Number(SCHEMA_VERSION));
  assert.equal((db.one(`SELECT catalog_number FROM parts WHERE id = 'part-1'`) as { catalog_number: string }).catalog_number, 'STUD-1');
  assert.equal((db.one(`SELECT human_label FROM kits WHERE id = 'kit-1'`) as { human_label: string }).human_label, 'SET-1');
  assert.equal((db.one(`SELECT source_type, rule_kind FROM maintenance_rules WHERE id = 'rule-1'`) as { source_type: string; rule_kind: string }).source_type, 'unspecified');
  assert.equal((db.one(`SELECT rule_kind FROM maintenance_rules WHERE id = 'rule-1'`) as { rule_kind: string }).rule_kind, 'vehicle');
  assert.equal((db.one(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'components_match_kit'`) as { name: string }).name, 'components_match_kit');
  assert.equal((db.one(`SELECT name FROM sqlite_master WHERE name = 'parts_v3'`) as { name: string } | undefined), undefined);
  db.close();
});

test('a version 5 database gains the inventory tables and becomes version 6', () => {
  const db = v2Database();
  db.exec(`ALTER TABLE maintenance_rules ADD COLUMN life_requirement TEXT NOT NULL DEFAULT 'not stated'`);
  db.exec(`ALTER TABLE maintenance_rules ADD COLUMN rule_kind TEXT NOT NULL DEFAULT 'vehicle'`);
  db.exec(`
    CREATE TABLE spec_values (
      id TEXT PRIMARY KEY,
      value_key TEXT NOT NULL,
      revision TEXT NOT NULL,
      value_text TEXT NOT NULL,
      unit TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source TEXT NOT NULL,
      approved_by TEXT NOT NULL,
      approved_on TEXT NOT NULL,
      decision_label TEXT NOT NULL DEFAULT '',
      supersedes_id TEXT REFERENCES spec_values(id),
      created_by_user_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      UNIQUE (value_key, revision)
    )
  `);
  db.exec(`
    CREATE TABLE inspection_resolutions (
      id TEXT PRIMARY KEY,
      inspection_id TEXT NOT NULL UNIQUE REFERENCES inspections(id),
      evidence_json TEXT NOT NULL,
      resolved_by_user_id TEXT NOT NULL REFERENCES users(id),
      resolved_at TEXT NOT NULL
    )
  `);
  db.run(`UPDATE schema_meta SET value = '5' WHERE key = 'schema_version'`);
  migrate(db);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assert.equal(schemaVersion(db), '6');
  assert.equal((db.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stock_units'`) as { name: string }).name, 'stock_units');
  assert.equal((db.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stock_events'`) as { name: string }).name, 'stock_events');
  assert.equal((db.one(`SELECT rule_kind FROM maintenance_rules WHERE id = 'rule-1'`) as { rule_kind: string }).rule_kind, 'vehicle');
  const movementType = (db.one(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'stock_movements'`) as { sql: string }).sql;
  assert.match(movementType, /'return'/);
  assert.match(movementType, /'scrap'/);
  db.close();
});

test('a forced failure during the version 2 upgrade leaves the database at version 2', () => {
  const db = v2Database();
  assert.throws(() => migrate(db, { failAt: 'after_drop_parts' }), /forced upgrade failure/);
  assert.equal(schemaVersion(db), '2');
  assert.equal(userVersion(db), 0);
  assert.equal((db.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'parts'`) as { name: string }).name, 'parts');
  assert.equal((db.one(`SELECT name FROM sqlite_master WHERE name = 'parts_v3'`) as { name: string } | undefined), undefined);
  const columns = db.many(`PRAGMA table_info(maintenance_rules)`) as { name: string }[];
  assert.equal(columns.some((column) => column.name === 'source_type'), false);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM parts`) as { c: number }).c, 1);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM kits`) as { c: number }).c, 1);
  assert.equal((db.one(`SELECT name FROM maintenance_rules WHERE id = 'rule-1'`) as { name: string }).name, 'Old stud rule');
  migrate(db);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assert.equal(userVersion(db), Number(SCHEMA_VERSION));
  assert.equal((db.one(`SELECT catalog_number FROM parts WHERE id = 'part-1'`) as { catalog_number: string }).catalog_number, 'STUD-1');
  db.close();
});
