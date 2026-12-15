import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { disasterRestore, exportSnapshot } from '../src/backup.ts';
import { seedUsersAndVehicle } from '../src/auth.ts';
import { seedComponentCategories } from '../src/categories.ts';
import { nodeIdFor, seedVehicleTree } from '../src/component-tree-migrate.ts';
import { createVehicleNode } from '../src/component-tree.ts';
import { linkPartCategory } from '../src/component-work.ts';
import {
  migrate,
  openDatabase,
  openReadOnly,
  openUnmigrated,
  readSchemaVersion,
  SCHEMA_VERSION,
  setMigrationHooksForTest,
  type Store,
} from '../src/db.ts';
import { openSqlite } from '../src/data/sqlite-store.ts';
import { approveCatalogItem, createPart, recordStockMovement } from '../src/inventory.ts';
import { createLooseComponent } from '../src/component-work.ts';
import { commitTransaction, createDraftTransaction, createRule } from '../src/maintenance.ts';
import { parsePitBody, setMeasurementUnit } from '../src/measurements.ts';
import { seedProvenance } from '../src/provenance.ts';
import { actor, api, login, studFixture, studPayload, tempDb, withServer } from './helpers.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KIND_A = 'SAMPLE pad thickness';
const KIND_B = 'SAMPLE rotor thickness';

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function normalizeSql(sql: string | null): string {
  return (sql ?? '').replace(/"/g, '').replace(/\s+/g, ' ').replace(/\s+([),])/g, '$1').trim();
}

function schemaSignature(db: Store): string[] {
  return (db.many(
    `SELECT name, type, sql FROM sqlite_master
     WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
     ORDER BY type, name`,
  ) as { name: string; type: string; sql: string }[]).map((row) => `${row.type} ${row.name} ${normalizeSql(row.sql)}`);
}

function buildPopulatedV9(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'colt-v9-populated-'));
  const dbPath = path.join(directory, 'maint.sqlite');
  const db = openUnmigrated(dbPath);
  db.exec('PRAGMA journal_mode = DELETE');
  db.exec(fs.readFileSync(new URL('../src/schema-v9.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('../src/triggers.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('../src/triggers-v9.sql', import.meta.url), 'utf8'));
  db.exec('PRAGMA user_version = 9');
  seedUsersAndVehicle(db);
  seedComponentCategories(db);
  seedProvenance(db);
  seedVehicleTree(db, (db.one('SELECT id FROM vehicles') as { id: string }).id);
  const vehicle = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const admin = (db.one(`SELECT id FROM users WHERE username = 'admin'`) as { id: string }).id;
  const now = '2020-04-01T00:00:00.000Z';
  db.run(
    `INSERT INTO parts (
      id, catalog_number, description, unit_of_measure, category, kit_kind, sealed_set_size, created_at, updated_at
    ) VALUES ('SAMPLE-v9-part', 'SAMPLE-V9', 'SAMPLE part', 'each', '', 'none', NULL, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO components (id, part_id, status, physical_mark, notes, created_at, updated_at)
     VALUES ('SAMPLE-v9-component', 'SAMPLE-v9-part', 'installed', '', '', ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO maintenance_transactions (
      id, idempotency_key, vehicle_id, kind, status, payload_json, created_by_user_id, created_at, committed_at, committed_by_user_id
    ) VALUES ('SAMPLE-v9-txn', 'SAMPLE-v9-txn', ?, 'initial_installation', 'committed', '{}', ?, ?, ?, ?)`,
    [vehicle, admin, now, now, admin],
  );
  db.run(
    `INSERT INTO installations (
      id, component_id, vehicle_id, position, installed_at, installed_by_user_id, measurements_json,
      notes, status, maintenance_transaction_id, created_at, vehicle_node_id, legacy_position
    ) VALUES ('SAMPLE-v9-inst', 'SAMPLE-v9-component', ?, 'front-brakes.lf.pads', ?, ?, '{}', '', 'active', 'SAMPLE-v9-txn', ?, ?, 0)`,
    [vehicle, now, admin, now, nodeIdFor(vehicle, 'front-brakes.lf.pads')],
  );
  db.close();
  return dbPath;
}

