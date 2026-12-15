import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { nodeIdFor } from '../src/component-tree-migrate.ts';
import { migrate, openDatabase, openReadOnly, openUnmigrated, readSchemaVersion, SchemaOptInRequired, setMigrationHooksForTest, withTransaction } from '../src/db.ts';
import { recordInstallBoundary } from '../src/measurements.ts';
import { actor, api, login, tempDb, withServer } from './helpers.ts';

const KIND = 'SAMPLE pad thickness';

function sampleLimits(extra: Record<string, unknown> = {}) {
  return {
    kind: KIND,
    newValue: 10,
    minUsableValue: 2,
    dayMaxAge: 30,
    mileMaxAge: null,
    ...extra,
  };
}

test('version 9 is refused until migrate, and a forced version 10 failure rolls back', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'colt-v9-'));
  const dbPath = path.join(directory, 'maint.sqlite');
  const db = openUnmigrated(dbPath);
  db.exec('PRAGMA journal_mode = DELETE');
  db.exec(fs.readFileSync(new URL('../src/schema-v9.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('../src/triggers.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('../src/triggers-v9.sql', import.meta.url), 'utf8'));
  db.exec('PRAGMA user_version = 9');
  db.close();
  assert.throws(() => openDatabase(dbPath), (error: unknown) => error instanceof SchemaOptInRequired);
  const probe = openReadOnly(dbPath);
  try {
    assert.equal(readSchemaVersion(probe), '9');
    assert.equal(probe.one("SELECT name FROM sqlite_master WHERE name = 'measurement_readings'"), undefined);
  } finally {
    probe.close();
  }
  const upgrading = openUnmigrated(dbPath);
  setMigrationHooksForTest({ failAt: 'during_v10' });
  try {
    assert.throws(() => migrate(upgrading), /forced upgrade failure/);
  } finally {
    setMigrationHooksForTest({});
  }
  assert.equal(readSchemaVersion(upgrading), '9');
  assert.equal(upgrading.one("SELECT name FROM sqlite_master WHERE name = 'measurement_readings'"), undefined);
  migrate(upgrading);
  assert.equal(readSchemaVersion(upgrading), '10');
  assert.equal((upgrading.one('PRAGMA user_version') as { user_version: number }).user_version, 10);
  const columns = upgrading.many('PRAGMA table_info(vehicle_nodes)') as { name: string }[];
  assert.equal(columns.some((column) => column.name === 'replace_at_miles'), true);
  assert.equal((upgrading.one('SELECT COUNT(*) AS c FROM measurement_limits') as { c: number }).c, 0);
  assert.equal((upgrading.one('SELECT COUNT(*) AS c FROM measurement_thresholds') as { c: number }).c, 0);
  assert.equal((upgrading.one('SELECT COUNT(*) AS c FROM measurement_readings') as { c: number }).c, 0);
  upgrading.close();
});

