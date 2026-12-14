import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { assessVehicle } from '../src/assessment.ts';
import { getRun } from '../src/checklists.ts';
import { migrate, openDatabase, openUnmigrated, SCHEMA_VERSION } from '../src/db.ts';
import { migrateForTest } from './helpers.ts';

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
  assert.throws(() => migrateForTest(db, { failAt: 'after_drop_parts' }), /forced upgrade failure/);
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
    ) VALUES ('veh-5', '350Z', 2003, 'Nissan', '350Z', 'kept', NULL, NULL, NULL, ?, ?)`,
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
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assert.equal(userVersion(db), Number(SCHEMA_VERSION));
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
  assert.equal((db.one(`SELECT year FROM vehicles WHERE id = 'veh-5'`) as { year: number }).year, 2003);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM component_categories`) as { c: number }).c >= 10, true);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM checklist_runs`) as { c: number }).c, 0);
  assertMigratedMatchesFresh(db);
  db.close();
});

test('a migration does not rewrite a vehicle year that is already stored', () => {
  const db = v5Database();
  db.run(`UPDATE vehicles SET year = 2004 WHERE id = 'veh-5'`);
  migrate(db);
  assert.equal((db.one(`SELECT year FROM vehicles WHERE id = 'veh-5'`) as { year: number }).year, 2004);
  db.close();
});

test('a forced failure during the version 6 upgrade leaves the database at version 5', () => {
  const db = v5Database();
  assert.throws(() => migrateForTest(db, { failAt: 'after_v6_categories' }), /forced upgrade failure/);
  assert.equal(schemaVersion(db), '5');
  assert.equal(userVersion(db), 5);
  assert.equal(db.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'component_categories'`), undefined);
  const sessionColumns = db.many(`PRAGMA table_info(sessions)`) as { name: string }[];
  assert.equal(sessionColumns.some((column) => column.name === 'client_request_id'), false);
  assert.equal((db.one(`SELECT catalog_number FROM parts WHERE id = 'part-5'`) as { catalog_number: string }).catalog_number, 'PAD-KEEP');
  assert.equal((db.one(`SELECT name FROM sessions WHERE id = 'sess-5'`) as { name: string }).name, 'Kept session');
  assert.equal((db.one(`SELECT rule_kind FROM maintenance_rules WHERE id = 'rule-5'`) as { rule_kind: string }).rule_kind, 'sealed_stud_set');
  migrate(db);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assert.equal(userVersion(db), Number(SCHEMA_VERSION));
  assert.equal((db.one(`SELECT client_request_id FROM sessions WHERE id = 'sess-5'`) as { client_request_id: string }).client_request_id, 'sess-5');
  db.close();
});

