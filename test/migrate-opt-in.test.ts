import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { exportSnapshot, disasterRestore, checksumTables } from '../src/backup.ts';
import { INSTALL_POSITION_MAP, nodeIdFor } from '../src/component-tree-migrate.ts';
import { changeNodeKind, createVehicleNode } from '../src/component-tree.ts';
import { migrate, openDatabase, openReadOnly, openUnmigrated, readSchemaVersion, SchemaOptInRequired, type Store } from '../src/db.ts';
import { AppError } from '../src/errors.ts';
import { copyDatabaseBeforeMigrate, runDryRun } from '../src/migrate-cli.ts';
import { actor, api, login, withServer } from './helpers.ts';
import { seedUsersAndVehicle } from '../src/auth.ts';
import { seedComponentCategories } from '../src/categories.ts';
import { seedProvenance } from '../src/provenance.ts';

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function v8File(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'colt-optin-'));
  const dbPath = path.join(directory, 'maint.sqlite');
  const db = openUnmigrated(dbPath);
  db.exec('PRAGMA journal_mode = DELETE');
  db.exec(fs.readFileSync(new URL('../src/schema-v8.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('../src/triggers-v8.sql', import.meta.url), 'utf8'));
  db.exec('PRAGMA user_version = 8');
  seedUsersAndVehicle(db);
  seedComponentCategories(db);
  seedProvenance(db);
  db.close();
  return dbPath;
}

function versionOf(file: string): string | undefined {
  const db = openReadOnly(file);
  try {
    return readSchemaVersion(db);
  } finally {
    db.close();
  }
}

test('opening a version 8 file does not write, and names backup and migrate', () => {
  const dbPath = v8File();
  const before = sha256(dbPath);
  assert.throws(() => openDatabase(dbPath), (error: unknown) => {
    assert.ok(error instanceof SchemaOptInRequired);
    assert.match(error.message, /schema version 8/);
    assert.match(error.message, /schema version 10/);
    assert.match(error.message, /Nothing was changed/);
    assert.match(error.message, /backup:export/);
    assert.match(error.message, /npm run migrate -- --dry-run/);
    assert.match(error.message, /npm run migrate/);
    return true;
  });
  assert.equal(sha256(dbPath), before);
  assert.equal(versionOf(dbPath), '8');
});

test('migrate copies the file before it writes, and a failed copy leaves the original alone', () => {
  const dbPath = v8File();
  const before = sha256(dbPath);
  const copyPath = copyDatabaseBeforeMigrate(dbPath);
  assert.equal(fs.existsSync(copyPath), true);
  assert.equal(sha256(copyPath), before);
  assert.equal(versionOf(dbPath), '8');
  const check = openReadOnly(copyPath);
  try {
    assert.equal((check.one('PRAGMA integrity_check') as { integrity_check: string }).integrity_check, 'ok');
  } finally {
    check.close();
  }

  assert.throws(() => copyDatabaseBeforeMigrate(dbPath, () => {
    throw new Error('forced copy failure');
  }), /forced copy failure/);
  assert.equal(sha256(dbPath), before);
  assert.equal(versionOf(dbPath), '8');
});

test('dry-run lists an unmapped active position and does not change the file', () => {
  const dbPath = v8File();
  const db = openUnmigrated(dbPath);
  const now = '2020-01-01T00:00:00.000Z';
  const admin = (db.one(`SELECT id FROM users WHERE username = 'admin'`) as { id: string }).id;
  const vehicle = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  db.run(
    `INSERT INTO parts (id, catalog_number, description, unit_of_measure, category, kit_kind, sealed_set_size, created_at, updated_at)
     VALUES ('SAMPLE-part', 'SAMPLE-PART', 'SAMPLE part', 'each', '', 'none', NULL, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO components (id, part_id, status, physical_mark, notes, created_at, updated_at)
     VALUES ('SAMPLE-component', 'SAMPLE-part', 'installed', '', '', ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO maintenance_transactions (
      id, idempotency_key, vehicle_id, kind, status, payload_json, created_by_user_id, created_at, committed_at, committed_by_user_id
    ) VALUES ('SAMPLE-txn', 'SAMPLE-txn', ?, 'initial_installation', 'committed', '{}', ?, ?, ?, ?)`,
    [vehicle, admin, now, now, admin],
  );
  db.run(
    `INSERT INTO installations (
      id, component_id, vehicle_id, position, installed_at, installed_by_user_id, measurements_json,
      notes, status, maintenance_transaction_id, created_at
    ) VALUES ('SAMPLE-inst', 'SAMPLE-component', ?, 'SAMPLE-unmapped', ?, ?, '{}', '', 'active', 'SAMPLE-txn', ?)`,
    [vehicle, now, admin, now],
  );
  db.close();
  const before = sha256(dbPath);
  const logs: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };
  try {
    assert.equal(runDryRun(dbPath), 1);
  } finally {
    console.error = error;
  }
  assert.match(logs.join('\n'), /SAMPLE-unmapped/);
  assert.match(logs.join('\n'), /not in the component-tree position map/);
  assert.equal(sha256(dbPath), before);
  assert.equal(versionOf(dbPath), '8');
});

test('backup export of a version 8 file stays version 8 and does not write the database', () => {
  const dbPath = v8File();
  const before = sha256(dbPath);
  const db = openReadOnly(dbPath);
  let snapshot;
  try {
    snapshot = exportSnapshot(db);
  } finally {
    db.close();
  }
  assert.equal(sha256(dbPath), before);
  assert.equal(snapshot.schemaVersion, '8');
  assert.equal(snapshot.tables.vehicle_nodes, undefined);
  assert.equal(versionOf(dbPath), '8');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'colt-restore-v8-'));
  const target = path.join(directory, 'restored.sqlite');
  const placeholder = openDatabase(target);
  placeholder.close();
  const targetBefore = sha256(target);
  disasterRestore(target, snapshot);
  const restored = openReadOnly(target);
  try {
    assert.equal(readSchemaVersion(restored), '8');
    assert.equal(restored.one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vehicle_nodes'"), undefined);
    assert.equal((restored.one('PRAGMA user_version') as { user_version: number }).user_version, 8);
  } finally {
    restored.close();
  }
  const newer = { ...snapshot, schemaVersion: '11', checksum: checksumTables(snapshot.tables) };
  const afterRestore = sha256(target);
  assert.throws(() => disasterRestore(target, newer), /newer than this build/);
  assert.equal(sha256(target), afterRestore);
  const older = { ...snapshot, schemaVersion: '6', checksum: checksumTables(snapshot.tables) };
  assert.throws(() => disasterRestore(target, older), /cannot be restored/);
  assert.equal(sha256(target), afterRestore);
  assert.notEqual(targetBefore, afterRestore);
});