test('each new wear CHECK and trigger rolls the statement back', () => {
  const db = tempDb();
  const vehicle = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const admin = actor(db, 'admin');
  const node = nodeIdFor(vehicle, 'front-brakes.lf.pads');
  db.run(`UPDATE vehicle_nodes SET wear_type = 'measured' WHERE id = ?`, [node]);
  const now = '2020-06-01T00:00:00.000Z';
  const boundary = 'SAMPLE-boundary';
  db.run(
    `INSERT INTO vehicle_node_events (
      id, vehicle_node_id, event_type, event_seq, actor_user_id, system_generated, before_json, after_json, created_at
    ) VALUES (?, ?, 'unit_change', (SELECT COALESCE(MAX(event_seq), 0) + 1 FROM vehicle_node_events), ?, 0, NULL, '{}', ?)`,
    [boundary, node, admin.id, now],
  );
  const limit = (values: string) =>
    `INSERT INTO measurement_limits (
      id, vehicle_node_id, kind, unit, new_value, min_usable_value, day_max_age, mile_max_age, series_event_id, actor_user_id, created_at
    ) VALUES ('SAMPLE-limit', '${node}', '${KIND}', 'mm', ${values}, '${boundary}', '${admin.id}', '${now}')`;
  const cases: { name: string; sql: string }[] = [
    { name: 'replace_at_miles below zero', sql: `UPDATE vehicle_nodes SET replace_at_miles = -1 WHERE id = '${node}'` },
    { name: 'blank limit kind', sql: limit(`'bad', 10, 2, 1, NULL`).replace(`'${KIND}'`, "''") },
    { name: 'day max age zero', sql: limit('10, 2, 0, NULL') },
    { name: 'mile max age zero', sql: limit('10, 2, 1, 0') },
    { name: 'new value below minimum', sql: limit('1, 2, 1, NULL') },
    {
      name: 'red above amber',
      sql: `INSERT INTO measurement_thresholds (
        id, vehicle_node_id, kind, series_event_id, red_percent, amber_percent, actor_user_id, created_at
      ) VALUES ('SAMPLE-threshold', '${node}', '${KIND}', '${boundary}', 0.5, 0.2, '${admin.id}', '${now}')`,
    },
    {
      name: 'negative odometer',
      sql: `INSERT INTO measurement_readings (
        id, vehicle_node_id, kind, value, unit, odometer_miles, measured_at, recorded_by_user_id, seq, created_at
      ) VALUES ('SAMPLE-low-miles', '${node}', '${KIND}', 8, 'mm', -1, '${now}', '${admin.id}', 1, '${now}')`,
    },
    {
      name: 'blank reading unit',
      sql: `INSERT INTO measurement_readings (
        id, vehicle_node_id, kind, value, unit, odometer_miles, measured_at, recorded_by_user_id, seq, created_at
      ) VALUES ('SAMPLE-blank-unit', '${node}', '${KIND}', 8, ' ', 1, '${now}', '${admin.id}', 1, '${now}')`,
    },
    {
      name: 'correction without a reason',
      sql: `INSERT INTO measurement_readings (
        id, vehicle_node_id, kind, value, unit, odometer_miles, measured_at, recorded_by_user_id, seq, created_at, supersedes_reading_id, reason
      ) VALUES ('SAMPLE-no-reason', '${node}', '${KIND}', 8, 'mm', 1, '${now}', '${admin.id}', 1, '${now}', 'SAMPLE-no-reason', NULL)`,
    },
  ];
  for (const item of cases) {
    assert.throws(
      () =>
        withTransaction(db, () => {
          db.run(
            `INSERT INTO audit_records (id, actor_user_id, action, entity_type, entity_id, created_at)
             VALUES ('SAMPLE-marker', NULL, 'SAMPLE_marker', 'vehicle_node', 'SAMPLE', '${now}')`,
          );
          db.run(item.sql);
        }),
      item.name,
    );
    assert.equal((db.one(`SELECT COUNT(*) AS c FROM audit_records WHERE id = 'SAMPLE-marker'`) as { c: number }).c, 0, item.name);
    assert.equal((db.one('SELECT COUNT(*) AS c FROM measurement_limits') as { c: number }).c, 0, item.name);
    assert.equal((db.one('SELECT COUNT(*) AS c FROM measurement_readings') as { c: number }).c, 0, item.name);
    assert.equal((db.one('SELECT COUNT(*) AS c FROM measurement_thresholds') as { c: number }).c, 0, item.name);
  }
  db.run(limit('10, 2, 30, NULL').replace("'SAMPLE-limit'", "'SAMPLE-kept-limit'"));
  db.run(
    `INSERT INTO measurement_thresholds (
      id, vehicle_node_id, kind, series_event_id, red_percent, amber_percent, actor_user_id, created_at
    ) VALUES ('SAMPLE-kept-threshold', ?, ?, ?, 0.2, 0.4, ?, ?)`,
    [node, KIND, boundary, admin.id, now],
  );
  db.run(
    `INSERT INTO measurement_readings (
      id, vehicle_node_id, kind, value, unit, odometer_miles, measured_at, recorded_by_user_id, seq, created_at
    ) VALUES ('SAMPLE-kept-reading', ?, ?, 9, 'mm', 100, ?, ?, 1, ?)`,
    [node, KIND, now, admin.id, now],
  );
  const blocked = [
    `DELETE FROM measurement_limits WHERE id = 'SAMPLE-kept-limit'`,
    `UPDATE measurement_limits SET day_max_age = 2 WHERE id = 'SAMPLE-kept-limit'`,
    `DELETE FROM measurement_thresholds WHERE id = 'SAMPLE-kept-threshold'`,
    `UPDATE measurement_thresholds SET red_percent = 0.1 WHERE id = 'SAMPLE-kept-threshold'`,
    `DELETE FROM measurement_readings WHERE id = 'SAMPLE-kept-reading'`,
    `UPDATE measurement_readings SET value = 1 WHERE id = 'SAMPLE-kept-reading'`,
    `INSERT INTO measurement_readings (
      id, vehicle_node_id, kind, value, unit, odometer_miles, measured_at, recorded_by_user_id, seq, created_at
    ) VALUES ('SAMPLE-lower', '${node}', '${KIND}', 8, 'mm', 90, '${now}', '${admin.id}', 2, '${now}')`,
  ];
  for (const sql of blocked) {
    assert.throws(() => db.run(sql), /cannot be deleted|append-only|odometer is below|CHECK constraint failed/);
  }
  db.run(
    `INSERT INTO measurement_readings (
      id, vehicle_node_id, kind, value, unit, odometer_miles, measured_at, recorded_by_user_id, seq, created_at, supersedes_reading_id, reason
    ) VALUES ('SAMPLE-correction', '${node}', '${KIND}', 8, 'mm', 100, '${now}', '${admin.id}', 1, '${now}', 'SAMPLE-kept-reading', 'SAMPLE reason')`,
  );
  assert.throws(
    () =>
      db.run(
        `INSERT INTO measurement_readings (
          id, vehicle_node_id, kind, value, unit, odometer_miles, measured_at, recorded_by_user_id, seq, created_at, supersedes_reading_id, reason
        ) VALUES ('SAMPLE-correction-2', '${node}', '${KIND}', 8, 'mm', 100, '${now}', '${admin.id}', 1, '${now}', 'SAMPLE-kept-reading', 'SAMPLE reason')`,
      ),
    /UNIQUE/,
  );
  assert.equal((db.one(`SELECT value FROM measurement_readings WHERE id = 'SAMPLE-kept-reading'`) as { value: number }).value, 9);
  assert.equal((db.one(`SELECT new_value FROM measurement_limits WHERE id = 'SAMPLE-kept-limit'`) as { new_value: number }).new_value, 10);
  assert.equal((db.one(`SELECT replace_at_miles FROM vehicle_nodes WHERE id = ?`, [node]) as { replace_at_miles: number | null }).replace_at_miles, null);
  db.close();
});