test('a populated version 9 file migrates through the CLI with no foreign-key gaps', () => {
  const dbPath = buildPopulatedV9();
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/migrate-cli.ts'], {
    cwd: repoRoot,
    env: { ...process.env, DB_PATH: dbPath, NODE_ENV: 'test' },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr);
  const db = openDatabase(dbPath);
  const fresh = openDatabase(':memory:');
  try {
    const foreignKeys = db.many('PRAGMA foreign_key_check');
    assert.equal(foreignKeys.length, 0);
    assert.deepEqual(schemaSignature(db), schemaSignature(fresh));
    assert.equal(readSchemaVersion(db), SCHEMA_VERSION);
    const vehicle = (db.one('SELECT id FROM vehicles') as { id: string }).id;
    const admin = actor(db, 'admin');
    const created = createVehicleNode(db, admin, vehicle, {
      stableKey: 'SAMPLE-added.l',
      kind: 'slot',
      displayName: 'SAMPLE added',
      position: 'L',
      parentId: null,
      categoryId: null,
    });
    assert.equal(created.created, true);
    const pads = nodeIdFor(vehicle, 'front-brakes.lf.pads');
    const unit = setMeasurementUnit(db, admin, vehicle, pads, { kind: KIND_A, unit: 'mm' });
    assert.equal(unit.created, true);
    const { rule, kit } = studFixture(db, 'v9');
    const draft = createDraftTransaction(db, admin, {
      idempotencyKey: 'SAMPLE-v9-install',
      vehicleId: vehicle,
      ruleId: rule.id,
      kind: 'initial_installation',
      payload: studPayload(kit, admin.id),
    });
    commitTransaction(db, admin, draft.id);
    assert.equal(
      (db.one(
        `SELECT COUNT(*) AS c FROM vehicle_node_events WHERE event_type = 'install' AND vehicle_node_id = ?`,
        [nodeIdFor(vehicle, 'front-hub.lf.stud-set')],
      ) as { c: number }).c > 0,
      true,
    );
    assert.equal(db.many('PRAGMA foreign_key_check').length, 0);
  } finally {
    db.close();
    fresh.close();
  }
});

test('migrate refuses an injected foreign-key violation and leaves the source unchanged', () => {
  const dbPath = buildPopulatedV9();
  const before = sha256(dbPath);
  const db = openUnmigrated(dbPath);
  setMigrationHooksForTest({ injectDanglingForeignKey: true });
  try {
    assert.throws(() => migrate(db), /foreign_key_check returned/);
  } finally {
    setMigrationHooksForTest({});
    db.close();
  }
  assert.equal(sha256(dbPath), before);
  const probe = openReadOnly(dbPath);
  try {
    assert.equal(readSchemaVersion(probe), '9');
  } finally {
    probe.close();
  }
});