test('a fresh database reaches the current schema version', () => {
  const db = openDatabase(':memory:');
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assert.equal(userVersion(db), Number(SCHEMA_VERSION));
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
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assert.equal(userVersion(db), Number(SCHEMA_VERSION));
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
  assert.throws(() => migrateForTest(db, { failAt: 'after_v7_drop_triggers' }), /forced upgrade failure/);
  assert.equal(schemaVersion(db), '6');
  assert.equal(userVersion(db), 6);
  assert.equal(db.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stock_units'`), undefined);
  assert.equal((db.one(`SELECT catalog_number FROM parts WHERE id = 'part-6'`) as { catalog_number: string }).catalog_number, 'KEEP-6');
  assert.equal((db.one(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'components_match_kit'`) as { name: string }).name, 'components_match_kit');
  migrate(db);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assert.equal(userVersion(db), Number(SCHEMA_VERSION));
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
    ) VALUES ('veh-slot', '350Z', 2003, 'Nissan', '350Z', '', NULL, NULL, NULL, ?, ?)`,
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
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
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

function normalizeSql(sql: string | null): string {
  return (sql ?? '')
    .replace(/"/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([),])/g, '$1')
    .trim();
}

function schemaSql(db: ReturnType<typeof v2Database>, type: 'table' | 'trigger' | 'index'): string[] {
  return (db.many(
    `SELECT name, sql FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY name`,
    [type],
  ) as { name: string; sql: string }[]).map((row) => `${row.name} ${normalizeSql(row.sql)}`);
}

function assertMigratedMatchesFresh(db: ReturnType<typeof v2Database>): void {
  const fresh = openDatabase(':memory:');
  assert.equal((db.one('PRAGMA integrity_check') as { integrity_check: string }).integrity_check, 'ok');
  assert.equal(db.many('PRAGMA foreign_key_check').length, 0);
  assert.deepEqual(schemaSql(db, 'table'), schemaSql(fresh, 'table'));
  assert.deepEqual(schemaSql(db, 'trigger'), schemaSql(fresh, 'trigger'));
  assert.deepEqual(schemaSql(db, 'index'), schemaSql(fresh, 'index'));
  const sessionFk = db.many('PRAGMA foreign_key_list(sessions)') as { from: string; table: string }[];
  assert.equal(sessionFk.some((row) => row.from === 'corrects_session_id' && row.table === 'sessions'), true);
  fresh.close();
}

test('version 2, 4, and 6 databases match a fresh database after migration', () => {
  const from2 = v2Database();
  migrate(from2);
  assertMigratedMatchesFresh(from2);
  from2.close();

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-v4-'));
  const v4 = openUnmigrated(path.join(directory, 'v4.sqlite'));
  const v4Sql = fs
    .readFileSync(new URL('./fixtures/schema-v5.sql', import.meta.url), 'utf8')
    .replace("  rule_kind TEXT NOT NULL DEFAULT 'vehicle' CHECK (rule_kind IN ('vehicle', 'sealed_stud_set')),\n", '')
    .replace("('schema_version', '5')", "('schema_version', '4')");
  v4.exec(v4Sql);
  v4.exec(fs.readFileSync(new URL('./fixtures/triggers-v5.sql', import.meta.url), 'utf8'));
  const now = '2024-01-01T00:00:00.000Z';
  v4.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES ('user-4', 'admin', 'Admin', 'administrator', 'hash', 1, ?, ?)`,
    [now, now],
  );
  v4.run(
    `INSERT INTO maintenance_rules (
      id, name, category, action, procedure_source, procedure_revision, source_type, policy_text, life_requirement,
      safety_critical, rule_status, illustrative_draft, created_by_user_id, created_at, updated_at
    ) VALUES (
      'rule-4', 'Research studs', 'wheel-stud', 'inspect', 'docs/research/wheel-studs.md', 'v4', 'unspecified', '',
      'none required', 1, 'active', 0, 'user-4', ?, ?
    )`,
    [now, now],
  );
  v4.run(
    `INSERT INTO maintenance_rules (
      id, name, category, action, procedure_source, procedure_revision, source_type, policy_text, life_requirement,
      safety_critical, rule_status, illustrative_draft, created_by_user_id, created_at, updated_at
    ) VALUES (
      'rule-4b', 'Other', '', 'inspect', 'Team notes', 'v4', 'team policy', '',
      'not stated', 0, 'draft', 0, 'user-4', ?, ?
    )`,
    [now, now],
  );
  migrate(v4);
  assert.equal((v4.one(`SELECT rule_kind FROM maintenance_rules WHERE id = 'rule-4'`) as { rule_kind: string }).rule_kind, 'sealed_stud_set');
  assert.equal((v4.one(`SELECT rule_kind FROM maintenance_rules WHERE id = 'rule-4b'`) as { rule_kind: string }).rule_kind, 'vehicle');
  assertMigratedMatchesFresh(v4);
  v4.close();

  const v6dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-v6-'));
  const v6 = openUnmigrated(path.join(v6dir, 'v6.sqlite'));
  v6.exec(fs.readFileSync(new URL('./fixtures/schema-v6.sql', import.meta.url), 'utf8'));
  v6.exec(fs.readFileSync(new URL('./fixtures/triggers-v6.sql', import.meta.url), 'utf8'));
  v6.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES ('user-6', 'admin', 'Admin', 'administrator', 'hash', 1, ?, ?)`,
    [now, now],
  );
  v6.run(
    `INSERT INTO vehicles (id, name, notes, created_at, updated_at) VALUES ('veh-6', '350Z', 'kept', ?, ?)`,
    [now, now],
  );
  v6.run(
    `INSERT INTO events (id, vehicle_id, name, created_at, updated_at) VALUES ('event-6', 'veh-6', 'Weekend', ?, ?)`,
    [now, now],
  );
  v6.run(
    `INSERT INTO checklist_templates (id, name, active, created_by_user_id, created_at, updated_at)
     VALUES ('tpl-6', 'Grid', 1, 'user-6', ?, ?)`,
    [now, now],
  );
  v6.run(
    `INSERT INTO checklist_runs (
      id, template_id, event_id, vehicle_id, status, client_request_id, created_by_user_id, created_at, completed_at
    ) VALUES ('run-6', 'tpl-6', 'event-6', 'veh-6', 'in_progress', 'req-6', 'user-6', ?, NULL)`,
    [now],
  );
  migrate(v6);
  assert.equal(schemaVersion(v6), SCHEMA_VERSION);
  assert.equal((v6.one(`SELECT status FROM checklist_runs WHERE id = 'run-6'`) as { status: string }).status, 'in_progress');
  assert.equal((v6.one(`SELECT event_type FROM checklist_run_events WHERE run_id = 'run-6'`) as { event_type: string }).event_type, 'started');
  assert.equal(v6.one(`SELECT name FROM sqlite_master WHERE name = 'top_ups'`) !== undefined, true);
  assertMigratedMatchesFresh(v6);
  v6.close();
});

test('a forced failure during the version 7 upgrade leaves the database at version 6', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-v6-fail-'));
  const db = openUnmigrated(path.join(directory, 'v6.sqlite'));
  db.exec(fs.readFileSync(new URL('./fixtures/schema-v6.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('./fixtures/triggers-v6.sql', import.meta.url), 'utf8'));
  const now = '2024-01-01T00:00:00.000Z';
  db.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES ('user-6', 'admin', 'Admin', 'administrator', 'hash', 1, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO vehicles (id, name, notes, created_at, updated_at) VALUES ('veh-6', '350Z', '', ?, ?)`,
    [now, now],
  );
  assert.throws(() => migrateForTest(db, { failAt: 'during_v8' }), /forced upgrade failure/);
  assert.equal(schemaVersion(db), '6');
  assert.equal(db.one(`SELECT name FROM sqlite_master WHERE name = 'top_ups'`), undefined);
  assert.equal((db.one(`SELECT name FROM vehicles WHERE id = 'veh-6'`) as { name: string }).name, '350Z');
  migrate(db);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  db.close();
});

function v6WithRuns(runs: { id: string; createdAt: string; result: string }[]) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-v6-runs-'));
  const db = openUnmigrated(path.join(directory, 'v6.sqlite'));
  db.exec(fs.readFileSync(new URL('./fixtures/schema-v6.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('./fixtures/triggers-v6.sql', import.meta.url), 'utf8'));
  const now = '2024-01-01T00:00:00.000Z';
  db.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES ('user-6', 'admin', 'Admin', 'administrator', 'hash', 1, ?, ?)`,
    [now, now],
  );
  db.run(`INSERT INTO vehicles (id, name, notes, created_at, updated_at) VALUES ('veh-6', '350Z', '', ?, ?)`, [now, now]);
  db.run(`INSERT INTO events (id, vehicle_id, name, created_at, updated_at) VALUES ('event-6', 'veh-6', 'Weekend', ?, ?)`, [now, now]);
  db.run(
    `INSERT INTO checklist_templates (id, name, active, created_by_user_id, created_at, updated_at)
     VALUES ('tpl-6', 'Grid', 1, 'user-6', ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO checklist_template_items (id, template_id, sort_order, prompt, safety_critical, created_at)
     VALUES ('item-6', 'tpl-6', 1, 'Pedal firm', 1, ?)`,
    [now],
  );
  for (const run of runs) {
    db.run(
      `INSERT INTO checklist_runs (
        id, template_id, event_id, vehicle_id, status, client_request_id, created_by_user_id, created_at, completed_at
      ) VALUES (?, 'tpl-6', 'event-6', 'veh-6', 'in_progress', ?, 'user-6', ?, NULL)`,
      [run.id, `req-${run.id}`, run.createdAt],
    );
    db.run(
      `INSERT INTO checklist_run_items (id, run_id, template_item_id, result, notes, signed_by_user_id, signed_at)
       VALUES (?, ?, 'item-6', ?, '', NULL, NULL)`,
      [`ri-${run.id}`, run.id, run.result],
    );
  }
  return db;
}

test('a version 6 database keeps the newest in-progress run and opens defects for the older ones', () => {
  const three = v6WithRuns([
    { id: 'run-a', createdAt: '2024-01-01T00:00:00.000Z', result: 'fail' },
    { id: 'run-b', createdAt: '2024-01-02T00:00:00.000Z', result: 'pending' },
    { id: 'run-c', createdAt: '2024-01-03T00:00:00.000Z', result: 'pass' },
  ]);
  migrate(three);
  assert.equal((three.one(`SELECT status FROM checklist_runs WHERE id = 'run-c'`) as { status: string }).status, 'in_progress');
  for (const id of ['run-a', 'run-b']) {
    const row = three.one(`SELECT status FROM checklist_runs WHERE id = ?`, [id]) as { status: string };
    assert.equal(row.status, 'abandoned');
    const event = three.one(
      `SELECT id, run_id, event_type, actor_user_id, system_generated, created_at, notes
       FROM checklist_run_events WHERE run_id = ? AND event_type = 'abandoned'`,
      [id],
    ) as {
      id: string;
      run_id: string;
      event_type: string;
      actor_user_id: string | null;
      system_generated: number;
      created_at: string;
      notes: string;
    };
    assert.equal(event.actor_user_id, null);
    assert.equal(event.system_generated, 1);
    assert.equal(event.notes, 'migration: duplicate active run');
    assert.equal(JSON.stringify(event).includes('user-6'), false);
    const shown = getRun(three, id) as { events: { event_type: string; actor: string; actor_user_id: string | null }[] };
    const shownAbandon = shown.events.find((item) => item.event_type === 'abandoned');
    assert.equal(shownAbandon?.actor_user_id, null);
    assert.equal(shownAbandon?.actor, 'system');
    const started = three.one(
      `SELECT actor_user_id, system_generated FROM checklist_run_events WHERE run_id = ? AND event_type = 'started'`,
      [id],
    ) as { actor_user_id: string | null; system_generated: number };
    assert.equal(started.actor_user_id, 'user-6');
    assert.equal(started.system_generated, 0);
    const audit = three.one(
      `SELECT actor_user_id, after_json FROM audit_records WHERE entity_id = ? AND action = 'checklist_run_abandoned'`,
      [id],
    ) as { actor_user_id: string | null; after_json: string };
    assert.equal(audit.actor_user_id, null);
    assert.equal(JSON.parse(audit.after_json).reason, 'migration: duplicate active run');
  }
  const failDefect = three.one(
    `SELECT id, notes, component_id, checklist_run_id, checklist_run_item_id, checklist_run_event_id, severity, reported_by_user_id, system_generated
     FROM defects WHERE checklist_run_id = 'run-a'`,
  ) as {
    id: string;
    notes: string;
    component_id: string | null;
    checklist_run_id: string;
    checklist_run_item_id: string;
    severity: string;
    reported_by_user_id: string | null;
    system_generated: number;
    checklist_run_event_id: string | null;
  };
  assert.equal(failDefect.severity, 'critical');
  assert.equal(failDefect.notes, 'Safety-critical checklist item failed.');
  assert.equal(failDefect.component_id, null);
  assert.equal(failDefect.checklist_run_item_id, 'ri-run-a');
  assert.equal(failDefect.reported_by_user_id, null);
  assert.equal(failDefect.system_generated, 1);
  assert.equal(
    failDefect.checklist_run_event_id,
    (three.one(`SELECT id FROM checklist_run_events WHERE run_id = 'run-a' AND event_type = 'abandoned'`) as { id: string }).id,
  );
  assert.equal(JSON.stringify(failDefect).includes('user-6'), false);
  const pendingDefect = three.one(
    `SELECT id, notes, reported_by_user_id, system_generated FROM defects WHERE checklist_run_id = 'run-b'`,
  ) as { id: string; notes: string; reported_by_user_id: string | null; system_generated: number };
  assert.equal(pendingDefect.notes, 'safety check not completed');
  assert.equal(pendingDefect.reported_by_user_id, null);
  assert.equal(pendingDefect.system_generated, 1);
  assert.equal(JSON.stringify(pendingDefect).includes('user-6'), false);
  for (const defect of [failDefect, pendingDefect]) {
    const defectAudit = three.one(
      `SELECT actor_user_id, after_json FROM audit_records WHERE entity_id = ? AND action = 'defect_reported'`,
      [defect.id],
    ) as { actor_user_id: string | null; after_json: string };
    assert.equal(defectAudit.actor_user_id, null);
    const after = JSON.parse(defectAudit.after_json) as { notes: string; systemGenerated: boolean };
    assert.equal(after.notes, defect.notes);
    assert.equal(after.systemGenerated, true);
  }
  assert.equal((three.one(`SELECT COUNT(*) AS c FROM defects WHERE checklist_run_id = 'run-c'`) as { c: number }).c, 0);
  const view = assessVehicle(three, 'veh-6');
  assert.equal(view.readiness.blocksReady, true);
  assert.equal(view.readiness.reasons.some((reason) => /critical defect/i.test(reason)), true);
  three.close();

  const tie = v6WithRuns([
    { id: 'run-a', createdAt: '2024-02-01T00:00:00.000Z', result: 'fail' },
    { id: 'run-z', createdAt: '2024-02-01T00:00:00.000Z', result: 'pass' },
  ]);
  migrate(tie);
  assert.equal((tie.one(`SELECT status FROM checklist_runs WHERE id = 'run-z'`) as { status: string }).status, 'in_progress');
  assert.equal((tie.one(`SELECT status FROM checklist_runs WHERE id = 'run-a'`) as { status: string }).status, 'abandoned');
  tie.close();

  const rolled = v6WithRuns([
    { id: 'run-a', createdAt: '2024-03-01T00:00:00.000Z', result: 'fail' },
    { id: 'run-b', createdAt: '2024-03-02T00:00:00.000Z', result: 'pending' },
  ]);
  assert.throws(() => migrateForTest(rolled, { failAt: 'during_v8' }), /forced upgrade failure/);
  assert.equal(schemaVersion(rolled), '6');
  assert.equal((rolled.one(`SELECT COUNT(*) AS c FROM checklist_runs WHERE status = 'in_progress'`) as { c: number }).c, 2);
  assert.equal(rolled.one(`SELECT name FROM sqlite_master WHERE name = 'top_ups'`), undefined);
  assert.equal(rolled.one(`SELECT name FROM sqlite_master WHERE name = 'checklist_run_events'`), undefined);
  assert.equal((rolled.one(`SELECT COUNT(*) AS c FROM defects`) as { c: number }).c, 0);
  rolled.close();
});

test('a version 3 database migrates to the current schema', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-v3-'));
  const db = openUnmigrated(path.join(directory, 'v3.sqlite'));
  db.exec(fs.readFileSync(new URL('./fixtures/schema-v3.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('./fixtures/triggers-v3.sql', import.meta.url), 'utf8'));
  const now = '2021-01-01T00:00:00.000Z';
  db.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES ('user-3', 'admin', 'Admin', 'administrator', 'hash', 1, ?, ?)`,
    [now, now],
  );
  assert.equal(schemaVersion(db), '3');
  migrate(db);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assertMigratedMatchesFresh(db);
  db.close();
});

test('a version 7 database keeps set rows, stud rules, and approval fields', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-v7-'));
  const db = openUnmigrated(path.join(directory, 'v7.sqlite'));
  db.exec(fs.readFileSync(new URL('./fixtures/schema-v7.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('./fixtures/triggers-v7.sql', import.meta.url), 'utf8'));
  db.exec('PRAGMA user_version = 7');
  const now = '2024-08-01T00:00:00.000Z';
  db.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES ('user-7', 'admin', 'Admin', 'administrator', 'hash', 1, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO vehicles (id, name, notes, created_at, updated_at) VALUES ('veh-7', '350Z', '', ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO parts (
      id, catalog_number, description, unit_of_measure, category, kit_kind, sealed_set_size,
      catalog_status, approval_source, created_at, updated_at
    ) VALUES ('part-7', NULL, 'Wheel stud set', 'sealed set of 5', 'wheel-stud', 'sealed_stud_set', 5, 'approved', 'owner confirmed', ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO kits (id, human_label, part_id, status, location, notes, created_at, updated_at)
     VALUES ('kit-7', 'SET-7', 'part-7', 'consumed', 'cabinet', 'one bag', ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO maintenance_rules (
      id, name, part_id, category, action, procedure_source, procedure_revision, source_type, policy_text,
      life_requirement, rule_kind, safety_critical, rule_status, illustrative_draft, created_by_user_id, created_at, updated_at
    ) VALUES (
      'rule-7', 'Stud set rule', 'part-7', 'wheel-stud', 'inspect', 'docs/research/wheel-studs.md', 'v7',
      'team policy', '', 'none required', 'sealed_stud_set', 1, 'active', 0, 'user-7', ?, ?
    )`,
    [now, now],
  );
  db.run(
    `INSERT INTO maintenance_transactions (
      id, idempotency_key, vehicle_id, rule_id, kind, status, payload_json, created_by_user_id, created_at, committed_at, committed_by_user_id
    ) VALUES ('txn-7', 'txn-7', 'veh-7', 'rule-7', 'initial_installation', 'committed', '{}', 'user-7', ?, ?, 'user-7')`,
    [now, now],
  );
  db.run(
    `INSERT INTO installations (
      id, component_id, kit_id, vehicle_id, position, installed_at, installed_by_user_id, measurements_json,
      procedure_source, procedure_revision, notes, status, maintenance_transaction_id, created_at
    ) VALUES ('inst-7', NULL, 'kit-7', 'veh-7', 'LF', ?, 'user-7', '{}', 'docs/research/wheel-studs.md', 'v7', 'set notes', 'active', 'txn-7', ?)`,
    [now, now],
  );
  const before = db.one(
    `SELECT i.position, i.kit_id, i.component_id, i.notes, i.status, r.rule_kind, r.name, p.catalog_status, p.approval_source
     FROM installations i, maintenance_rules r, parts p
     WHERE i.id = 'inst-7' AND r.id = 'rule-7' AND p.id = 'part-7'`,
  );
  migrate(db);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  const after = db.one(
    `SELECT i.position, i.kit_id, i.component_id, i.notes, i.status, r.rule_kind, r.name, p.catalog_status, p.approval_source
     FROM installations i, maintenance_rules r, parts p
     WHERE i.id = 'inst-7' AND r.id = 'rule-7' AND p.id = 'part-7'`,
  );
  assert.deepEqual(after, before);
  assertMigratedMatchesFresh(db);
  db.close();

  const rolled = openUnmigrated(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'maint-v7-fail-')), 'v7.sqlite'));
  rolled.exec(fs.readFileSync(new URL('./fixtures/schema-v7.sql', import.meta.url), 'utf8'));
  rolled.exec(fs.readFileSync(new URL('./fixtures/triggers-v7.sql', import.meta.url), 'utf8'));
  rolled.exec('PRAGMA user_version = 7');
  rolled.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES ('user-7', 'admin', 'Admin', 'administrator', 'hash', 1, ?, ?)`,
    [now, now],
  );
  rolled.run(`INSERT INTO vehicles (id, name, notes, created_at, updated_at) VALUES ('veh-7', '350Z', '', ?, ?)`, [now, now]);
  assert.throws(() => migrateForTest(rolled, { failAt: 'during_v8' }), /forced upgrade failure/);
  assert.equal(schemaVersion(rolled), '7');
  assert.equal(rolled.one(`SELECT name FROM sqlite_master WHERE name = 'top_ups'`), undefined);
  assert.equal((rolled.one(`SELECT name FROM vehicles WHERE id = 'veh-7'`) as { name: string }).name, '350Z');
  rolled.close();
});