test('the seed, position map, depth cap, and suffix CHECK are pinned', () => {
  assert.equal(INSTALL_POSITION_MAP.find((row) => row.position === 'LF-pads')?.stableKey, 'front-brakes.lf.pads');
  assert.equal(INSTALL_POSITION_MAP.find((row) => row.position === 'engine')?.categoryId, 'engine-oil');
  const dbPath = v8File();
  const db = openUnmigrated(dbPath);
  migrate(db);
  const vehicle = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const oil = db.one(
    `SELECT n.kind, n.category_id, p.stable_key AS parent_key
     FROM vehicle_nodes n LEFT JOIN vehicle_nodes p ON p.id = n.parent_id
     WHERE n.stable_key = 'engine.oil' AND n.vehicle_id = ?`,
    [vehicle],
  ) as { kind: string; category_id: string | null; parent_key: string | null };
  assert.equal(oil.kind, 'fluid');
  assert.equal(oil.category_id, 'engine-oil');
  assert.equal(oil.parent_key, 'engine');
  const pads = db.one(`SELECT kind, position FROM vehicle_nodes WHERE stable_key = 'front-brakes.lf.pads'`) as {
    kind: string;
    position: string;
  };
  assert.equal(pads.kind, 'brake');
  assert.equal(pads.position, 'LF');
  const pinned = JSON.parse(fs.readFileSync(new URL('./fixtures/serviceable-tree.json', import.meta.url), 'utf8')) as {
    stableKey: string;
    parentKey: string | null;
    kind: string;
    position: string | null;
    categoryId: string | null;
  }[];
  const stored = db.many(
    `SELECT n.stable_key AS stableKey, p.stable_key AS parentKey, n.kind AS kind, n.position AS position, n.category_id AS categoryId
     FROM vehicle_nodes n LEFT JOIN vehicle_nodes p ON p.id = n.parent_id
     WHERE n.vehicle_id = ? ORDER BY n.stable_key`,
    [vehicle],
  );
  assert.deepEqual(stored, pinned);
  db.close();

  const fresh = openDatabase(':memory:');
  const now = '2020-01-01T00:00:00.000Z';
  fresh.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES ('sample-admin', 'admin', 'SAMPLE', 'administrator', 'hash', 1, ?, ?)`,
    [now, now],
  );
  fresh.run(`INSERT INTO vehicles (id, name, notes, created_at, updated_at) VALUES ('sample-car', 'SAMPLE', '', ?, ?)`, [now, now]);
  let parent: string | null = null;
  for (let depth = 1; depth <= 8; depth += 1) {
    const id = `SAMPLE-depth-${depth}`;
    fresh.run(
      `INSERT INTO vehicle_nodes (
        id, vehicle_id, parent_id, stable_key, kind, position, display_name, fitment, wear_type, created_at
      ) VALUES (?, 'sample-car', ?, ?, 'slot', NULL, 'SAMPLE', 'unknown', 'unset', ?)`,
      [id, parent, id, now],
    );
    parent = id;
  }
  assert.throws(
    () =>
      fresh.run(
        `INSERT INTO vehicle_nodes (
          id, vehicle_id, parent_id, stable_key, kind, position, display_name, fitment, wear_type, created_at
        ) VALUES ('SAMPLE-depth-9', 'sample-car', 'SAMPLE-depth-8', 'SAMPLE-depth-9', 'slot', NULL, 'SAMPLE', 'unknown', 'unset', ?)`,
        [now],
      ),
    /depth 8/,
  );
  assert.throws(
    () =>
      fresh.run(
        `INSERT INTO vehicle_nodes (
          id, vehicle_id, parent_id, stable_key, kind, position, display_name, fitment, wear_type, created_at
        ) VALUES ('SAMPLE-pos-l', 'sample-car', NULL, 'SAMPLE-plain', 'slot', 'L', 'SAMPLE', 'unknown', 'unset', ?)`,
        [now],
      ),
    /CHECK constraint failed/,
  );
  assert.throws(
    () =>
      fresh.run(
        `INSERT INTO vehicle_nodes (
          id, vehicle_id, parent_id, stable_key, kind, position, display_name, fitment, wear_type, created_at
        ) VALUES ('SAMPLE-pos-r', 'sample-car', NULL, 'SAMPLE-plain-r', 'slot', 'R', 'SAMPLE', 'unknown', 'unset', ?)`,
        [now],
      ),
    /CHECK constraint failed/,
  );
  fresh.close();
});

test('kind 400 wins over 409, same kind still 409s, and the position link is inside the transaction', async () => {
  await withServer(async ({ db, base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const vehicle = (db.one('SELECT id FROM vehicles') as { id: string }).id;
    const engineId = nodeIdFor(vehicle, 'engine');
    const now = '2020-03-01T00:00:00.000Z';
    const adminId = (db.one(`SELECT id FROM users WHERE username = 'admin'`) as { id: string }).id;
    db.run(
      `INSERT INTO maintenance_transactions (
        id, idempotency_key, vehicle_id, kind, status, payload_json, created_by_user_id, created_at, committed_at, committed_by_user_id
      ) VALUES ('SAMPLE-order-txn', 'SAMPLE-order-txn', ?, 'initial_installation', 'committed', '{}', ?, ?, ?, ?)`,
      [vehicle, adminId, now, now, adminId],
    );
    db.run(
      `INSERT INTO parts (id, catalog_number, description, unit_of_measure, category, kit_kind, sealed_set_size, created_at, updated_at)
       VALUES ('SAMPLE-order-part', 'SAMPLE-ORDER', 'SAMPLE part', 'each', '', 'none', NULL, ?, ?)`,
      [now, now],
    );
    db.run(
      `INSERT INTO components (id, part_id, status, physical_mark, notes, created_at, updated_at)
       VALUES ('SAMPLE-order-component', 'SAMPLE-order-part', 'installed', '', '', ?, ?)`,
      [now, now],
    );
    db.run(
      `INSERT INTO installations (
        id, component_id, vehicle_id, position, installed_at, installed_by_user_id, measurements_json,
        notes, status, maintenance_transaction_id, created_at, vehicle_node_id
      ) VALUES ('SAMPLE-order-inst', 'SAMPLE-order-component', ?, 'engine', ?, ?, '{}', '', 'active', 'SAMPLE-order-txn', ?, ?)`,
      [vehicle, now, adminId, now, nodeIdFor(vehicle, 'engine.oil')],
    );
    const badAndBlocked = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${nodeIdFor(vehicle, 'engine.oil')}/kind`, {
      kind: 'hub',
    });
    assert.equal(badAndBlocked.status, 400);
    const same = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${nodeIdFor(vehicle, 'engine.oil')}/kind`, {
      kind: 'fluid',
    });
    assert.equal(same.status, 409);

    const created = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components`, {
      stableKey: 'SAMPLE-position-only',
      kind: 'slot',
      displayName: 'SAMPLE',
      position: null,
    });
    assert.equal(created.status, 201);
    db.run(
      `INSERT INTO installations (
        id, component_id, vehicle_id, position, installed_at, installed_by_user_id, measurements_json,
        notes, status, maintenance_transaction_id, created_at, vehicle_node_id
      ) VALUES ('SAMPLE-pos-inst', 'SAMPLE-order-component', ?, 'SAMPLE-position-only', ?, ?, '{}', '', 'active', 'SAMPLE-order-txn', ?, NULL)`,
      [vehicle, now, adminId, now],
    );
    const byPosition = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${created.body.node.id}/kind`, {
      kind: 'assembly',
    });
    assert.equal(byPosition.status, 409);

    const oversizedCreate = await fetch(`${base}/api/cars/${vehicle}/components`, {
      method: 'POST',
      headers: { authorization: `Bearer ${crewToken}`, 'content-type': 'application/json' },
      body: 'x'.repeat(1_000_001),
    });
    assert.equal(oversizedCreate.status, 403);
    const oversizedKind = await fetch(`${base}/api/cars/${vehicle}/components/${engineId}/kind`, {
      method: 'POST',
      headers: { authorization: `Bearer ${crewToken}`, 'content-type': 'application/json' },
      body: 'x'.repeat(1_000_001),
    });
    assert.equal(oversizedKind.status, 403);
    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    const actions = audit.body.auditRecords.map((row: { action: string }) => row.action);
    assert.equal(actions.includes('node_create_rejected'), true);
    assert.equal(actions.includes('vehicle_node_kind_rejected'), true);

    const exec = db.exec.bind(db);
    let pending = true;
    db.exec = (sql: string) => {
      if (pending && sql === 'BEGIN IMMEDIATE') {
        pending = false;
        db.run(
          `INSERT INTO installations (
            id, component_id, vehicle_id, position, installed_at, installed_by_user_id, measurements_json,
            notes, status, maintenance_transaction_id, created_at, vehicle_node_id
          ) VALUES ('SAMPLE-race-inst', 'SAMPLE-order-component', ?, 'SAMPLE-race-pos', ?, ?, '{}', '', 'active', 'SAMPLE-order-txn', ?, ?)`,
          [vehicle, now, adminId, now, engineId],
        );
      }
      exec(sql);
    };
    try {
      assert.throws(
        () => changeNodeKind(db, actor(db, 'admin'), vehicle, engineId, 'assembly'),
        (error: unknown) => error instanceof AppError && error.status === 409,
      );
    } finally {
      db.exec = exec;
    }
    assert.equal((db.one(`SELECT kind FROM vehicle_nodes WHERE id = ?`, [engineId]) as { kind: string }).kind, 'system');

    const raceExec = db.exec.bind(db);
    let racePending = true;
    db.exec = (sql: string) => {
      if (racePending && sql === 'BEGIN IMMEDIATE') {
        racePending = false;
        db.run(
          `INSERT INTO vehicle_nodes (
            id, vehicle_id, parent_id, stable_key, kind, position, display_name, fitment, wear_type, created_at
          ) VALUES (?, ?, NULL, 'SAMPLE-race-key', 'slot', NULL, 'SAMPLE', 'unknown', 'unset', ?)`,
          [nodeIdFor(vehicle, 'SAMPLE-race-key'), vehicle, now],
        );
      }
      raceExec(sql);
    };
    try {
      const raced = createVehicleNode(db, actor(db, 'admin'), vehicle, {
        stableKey: 'SAMPLE-race-key',
        kind: 'slot',
        displayName: 'SAMPLE',
        position: null,
        parentId: null,
        categoryId: null,
      });
      assert.equal(raced.created, false);
      assert.equal(raced.node.stableKey, 'SAMPLE-race-key');
    } finally {
      db.exec = raceExec;
    }
  });
});