test('two kinds stay usable and the lowest percent does not hide a worse kind', async () => {
  await withServer(async ({ db, base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const vehicle = (db.one('SELECT id FROM vehicles') as { id: string }).id;
    const pads = nodeIdFor(vehicle, 'front-brakes.lf.pads');
    await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/wear-type`, { wearType: 'measured' });
    const first = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-unit`, { kind: KIND_A, unit: 'mm' });
    const second = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-unit`, { kind: KIND_B, unit: 'mm' });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(first.body.limit.seriesEventId, second.body.limit.seriesEventId);
    const limits = {
      newValue: 10,
      minUsableValue: 2,
      dayMaxAge: 30,
      mileMaxAge: null,
    };
    assert.equal((await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-limits`, { kind: KIND_A, ...limits })).status, 201);
    assert.equal((await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-limits`, { kind: KIND_B, ...limits })).status, 201);
    assert.equal((await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-thresholds`, { kind: KIND_A, redPercent: 0.2, amberPercent: 0.5 })).status, 201);
    assert.equal((await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-thresholds`, { kind: KIND_B, redPercent: 0.2, amberPercent: 0.5 })).status, 201);
    const pit = await api(base, crewToken, 'POST', `/api/cars/${vehicle}/measurements/pit`, {
      idempotencyKey: 'SAMPLE-two-kinds',
      odometerMiles: 100,
      readings: [
        { nodeId: pads, kind: KIND_A, value: 8, unit: 'mm' },
        { nodeId: pads, kind: KIND_B, value: 8, unit: 'mm' },
      ],
    });
    assert.equal(pit.status, 201);
    const later = await api(base, crewToken, 'POST', `/api/cars/${vehicle}/measurements/pit`, {
      idempotencyKey: 'SAMPLE-two-kinds-later',
      odometerMiles: 200,
      readings: [
        { nodeId: pads, kind: KIND_A, value: 8, unit: 'mm' },
        { nodeId: pads, kind: KIND_B, value: 4, unit: 'mm' },
      ],
    });
    assert.equal(later.status, 201);
    const node = await api(base, crewToken, 'GET', `/api/cars/${vehicle}/components/${pads}`);
    assert.equal(node.body.node.wear.word, 'watch');
    assert.equal(node.body.node.wear.percent, 0.25);
    const onRed = await api(base, crewToken, 'POST', `/api/cars/${vehicle}/measurements/pit`, {
      idempotencyKey: 'SAMPLE-on-red',
      odometerMiles: 220,
      readings: [
        { nodeId: pads, kind: KIND_A, value: 3.6, unit: 'mm' },
        { nodeId: pads, kind: KIND_B, value: 3.6, unit: 'mm' },
      ],
    });
    assert.equal(onRed.status, 201);
    const redNode = await api(base, crewToken, 'GET', `/api/cars/${vehicle}/components/${pads}`);
    assert.equal(redNode.body.node.wear.percent, 0.2);
    assert.equal(redNode.body.node.wear.word, 'needs_action');
    assert.equal(node.body.node.wear.includeInAverage, true);
    const changed = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-unit`, { kind: KIND_A, unit: 'in' });
    assert.equal(changed.status, 201);
    assert.notEqual(changed.body.limit.seriesEventId, second.body.limit.seriesEventId);
    const still = await api(base, crewToken, 'POST', `/api/cars/${vehicle}/measurements/pit`, {
      idempotencyKey: 'SAMPLE-kind-b-still',
      odometerMiles: 230,
      readings: [{ nodeId: pads, kind: KIND_B, value: 4, unit: 'mm' }],
    });
    assert.equal(still.status, 201);
  });
});

