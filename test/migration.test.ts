import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { migrate, openDatabase, openUnmigrated, SCHEMA_VERSION } from '../src/db.ts';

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

test('a version 5 database gains the inventory tables and becomes version 7', () => {
  const db = v2Database();
  db.exec(`ALTER TABLE maintenance_rules ADD COLUMN source_type TEXT NOT NULL DEFAULT 'unspecified'`);
  db.exec(`ALTER TABLE maintenance_rules ADD COLUMN policy_text TEXT NOT NULL DEFAULT ''`);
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
  assert.equal(schemaVersion(db), '7');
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

function v5Database() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-migrate-v5-'));
  const dbPath = path.join(directory, 'v5.sqlite');
  const db = openUnmigrated(dbPath);
  db.exec(fs.readFileSync(new URL('./fixtures/schema-v5.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('./fixtures/triggers-v5.sql', import.meta.url), 'utf8'));
  db.exec('PRAGMA user_version = 5');
  const now = '2024-06-01T00:00:00.000Z';
  db.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES ('user-5', 'admin', 'Admin', 'administrator', 'hash', 1, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO vehicles (
      id, name, year, make, model, notes, laps_total, engine_hours_total, usage_tracking_started_at, created_at, updated_at
    ) VALUES ('veh-5', '350Z', 2004, 'Nissan', '350Z', 'kept', NULL, NULL, NULL, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO parts (
      id, catalog_number, description, unit_of_measure, category, kit_kind, sealed_set_size, created_at, updated_at
    ) VALUES ('part-5', 'PAD-KEEP', 'Brake pad', 'set', '', 'none', NULL, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO maintenance_rules (
      id, name, part_id, category, action, procedure_source, procedure_revision, source_type, policy_text,
      life_requirement, rule_kind, safety_critical, rule_status, illustrative_draft, created_by_user_id, created_at, updated_at
    ) VALUES (
      'rule-5', 'Kept stud rule', NULL, 'wheel-stud', 'inspect', 'kept source', 'v5', 'team policy', '',
      'none required', 'sealed_stud_set', 1, 'active', 0, 'user-5', ?, ?
    )`,
    [now, now],
  );
  db.run(
    `INSERT INTO sessions (
      id, vehicle_id, name, laps_completed, engine_hours_added, totals_before_were_unknown, recorded_by_user_id, recorded_at
    ) VALUES ('sess-5', 'veh-5', 'Kept session', 12, 1.5, 1, 'user-5', ?)`,
    [now],
  );
  db.run(
    `INSERT INTO defects (
      id, vehicle_id, location_note, severity, notes, status, reported_by_user_id, reported_at
    ) VALUES ('def-5', 'veh-5', 'LF', 'critical', 'Kept defect', 'open', 'user-5', ?)`,
    [now],
  );
  return db;
}

test('a version 5 database upgrades to version 7 and keeps its rows', () => {
  const db = v5Database();
  assert.equal(schemaVersion(db), '5');
  assert.equal(userVersion(db), 5);
  migrate(db);
  assert.equal(schemaVersion(db), '7');
  assert.equal(userVersion(db), 7);
  assert.equal((db.one(`SELECT catalog_number FROM parts WHERE id = 'part-5'`) as { catalog_number: string }).catalog_number, 'PAD-KEEP');
  const rule = db.one(`SELECT name, rule_kind, lap_interval, life_requirement FROM maintenance_rules WHERE id = 'rule-5'`) as {
    name: string;
    rule_kind: string;
    lap_interval: number | null;
    life_requirement: string;
  };
  assert.equal(rule.name, 'Kept stud rule');
  assert.equal(rule.rule_kind, 'sealed_stud_set');
  assert.equal(rule.lap_interval, null);
  assert.equal(rule.life_requirement, 'none required');
  const session = db.one(`SELECT name, laps_completed, client_request_id FROM sessions WHERE id = 'sess-5'`) as {
    name: string;
    laps_completed: number;
    client_request_id: string;
  };
  assert.equal(session.name, 'Kept session');
  assert.equal(session.laps_completed, 12);
  assert.equal(session.client_request_id, 'sess-5');
  assert.equal((db.one(`SELECT notes, category_id FROM defects WHERE id = 'def-5'`) as { notes: string; category_id: string | null }).notes, 'Kept defect');
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM component_categories`) as { c: number }).c >= 10, true);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM checklist_runs`) as { c: number }).c, 0);
  db.close();
});

test('a forced failure during the version 6 upgrade leaves the database at version 5', () => {
  const db = v5Database();
  assert.throws(() => migrate(db, { failAt: 'after_v6_categories' }), /forced upgrade failure/);
  assert.equal(schemaVersion(db), '5');
  assert.equal(userVersion(db), 5);
  assert.equal(db.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'component_categories'`), undefined);
  const sessionColumns = db.many(`PRAGMA table_info(sessions)`) as { name: string }[];
  assert.equal(sessionColumns.some((column) => column.name === 'client_request_id'), false);
  assert.equal((db.one(`SELECT catalog_number FROM parts WHERE id = 'part-5'`) as { catalog_number: string }).catalog_number, 'PAD-KEEP');
  assert.equal((db.one(`SELECT name FROM sessions WHERE id = 'sess-5'`) as { name: string }).name, 'Kept session');
  assert.equal((db.one(`SELECT rule_kind FROM maintenance_rules WHERE id = 'rule-5'`) as { rule_kind: string }).rule_kind, 'sealed_stud_set');
  migrate(db);
  assert.equal(schemaVersion(db), '7');
  assert.equal(userVersion(db), 7);
  assert.equal((db.one(`SELECT client_request_id FROM sessions WHERE id = 'sess-5'`) as { client_request_id: string }).client_request_id, 'sess-5');
  db.close();
});

test('a fresh database reaches schema version 7', () => {
  const db = openDatabase(':memory:');
  assert.equal(schemaVersion(db), '7');
  assert.equal(userVersion(db), 7);
  assert.equal(SCHEMA_VERSION, '7');
  assert.equal((db.one('PRAGMA integrity_check') as { integrity_check: string }).integrity_check, 'ok');
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal((db.many('PRAGMA foreign_key_check') as unknown[]).length, 0);
  db.close();
});

function v6Database() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-migrate-v6-'));
  const dbPath = path.join(directory, 'v6.sqlite');
  const db = openUnmigrated(dbPath);
  db.exec(fs.readFileSync(new URL('./fixtures/schema-v6.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('./fixtures/triggers-v6.sql', import.meta.url), 'utf8'));
  db.exec('PRAGMA user_version = 6');
  const now = '2024-06-01T00:00:00.000Z';
  db.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES ('user-6', 'admin', 'Admin', 'administrator', 'hash', 1, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO parts (
      id, catalog_number, description, unit_of_measure, category, kit_kind, sealed_set_size, created_at, updated_at
    ) VALUES ('part-6', 'KEEP-6', 'Kept part', 'each', '', 'none', NULL, ?, ?)`,
    [now, now],
  );
  return db;
}

function triggerNames(db: ReturnType<typeof v2Database>): string[] {
  return (db.many(`SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`) as { name: string }[]).map((row) => row.name);
}

function indexNames(db: ReturnType<typeof v2Database>): string[] {
  return (db.many(
    `SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
  ) as { name: string }[]).map((row) => row.name);
}

test('a version 6 database upgrades to version 7 and a fresh database has the same triggers', () => {
  const db = v6Database();
  assert.equal(schemaVersion(db), '6');
  migrate(db);
  assert.equal(schemaVersion(db), '7');
  assert.equal(userVersion(db), 7);
  assert.equal((db.one(`SELECT catalog_number FROM parts WHERE id = 'part-6'`) as { catalog_number: string }).catalog_number, 'KEEP-6');
  assert.equal((db.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stock_units'`) as { name: string }).name, 'stock_units');
  assert.equal((db.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'checklist_templates'`) as { name: string }).name, 'checklist_templates');
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal((db.one('PRAGMA integrity_check') as { integrity_check: string }).integrity_check, 'ok');
  assert.equal((db.many('PRAGMA foreign_key_check') as unknown[]).length, 0);
  const upgraded = triggerNames(db);
  const upgradedIndexes = indexNames(db);
  assert.equal(upgradedIndexes.includes('idx_installations_component'), true);
  db.close();

  const fresh = openDatabase(':memory:');
  assert.deepEqual(triggerNames(fresh), upgraded);
  assert.deepEqual(indexNames(fresh), upgradedIndexes);
  fresh.close();
});

test('a forced failure during the version 7 upgrade leaves the database at version 6', () => {
  const db = v6Database();
  assert.throws(() => migrate(db, { failAt: 'after_v7_drop_triggers' }), /forced upgrade failure/);
  assert.equal(schemaVersion(db), '6');
  assert.equal(userVersion(db), 6);
  assert.equal(db.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stock_units'`), undefined);
  assert.equal((db.one(`SELECT catalog_number FROM parts WHERE id = 'part-6'`) as { catalog_number: string }).catalog_number, 'KEEP-6');
  assert.equal((db.one(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'components_match_kit'`) as { name: string }).name, 'components_match_kit');
  migrate(db);
  assert.equal(schemaVersion(db), '7');
  assert.equal(userVersion(db), 7);
  assert.equal((db.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stock_events'`) as { name: string }).name, 'stock_events');
  db.close();
});

function seedPerStudCorner(db: ReturnType<typeof v6Database>, mode: 'one' | 'split'): void {
  const now = '2024-07-01T00:00:00.000Z';
  db.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES ('user-slot', 'slot-admin', 'Admin', 'administrator', 'hash', 1, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO vehicles (
      id, name, year, make, model, notes, laps_total, engine_hours_total, usage_tracking_started_at, created_at, updated_at
    ) VALUES ('veh-slot', '350Z', 2004, 'Nissan', '350Z', '', NULL, NULL, NULL, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO parts (
      id, catalog_number, description, unit_of_measure, category, kit_kind, sealed_set_size, created_at, updated_at
    ) VALUES ('part-slot', 'SLOT-1', 'Wheel stud set', 'sealed set of 5', 'wheel-stud', 'sealed_stud_set', 5, ?, ?)`,
    [now, now],
  );
  const kitFor = (index: number) => (mode === 'one' ? 'kit-slot' : index <= 3 ? 'kit-a' : 'kit-b');
  for (const kitId of mode === 'one' ? ['kit-slot'] : ['kit-a', 'kit-b']) {
    db.run(
      `INSERT INTO kits (
        id, human_label, part_id, status, location, notes, created_at, updated_at
      ) VALUES (?, ?, 'part-slot', 'consumed', '', 'one bag', ?, ?)`,
      [kitId, `BAG-${kitId}`, now, now],
    );
  }
  db.run(
    `INSERT INTO maintenance_transactions (
      id, idempotency_key, vehicle_id, rule_id, kind, status, payload_json, recorded_signoffs_json,
      created_by_user_id, created_at, committed_at, committed_by_user_id
    ) VALUES ('txn-slot', 'txn-slot', 'veh-slot', NULL, 'initial_installation', 'committed', '{}', '[]', 'user-slot', ?, ?, 'user-slot')`,
    [now, now],
  );
  db.run(
    `INSERT INTO audit_records (id, actor_user_id, action, entity_type, entity_id, before_json, after_json, created_at)
     VALUES ('audit-slot', 'user-slot', 'kept_history', 'installation', 'inst-slot-1', NULL, '{"kept":true}', ?)`,
    [now],
  );
  for (let index = 1; index <= 5; index += 1) {
    const componentId = `comp-slot-${index}`;
    db.run(
      `INSERT INTO components (id, part_id, kit_id, status, physical_mark, notes, created_at, updated_at)
       VALUES (?, 'part-slot', ?, 'installed', '', 'stud note', ?, ?)`,
      [componentId, kitFor(index), now, now],
    );
    db.run(
      `INSERT INTO installations (
        id, component_id, vehicle_id, position, installed_at, installed_by_user_id, lap_reading, engine_hours_reading,
        measurements_json, procedure_source, procedure_revision, notes, status, maintenance_transaction_id, created_at
      ) VALUES (?, ?, 'veh-slot', ?, ?, 'user-slot', NULL, NULL, '{}', 'old source', 'v6', 'hole notes', 'active', 'txn-slot', ?)`,
      [`inst-slot-${index}`, componentId, `LF-${index}`, now, now],
    );
  }
}

test('a version 6 database converts agreeing LF-1 through LF-5 rows into one set and keeps the original rows', () => {
  const db = v6Database();
  seedPerStudCorner(db, 'one');
  migrate(db);
  assert.equal(schemaVersion(db), '7');
  const originals = db.many(
    `SELECT id, position, component_id, kit_id, notes, measurements_json, status
     FROM installations WHERE id LIKE 'inst-slot-%' ORDER BY position`,
  ) as { id: string; position: string; component_id: string; kit_id: string; notes: string; measurements_json: string; status: string }[];
  assert.deepEqual(originals.map((row) => row.position), ['LF-1', 'LF-2', 'LF-3', 'LF-4', 'LF-5']);
  assert.equal(originals.every((row) => row.kit_id === 'kit-slot' && row.notes === 'hole notes' && row.measurements_json === '{}' && row.status === 'superseded'), true);
  assert.equal(originals[0].component_id, 'comp-slot-1');
  const setRow = db.one(
    `SELECT position, component_id, kit_id, notes, status FROM installations WHERE position = 'LF' AND kit_id = 'kit-slot'`,
  ) as { position: string; component_id: string | null; kit_id: string; notes: string; status: string };
  assert.equal(setRow.position, 'LF');
  assert.equal(setRow.component_id, null);
  assert.equal(setRow.notes, 'hole notes');
  assert.equal(setRow.status, 'active');
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM components`) as { c: number }).c, 5);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM stock_movements`) as { c: number }).c, 0);
  const audit = db.one(
    `SELECT before_json, after_json FROM audit_records WHERE action = 'per_stud_rows_converted'`,
  ) as { before_json: string; after_json: string };
  assert.match(audit.before_json, /LF-1/);
  assert.match(audit.after_json, /kit-slot/);
  assert.equal((db.one(`SELECT after_json FROM audit_records WHERE id = 'audit-slot'`) as { after_json: string }).after_json, '{"kept":true}');
  db.close();
});

test('a version 6 database with per-stud rows that do not name one kit rolls back unchanged', () => {
  const db = v6Database();
  seedPerStudCorner(db, 'split');
  assert.throws(
    () => migrate(db),
    /Refusing to migrate per-stud rows at LF/,
  );
  assert.equal(schemaVersion(db), '6');
  assert.equal(userVersion(db), 6);
  const columns = db.many(`PRAGMA table_info(installations)`) as { name: string }[];
  assert.equal(columns.some((column) => column.name === 'kit_id'), false);
  const rows = db.many(
    `SELECT id, position, status, notes FROM installations ORDER BY position`,
  ) as { id: string; position: string; status: string; notes: string }[];
  assert.deepEqual(rows.map((row) => row.position), ['LF-1', 'LF-2', 'LF-3', 'LF-4', 'LF-5']);
  assert.equal(rows.every((row) => row.status === 'active' && row.notes === 'hole notes'), true);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM components`) as { c: number }).c, 5);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM audit_records`) as { c: number }).c, 1);
  assert.equal(db.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stock_units'`), undefined);
  db.close();
});
