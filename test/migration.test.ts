import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { assessVehicle } from '../src/assessment.ts';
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

test('a version 5 database upgrades to version 6 and keeps its rows', () => {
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
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assert.equal(userVersion(db), Number(SCHEMA_VERSION));
  assert.equal((db.one(`SELECT client_request_id FROM sessions WHERE id = 'sess-5'`) as { client_request_id: string }).client_request_id, 'sess-5');
  db.close();
});

test('a fresh database reaches schema version 7', () => {
  const db = openDatabase(':memory:');
  assert.equal(schemaVersion(db), '7');
  assert.equal(userVersion(db), 7);
  assert.equal(SCHEMA_VERSION, '7');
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
  assert.equal(schemaVersion(v6), '7');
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
  assert.throws(() => migrate(db, { failAt: 'during_v7' }), /forced upgrade failure/);
  assert.equal(schemaVersion(db), '6');
  assert.equal(db.one(`SELECT name FROM sqlite_master WHERE name = 'top_ups'`), undefined);
  assert.equal((db.one(`SELECT name FROM vehicles WHERE id = 'veh-6'`) as { name: string }).name, '350Z');
  migrate(db);
  assert.equal(schemaVersion(db), '7');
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
    `SELECT id, notes, component_id, checklist_run_id, checklist_run_item_id, severity, reported_by_user_id, system_generated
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
  };
  assert.equal(failDefect.severity, 'critical');
  assert.equal(failDefect.notes, 'Safety-critical checklist item failed.');
  assert.equal(failDefect.component_id, null);
  assert.equal(failDefect.checklist_run_item_id, 'ri-run-a');
  assert.equal(failDefect.reported_by_user_id, null);
  assert.equal(failDefect.system_generated, 1);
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
  assert.throws(() => migrate(rolled, { failAt: 'during_v7' }), /forced upgrade failure/);
  assert.equal(schemaVersion(rolled), '6');
  assert.equal((rolled.one(`SELECT COUNT(*) AS c FROM checklist_runs WHERE status = 'in_progress'`) as { c: number }).c, 2);
  assert.equal(rolled.one(`SELECT name FROM sqlite_master WHERE name = 'top_ups'`), undefined);
  assert.equal(rolled.one(`SELECT name FROM sqlite_master WHERE name = 'checklist_run_events'`), undefined);
  assert.equal((rolled.one(`SELECT COUNT(*) AS c FROM defects`) as { c: number }).c, 0);
  rolled.close();
});