test('wear readings, limits, staleness, and the measured count follow section 13', async () => {
  await withServer(async ({ db, base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const vehicle = (db.one('SELECT id FROM vehicles') as { id: string }).id;
    const pads = nodeIdFor(vehicle, 'front-brakes.lf.pads');
    const rotor = nodeIdFor(vehicle, 'front-brakes.lf.rotor');
    const brakes = nodeIdFor(vehicle, 'front-brakes.lf');
    db.run(`UPDATE vehicle_nodes SET wear_type = 'measured' WHERE id IN (?, ?)`, [pads, rotor]);

    const unsigned = await fetch(`${base}/api/cars/${vehicle}/measurements/pit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    assert.equal(unsigned.status, 401);
    assert.equal((db.one('SELECT COUNT(*) AS c FROM measurement_readings') as { c: number }).c, 0);

    const crewUnit = await api(base, crewToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-unit`, {
      kind: KIND,
      unit: 'mm',
    });
    assert.equal(crewUnit.status, 403);
    const crewAudit = await api(base, adminToken, 'GET', '/api/audit-records');
    assert.equal(
      crewAudit.body.auditRecords.some(
        (row: { action: string; entityId: string }) => row.action === 'measurement_unit_rejected' && row.entityId === pads,
      ),
      true,
    );
    assert.equal((db.one('SELECT COUNT(*) AS c FROM measurement_limits') as { c: number }).c, 0);

    const unit = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-unit`, {
      kind: KIND,
      unit: 'mm',
      recordedByUserId: 'someone-else',
    });
    assert.equal(unit.status, 201);
    const limits = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-limits`, sampleLimits());
    assert.equal(limits.status, 201);
    const backwards = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-thresholds`, {
      kind: KIND,
      redPercent: 0.5,
      amberPercent: 0.2,
    });
    assert.equal(backwards.status, 400);
    assert.equal((db.one('SELECT COUNT(*) AS c FROM measurement_thresholds') as { c: number }).c, 0);
    const ordered = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-thresholds`, {
      kind: KIND,
      redPercent: 0.2,
      amberPercent: 0.5,
    });
    assert.equal(ordered.status, 201);

    const reading = (miles: number, value: number) =>
      api(base, crewToken, 'POST', `/api/cars/${vehicle}/measurements/pit`, {
        idempotencyKey: `SAMPLE-${miles}-${value}`,
        odometerMiles: miles,
        readings: [{ nodeId: pads, kind: KIND, value, unit: 'mm', userId: 'nope' }],
      });
    const first = await reading(100, 9);
    assert.equal(first.status, 201);
    assert.equal(first.body.readings[0].recordedByUserId, actor(db, 'crew').id);
    const replay = await reading(100, 9);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.readings[0].id, first.body.readings[0].id);
    const conflict = await api(base, crewToken, 'POST', `/api/cars/${vehicle}/measurements/pit`, {
      idempotencyKey: 'SAMPLE-100-9',
      odometerMiles: 100,
      readings: [{ nodeId: pads, kind: KIND, value: 8, unit: 'mm' }],
    });
    assert.equal(conflict.status, 409);
    assert.equal((db.one('SELECT COUNT(*) AS c FROM measurement_readings') as { c: number }).c, 1);

    const low = await reading(90, 8);
    assert.equal(low.status, 409);
    const rejected = await api(base, adminToken, 'GET', '/api/audit-records');
    assert.equal(
      rejected.body.auditRecords.some((row: { action: string }) => row.action === 'measurement_reading_rejected'),
      true,
    );
    assert.equal((db.one('SELECT COUNT(*) AS c FROM measurement_readings') as { c: number }).c, 1);

    let tree = await api(base, crewToken, 'GET', `/api/cars/${vehicle}/components/${pads}`);
    assert.equal(tree.body.node.wear.word, 'no_data');
    assert.equal(tree.body.node.wear.label, 'collecting data');
    assert.equal(tree.body.node.ownStatus, 'no_data');
    assert.notEqual(tree.body.node.ownStatus, 'ok');

    const second = await reading(200, 8);
    assert.equal(second.status, 201);
    tree = await api(base, crewToken, 'GET', `/api/cars/${vehicle}/components/${pads}`);
    assert.equal(tree.body.node.wear.word, 'ok');
    assert.equal(tree.body.node.ownStatus, 'ok');
    assert.equal(tree.body.node.measuredCount.m, 1);
    assert.equal(tree.body.node.measuredCount.n, 1);
    assert.ok(tree.body.node.wear.percent > 0.5);
    assert.equal(tree.body.node.wear.milesLeft > 0, true);

    const staleMiles = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-limits`, sampleLimits({ mileMaxAge: 10 }));
    assert.equal(staleMiles.status, 201);
    await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${rotor}/measurement-unit`, { kind: KIND, unit: 'mm' });
    await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${rotor}/measurement-limits`, sampleLimits({ mileMaxAge: 1000 }));
    await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${rotor}/measurement-thresholds`, {
      kind: KIND,
      redPercent: 0.2,
      amberPercent: 0.5,
    });
    const rotorReading = await api(base, crewToken, 'POST', `/api/cars/${vehicle}/measurements/pit`, {
      idempotencyKey: 'SAMPLE-rotor-a',
      odometerMiles: 200,
      readings: [{ nodeId: rotor, kind: KIND, value: 9, unit: 'mm' }],
    });
    assert.equal(rotorReading.status, 201);
    const rotorLater = await api(base, crewToken, 'POST', `/api/cars/${vehicle}/measurements/pit`, {
      idempotencyKey: 'SAMPLE-rotor-b',
      odometerMiles: 400,
      readings: [{ nodeId: rotor, kind: KIND, value: 1, unit: 'mm' }],
    });
    assert.equal(rotorLater.status, 201);
    tree = await api(base, crewToken, 'GET', `/api/cars/${vehicle}/components/${pads}`);
    assert.equal(tree.body.node.wear.label, 'stale');
    assert.equal(tree.body.node.wear.word, 'no_data');
    assert.notEqual(tree.body.node.ownStatus, 'ok');
    const parent = await api(base, crewToken, 'GET', `/api/cars/${vehicle}/components/${brakes}`);
    assert.equal(parent.body.node.rollup, 'needs_action');
    assert.equal(parent.body.node.measuredCount.m, 2);
    assert.equal(parent.body.node.measuredCount.n, 1);
    assert.ok(parent.body.node.measuredAverage < 0.2);
    const adminId = actor(db, 'admin').id;
    const stamped = new Date().toISOString();
    db.run(
      `INSERT INTO measurement_readings (
        id, vehicle_node_id, kind, value, unit, odometer_miles, measured_at, recorded_by_user_id, seq, created_at
      ) VALUES (
        'SAMPLE-stale-breach', ?, ?, 1, 'mm', 400, '2000-01-01T00:00:00.000Z', ?,
        (SELECT COALESCE(MAX(seq), 0) + 1 FROM measurement_readings WHERE vehicle_node_id = ?), ?
      )`,
      [pads, KIND, adminId, pads, stamped],
    );
    tree = await api(base, crewToken, 'GET', `/api/cars/${vehicle}/components/${pads}`);
    assert.equal(tree.body.node.wear.word, 'needs_action');
    assert.equal(tree.body.node.wear.label, null);

    const corrected = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurements/${second.body.readings[0].id}/corrections`, {
      value: 1,
      unit: 'mm',
      odometerMiles: 400,
      reason: 'SAMPLE mistype',
      recordedByUserId: 'someone-else',
    });
    assert.equal(corrected.status, 201);
    assert.notEqual(corrected.body.reading.recordedByUserId, 'someone-else');
    tree = await api(base, crewToken, 'GET', `/api/cars/${vehicle}/components/${pads}`);
    assert.equal(tree.body.node.wear.word, 'needs_action');
    const history = await api(base, crewToken, 'GET', `/api/cars/${vehicle}/components/${pads}/measurements`);
    assert.equal(history.body.readings.filter((row: { superseded: boolean }) => row.superseded).length, 1);
    const crewCorrect = await api(base, crewToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurements/${second.body.readings[0].id}/corrections`, {
      value: 8,
      unit: 'mm',
      odometerMiles: 200,
      reason: 'SAMPLE crew',
    });
    assert.equal(crewCorrect.status, 403);

    recordInstallBoundary(db, actor(db, 'admin').id, vehicle, 'front-brakes.lf.pads', null);
    const carried = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-limits/carry-over`, {});
    assert.equal(carried.status, 201);
    assert.deepEqual(carried.body.carry.kinds, [KIND]);
    const carriedAgain = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-limits/carry-over`, {});
    assert.equal(carriedAgain.status, 409);
    assert.match(String(carriedAgain.body.message), /already has limits/);
    const again = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-unit`, { kind: KIND, unit: 'in' });
    assert.equal(again.status, 201);
    const refusedCarry = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${pads}/measurement-limits/carry-over`, {});
    assert.equal(refusedCarry.status, 409);
    assert.equal(
      (db.one(`SELECT COUNT(*) AS c FROM audit_records WHERE action = 'measurement_limits_carried_over'`) as { c: number }).c,
      1,
    );
  });
});