test('wear type is an audited administrator change and a same value writes nothing', async () => {
  await withServer(async ({ db, base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const vehicle = (db.one('SELECT id FROM vehicles') as { id: string }).id;
    const pads = nodeIdFor(vehicle, 'front-brakes.lf.pads');
    const unsigned = await fetch(`${base}/api/cars/${vehicle}/components/${pads}/wear-type`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    assert.equal(unsigned.status, 401);
    const crew = await api(base, crewToken, 'POST', `/api/cars/${vehicle}/components/${pads}/wear-type`, { wearType: 'measured' });
    assert.equal(crew.status, 403);
    const set = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/wear-type`, { wearType: 'measured' });
    assert.equal(set.status, 200);
    assert.equal(set.body.node.wearType, 'measured');
    const again = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/wear-type`, { wearType: 'measured' });
    assert.equal(again.status, 200);
    assert.equal((db.one(`SELECT COUNT(*) AS c FROM vehicle_node_events WHERE event_type = 'wear_type' AND vehicle_node_id = ?`, [pads]) as { c: number }).c, 1);
    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    const row = audit.body.auditRecords.find((record: { action: string; entityId: string }) => record.action === 'node_wear_type_changed' && record.entityId === pads);
    assert.equal(JSON.parse(row.beforeJson).wearType, 'unset');
    assert.equal(JSON.parse(row.afterJson).wearType, 'measured');
  });
});

test('reading guards, thresholds, caps, corrections, and carry-over refuse bad input', async () => {
  await withServer(async ({ db, base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const vehicle = (db.one('SELECT id FROM vehicles') as { id: string }).id;
    const pads = nodeIdFor(vehicle, 'front-brakes.lf.pads');
    await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/wear-type`, { wearType: 'measured' });
    const missing = await api(base, crewToken, 'POST', `/api/cars/${vehicle}/measurements/pit`, {
      idempotencyKey: 'SAMPLE-no-unit',
      odometerMiles: 10,
      readings: [{ nodeId: pads, kind: KIND_A, value: 8, unit: 'mm' }],
    });
    assert.equal(missing.status, 409);
    assert.equal((db.one('SELECT COUNT(*) AS c FROM measurement_readings') as { c: number }).c, 0);
    await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-unit`, { kind: KIND_A, unit: 'mm' });
    await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-limits`, {
      kind: KIND_A, newValue: 10, minUsableValue: 2, dayMaxAge: 30, mileMaxAge: null,
    });
    const mismatch = await api(base, crewToken, 'POST', `/api/cars/${vehicle}/measurements/pit`, {
      idempotencyKey: 'SAMPLE-bad-unit',
      odometerMiles: 10,
      readings: [{ nodeId: pads, kind: KIND_A, value: 8, unit: 'in' }],
    });
    assert.equal(mismatch.status, 409);
    assert.equal((db.one('SELECT COUNT(*) AS c FROM measurement_readings') as { c: number }).c, 0);
    assert.throws(() => parsePitBody({ idempotencyKey: 'SAMPLE', odometerMiles: Number.POSITIVE_INFINITY, readings: [{ nodeId: pads, kind: KIND_A, value: 1, unit: 'mm' }] }), /finite/);
    assert.equal((await api(base, crewToken, 'POST', `/api/cars/${vehicle}/measurements/pit`, {
      idempotencyKey: 'SAMPLE-huge', odometerMiles: 1_000_001, readings: [{ nodeId: pads, kind: KIND_A, value: 8, unit: 'mm' }],
    })).status, 400);
    assert.match(String((await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-limits`, {
      kind: KIND_A, newValue: 1, minUsableValue: 2, dayMaxAge: 30, mileMaxAge: null,
    })).body.message), /newValue cannot be below/);
    assert.match(String((await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-limits`, {
      kind: KIND_A, newValue: 10, minUsableValue: 2, dayMaxAge: 0, mileMaxAge: null,
    })).body.message), /dayMaxAge/);
    assert.match(String((await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-thresholds`, {
      kind: KIND_A, redPercent: 0.5, amberPercent: 0.2,
    })).body.message), /cannot be above/);
    assert.equal((await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-thresholds`, {
      kind: KIND_A, redPercent: 1.2, amberPercent: null,
    })).status, 400);
    for (const miles of [100, 200, 300]) {
      assert.equal((await api(base, crewToken, 'POST', `/api/cars/${vehicle}/measurements/pit`, {
        idempotencyKey: `SAMPLE-seq-${miles}`,
        odometerMiles: miles,
        readings: [{ nodeId: pads, kind: KIND_A, value: miles === 200 ? 12 : 8, unit: 'mm' }],
      })).status, 201);
    }
    const rows = db.many(`SELECT id, seq, odometer_miles FROM measurement_readings WHERE vehicle_node_id = ? ORDER BY seq`, [pads]) as { id: string; seq: number; odometer_miles: number }[];
    const middle = rows[1];
    const low = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurements/${rows[0].id}/corrections`, {
      value: 8, unit: 'mm', odometerMiles: 50, reason: 'SAMPLE earlier point',
    });
    assert.equal(low.status, 201);
    const outside = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurements/${middle.id}/corrections`, {
      value: 8, unit: 'mm', odometerMiles: 40, reason: 'SAMPLE too low',
    });
    assert.equal(outside.status, 409);
    const wrongKind = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurements/${middle.id}/corrections`, {
      value: 8, unit: 'mm', odometerMiles: 200, reason: 'SAMPLE kind', kind: KIND_B,
    });
    assert.equal(wrongKind.status, 400);
    const again = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurements/${rows[0].id}/corrections`, {
      value: 8, unit: 'mm', odometerMiles: 50, reason: 'SAMPLE twice',
    });
    assert.equal(again.status, 409);
    assert.match(String(again.body.message), /already superseded/);
    const seen = await api(base, crewToken, 'GET', `/api/cars/${vehicle}/components/${pads}`);
    assert.equal(seen.body.node.wear.percent <= 1, true);
    assert.equal(seen.body.node.wear.percent >= 0, true);
    const noPrior = nodeIdFor(vehicle, 'front-brakes.lf.rotor');
    await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${noPrior}/measurement-unit`, { kind: KIND_A, unit: 'mm' });
    const carry = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${noPrior}/measurement-limits/carry-over`, {});
    assert.equal(carry.status, 409);
    assert.match(String(carry.body.message), /unit change/);
  });
});

test('anonymous measurement routes reject before the body, and export order follows rowid', async () => {
  await withServer(async ({ db, base }) => {
    const vehicle = (db.one('SELECT id FROM vehicles') as { id: string }).id;
    const pads = nodeIdFor(vehicle, 'front-brakes.lf.pads');
    const huge = 'x'.repeat(1_000_001);
    for (const pathname of [`/api/cars/${vehicle}/measurements/pit`, `/api/cars/${vehicle}/measurements/check`]) {
      const response = await fetch(`${base}${pathname}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: huge });
      assert.equal(response.status, 401, pathname);
    }
    const listed = await fetch(`${base}/api/cars/${vehicle}/components/${pads}/measurements`);
    assert.equal(listed.status, 401);
    for (const pathname of [
      `/api/cars/${vehicle}/components/${pads}/measurement-unit`,
      `/api/cars/${vehicle}/components/${pads}/measurement-limits`,
      `/api/cars/${vehicle}/components/${pads}/measurement-thresholds`,
      `/api/cars/${vehicle}/components/${pads}/measurement-limits/carry-over`,
      `/api/cars/${vehicle}/components/${pads}/measurements/missing/corrections`,
    ]) {
      const response = await fetch(`${base}${pathname}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
      const body = await response.json() as { error: string };
      assert.equal(response.status, 401, pathname);
      assert.equal(body.error, 'unauthorized', pathname);
    }
    const admin = actor(db, 'admin');
    db.exec('PRAGMA reverse_unordered_selects = ON');
    const node = nodeIdFor(vehicle, 'front-brakes.lf.caliper');
    const boundary = 'SAMPLE-order-boundary';
    const now = '2020-05-01T00:00:00.000Z';
    db.run(
      `INSERT INTO vehicle_node_events (
        id, vehicle_node_id, event_type, event_seq, actor_user_id, system_generated, before_json, after_json, created_at
      ) VALUES (?, ?, 'unit_change', (SELECT COALESCE(MAX(event_seq), 0) + 1 FROM vehicle_node_events), ?, 0, NULL, '{}', ?)`,
      [boundary, node, admin.id, now],
    );
    db.run(
      `INSERT INTO measurement_limits (
        id, vehicle_node_id, kind, unit, new_value, min_usable_value, day_max_age, mile_max_age, series_event_id, actor_user_id, created_at
      ) VALUES ('SAMPLE-order-b', ?, ?, 'mm', NULL, NULL, NULL, NULL, ?, ?, ?),
               ('SAMPLE-order-a', ?, ?, 'mm', NULL, NULL, NULL, NULL, ?, ?, ?)`,
      [node, KIND_B, boundary, admin.id, now, node, KIND_A, boundary, admin.id, now],
    );
    const snapshot = exportSnapshot(db);
    const ordered = (db.many(`SELECT id FROM measurement_limits WHERE vehicle_node_id = ? ORDER BY rowid`, [node]) as { id: string }[]).map((row) => row.id);
    assert.deepEqual(snapshot.tables.measurement_limits.filter((row) => row.vehicle_node_id === node).map((row) => row.id), ordered);
    assert.deepEqual(snapshot.tables.users.map((row) => row.id), (db.many('SELECT id FROM users ORDER BY rowid') as { id: string }[]).map((row) => row.id));
  });
});

test('every connection turns recursive triggers on, so replace cannot rewrite history', () => {
  const paths = [
    openDatabase(':memory:'),
    openUnmigrated(':memory:'),
  ];
  for (const db of paths) {
    assert.equal((db.one('PRAGMA recursive_triggers') as { recursive_triggers: number }).recursive_triggers, 1);
    db.close();
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'colt-recursive-'));
  const dbPath = path.join(directory, 'maint.sqlite');
  const created = openDatabase(dbPath);
  created.close();
  const read = openReadOnly(dbPath);
  assert.equal((read.one('PRAGMA recursive_triggers') as { recursive_triggers: number }).recursive_triggers, 1);
  read.close();
  const direct = openSqlite(dbPath);
  assert.equal((direct.one('PRAGMA recursive_triggers') as { recursive_triggers: number }).recursive_triggers, 1);
  direct.close();
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicle = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const node = nodeIdFor(vehicle, 'front-brakes.lf.pads');
  const now = '2020-06-01T00:00:00.000Z';
  const boundary = 'SAMPLE-recursive-boundary';
  db.run(
    `INSERT INTO vehicle_node_events (
      id, vehicle_node_id, event_type, event_seq, actor_user_id, system_generated, before_json, after_json, created_at
    ) VALUES (?, ?, 'unit_change', (SELECT COALESCE(MAX(event_seq), 0) + 1 FROM vehicle_node_events), ?, 0, NULL, ?, ?)`,
    [boundary, node, admin.id, JSON.stringify({ kind: KIND_A, unit: 'mm' }), now],
  );
  db.run(
    `INSERT INTO measurement_limits (
      id, vehicle_node_id, kind, unit, new_value, min_usable_value, day_max_age, mile_max_age, series_event_id, actor_user_id, created_at
    ) VALUES ('SAMPLE-recursive-limit', ?, ?, 'mm', 10, 2, 30, NULL, ?, ?, ?)`,
    [node, KIND_A, boundary, admin.id, now],
  );
  db.run(
    `INSERT INTO measurement_thresholds (
      id, vehicle_node_id, kind, series_event_id, red_percent, amber_percent, actor_user_id, created_at
    ) VALUES ('SAMPLE-recursive-threshold', ?, ?, ?, 0.2, 0.5, ?, ?)`,
    [node, KIND_A, boundary, admin.id, now],
  );
  db.run(
    `INSERT INTO measurement_readings (
      id, vehicle_node_id, kind, value, unit, odometer_miles, measured_at, recorded_by_user_id, seq, created_at
    ) VALUES ('SAMPLE-recursive-reading', ?, ?, 8, 'mm', 10, ?, ?, 1, ?)`,
    [node, KIND_A, now, admin.id, now],
  );
  const auditId = (db.one(`SELECT id FROM audit_records LIMIT 1`) as { id: string }).id;
  for (const sql of [
    `INSERT OR REPLACE INTO measurement_readings (
      id, vehicle_node_id, kind, value, unit, odometer_miles, measured_at, recorded_by_user_id, seq, created_at
    ) VALUES ('SAMPLE-recursive-reading', '${node}', '${KIND_A}', 1, 'mm', 10, '${now}', '${admin.id}', 1, '${now}')`,
    `INSERT OR REPLACE INTO measurement_limits (
      id, vehicle_node_id, kind, unit, new_value, min_usable_value, day_max_age, mile_max_age, series_event_id, actor_user_id, created_at
    ) VALUES ('SAMPLE-recursive-limit', '${node}', '${KIND_A}', 'mm', 1, 0, 1, NULL, '${boundary}', '${admin.id}', '${now}')`,
    `INSERT OR REPLACE INTO measurement_thresholds (
      id, vehicle_node_id, kind, series_event_id, red_percent, amber_percent, actor_user_id, created_at
    ) VALUES ('SAMPLE-recursive-threshold', '${node}', '${KIND_A}', '${boundary}', 0, 1, '${admin.id}', '${now}')`,
    `INSERT OR REPLACE INTO audit_records (id, actor_user_id, action, entity_type, entity_id, created_at)
     VALUES ('${auditId}', NULL, 'SAMPLE_replaced', 'vehicle_node', 'SAMPLE', '${now}')`,
  ]) {
    assert.throws(() => db.run(sql), /cannot be deleted|append-only/);
  }
  assert.equal((db.one(`SELECT value FROM measurement_readings WHERE id = 'SAMPLE-recursive-reading'`) as { value: number }).value, 8);
  db.close();
});

test('a version 9 snapshot restores as version 9 and then migrates', () => {
  const source = buildPopulatedV9();
  const db = openReadOnly(source);
  let snapshot;
  try {
    snapshot = exportSnapshot(db);
  } finally {
    db.close();
  }
  assert.equal(snapshot.schemaVersion, '9');
  assert.equal(snapshot.tables.measurement_readings, undefined);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'colt-v9-restore-'));
  const target = path.join(directory, 'restored.sqlite');
  disasterRestore(target, snapshot);
  const restored = openReadOnly(target);
  try {
    assert.equal(readSchemaVersion(restored), '9');
    assert.equal(restored.one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'measurement_readings'"), undefined);
    assert.equal((restored.one(`SELECT COUNT(*) AS c FROM vehicle_nodes`) as { c: number }).c > 0, true);
  } finally {
    restored.close();
  }
  const migrated = openUnmigrated(target);
  migrate(migrated);
  assert.equal(readSchemaVersion(migrated), '10');
  assert.equal(migrated.many('PRAGMA foreign_key_check').length, 0);
  migrated.close();
});

test('both install paths write an install boundary', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicle = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const stud = nodeIdFor(vehicle, 'front-hub.lf.stud-set');
  const beforeStud = (db.one(`SELECT COUNT(*) AS c FROM vehicle_node_events WHERE event_type = 'install' AND vehicle_node_id = ?`, [stud]) as { c: number }).c;
  const { rule, kit } = studFixture(db, 'boundary');
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'SAMPLE-stud-boundary',
    vehicleId: vehicle,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, admin.id),
  });
  commitTransaction(db, admin, draft.id);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM vehicle_node_events WHERE event_type = 'install' AND vehicle_node_id = ?`, [stud]) as { c: number }).c, beforeStud + 1);

  const part = createPart(db, admin, {
    catalogNumber: 'SAMPLE-PAD',
    description: 'SAMPLE pad',
    unitOfMeasure: 'each',
    category: '',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });
  linkPartCategory(db, admin, part.id, { categoryId: 'brake-pads' });
  approveCatalogItem(db, admin, part.id, 'SAMPLE approval. Not a specification.');
  recordStockMovement(db, admin, {
    partId: part.id,
    movementType: 'receive',
    quantityDelta: 1,
    notes: '',
    authorizedNegativeException: false,
    exceptionReason: '',
  });
  const component = createLooseComponent(db, admin, { partId: part.id, physicalMark: 'SAMPLE', notes: '' });
  const padRule = createRule(db, admin, {
    name: 'SAMPLE pads',
    partId: part.id,
    category: 'brake-pads',
    action: 'replace',
    lapInterval: null,
    engineHourInterval: null,
    calendarIntervalDays: null,
    warningThresholdLaps: null,
    warningThresholdHours: null,
    warningThresholdDays: null,
    criticalThresholdLaps: null,
    criticalThresholdHours: null,
    criticalThresholdDays: null,
    requiredMeasurements: [],
    requiredSignoffs: ['work_completed'],
    procedureSource: 'SAMPLE only. Not a specification.',
    procedureRevision: 'SAMPLE',
    sourceType: 'team policy',
    policyText: '',
    lifeRequirement: 'not stated',
    ruleKind: 'vehicle',
    safetyCritical: false,
    ruleStatus: 'active',
    illustrativeDraft: false,
  });
  const pads = nodeIdFor(vehicle, 'front-brakes.lf.pads');
  const beforePads = (db.one(`SELECT COUNT(*) AS c FROM vehicle_node_events WHERE event_type = 'install' AND vehicle_node_id = ?`, [pads]) as { c: number }).c;
  const generic = createDraftTransaction(db, admin, {
    idempotencyKey: 'SAMPLE-pad-boundary',
    vehicleId: vehicle,
    ruleId: padRule.id,
    kind: 'initial_installation',
    payload: {
      partId: part.id,
      componentId: component.id,
      position: 'front-brakes.lf.pads',
      quantity: 1,
      performedAt: new Date().toISOString(),
      measurements: {},
      signoffs: ['work_completed'],
      technicianUserId: admin.id,
      notes: '',
    },
  });
  commitTransaction(db, admin, generic.id);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM vehicle_node_events WHERE event_type = 'install' AND vehicle_node_id = ?`, [pads]) as { c: number }).c, beforePads + 1);
  db.close();
});
