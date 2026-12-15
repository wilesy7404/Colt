import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { seedUsersAndVehicle } from '../src/auth.ts';
import { seedComponentCategories } from '../src/categories.ts';
import { changeNodeKind, createVehicleNode, type CreateNodeInput } from '../src/component-tree.ts';
import { INSTALL_POSITION_MAP, nodeIdFor, serviceableNodes } from '../src/component-tree-migrate.ts';
import { migrate, openDatabase, openUnmigrated, SCHEMA_VERSION, type Store } from '../src/db.ts';
import { AppError } from '../src/errors.ts';
import { seedProvenance } from '../src/provenance.ts';
import { actor, api, login, migrateForTest, withServer } from './helpers.ts';

function schemaVersion(db: Store): string {
  return (db.one(`SELECT value FROM schema_meta WHERE key = 'schema_version'`) as { value: string }).value;
}

function userVersion(db: Store): number {
  return (db.one('PRAGMA user_version') as { user_version: number }).user_version;
}

function v8Seeded() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'colt-v8-seed-'));
  const dbPath = path.join(directory, 'v8.sqlite');
  const db = openUnmigrated(dbPath);
  db.exec('PRAGMA journal_mode = DELETE');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(fs.readFileSync(new URL('./fixtures/schema-v8.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('./fixtures/triggers-v8.sql', import.meta.url), 'utf8'));
  db.exec('PRAGMA user_version = 8');
  seedUsersAndVehicle(db);
  seedComponentCategories(db);
  seedProvenance(db);
  return { db, dbPath };
}

function ids(db: Store, table: string): string[] {
  return (db.many(`SELECT id FROM ${table} ORDER BY id`) as { id: string }[]).map((row) => row.id);
}

function expectRollback(prepare: (db: Store) => void, run: (db: Store) => void, message: RegExp): void {
  const built = v8Seeded();
  prepare(built.db);
  built.db.close();
  const before = fs.readFileSync(built.dbPath);
  const db = openUnmigrated(built.dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  assert.throws(() => run(db), message);
  db.close();
  assert.deepEqual(fs.readFileSync(built.dbPath), before);
  const check = openUnmigrated(built.dbPath);
  assert.equal(schemaVersion(check), '8');
  assert.equal(userVersion(check), 8);
  assert.equal(check.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vehicle_nodes'`), undefined);
  assert.equal(check.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vehicle_node_events'`), undefined);
  check.close();
}

function insertSpec(
  db: Store,
  id: string,
  valueKey: string,
  revision: string,
  supersedesId: string | null,
  userId: string,
): void {
  db.run(
    `INSERT INTO spec_values (
      id, value_key, revision, value_text, unit, source_type, source, approved_by, approved_on,
      decision_label, supersedes_id, created_by_user_id, created_at
    ) VALUES (?, ?, ?, 'SAMPLE', 'SAMPLE', 'team policy', 'SAMPLE source', 'SAMPLE', '2020-01-01', '', ?, ?, '2020-01-01T00:00:00.000Z')`,
    [id, valueKey, revision, supersedesId, userId],
  );
}

function vehicleId(db: Store): string {
  return (db.one('SELECT id FROM vehicles') as { id: string }).id;
}

function userId(db: Store): string {
  return (db.one(`SELECT id FROM users WHERE username = 'admin'`) as { id: string }).id;
}

function insertPart(db: Store, id: string, kit: boolean): void {
  const now = '2020-01-01T00:00:00.000Z';
  db.run(
    `INSERT INTO parts (
      id, catalog_number, description, unit_of_measure, category, kit_kind, sealed_set_size, created_at, updated_at
    ) VALUES (?, ?, 'SAMPLE part', ?, '', ?, ?, ?, ?)`,
    [id, kit ? null : `SAMPLE-${id}`, kit ? 'sealed set of 5' : 'each', kit ? 'sealed_stud_set' : 'none', kit ? 5 : null, now, now],
  );
}

function insertActiveInstall(db: Store, position: string, status: 'active' | 'superseded', mode: 'component' | 'kit'): void {
  const now = '2020-01-01T00:00:00.000Z';
  const admin = userId(db);
  const vehicle = vehicleId(db);
  const txn = `SAMPLE-txn-${position}-${status}`;
  db.run(
    `INSERT INTO maintenance_transactions (
      id, idempotency_key, vehicle_id, rule_id, kind, status, payload_json, created_by_user_id, created_at, committed_at, committed_by_user_id
    ) VALUES (?, ?, ?, NULL, 'initial_installation', 'committed', '{}', ?, ?, ?, ?)`,
    [txn, txn, vehicle, admin, now, now, admin],
  );
  const part = `SAMPLE-part-${position}-${status}`;
  insertPart(db, part, mode === 'kit');
  let componentId: string | null = null;
  let kitId: string | null = null;
  if (mode === 'kit') {
    kitId = `SAMPLE-kit-${position}-${status}`;
    db.run(
      `INSERT INTO kits (id, human_label, part_id, status, location, notes, created_at, updated_at)
       VALUES (?, ?, ?, 'consumed', '', '', ?, ?)`,
      [kitId, kitId, part, now, now],
    );
  } else {
    componentId = `SAMPLE-component-${position}-${status}`;
    db.run(
      `INSERT INTO components (id, part_id, kit_id, status, physical_mark, notes, created_at, updated_at)
       VALUES (?, ?, NULL, 'installed', '', '', ?, ?)`,
      [componentId, part, now, now],
    );
  }
  db.run(
    `INSERT INTO installations (
      id, component_id, kit_id, vehicle_id, position, installed_at, installed_by_user_id, measurements_json,
      notes, status, maintenance_transaction_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, '{}', '', ?, ?, ?)`,
    [`SAMPLE-inst-${position}-${status}`, componentId, kitId, vehicle, position, now, admin, status, txn, now],
  );
}

test('a version 8 seed migrates to the section 13 tree and a second migrate is a no-op', () => {
  const { db } = v8Seeded();
  const beforeUsers = ids(db, 'users');
  const beforeVehicles = ids(db, 'vehicles');
  const beforeCategories = ids(db, 'component_categories');
  const beforeSpecs = ids(db, 'spec_values');
  insertActiveInstall(db, 'LF-1', 'superseded', 'component');
  insertActiveInstall(db, 'LF', 'active', 'kit');
  const vehicle = vehicleId(db);
  migrate(db);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assert.equal(userVersion(db), Number(SCHEMA_VERSION));
  assert.equal((db.one('PRAGMA integrity_check') as { integrity_check: string }).integrity_check, 'ok');
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal(db.many('PRAGMA foreign_key_check').length, 0);
  assert.deepEqual(ids(db, 'users'), beforeUsers);
  assert.deepEqual(ids(db, 'vehicles'), beforeVehicles);
  assert.deepEqual(ids(db, 'component_categories'), beforeCategories);
  assert.deepEqual(ids(db, 'spec_values'), beforeSpecs);
  const nodes = db.many(
    `SELECT stable_key, kind, position, display_name, fitment, wear_type, category_id, catalog_node_id
     FROM vehicle_nodes WHERE vehicle_id = ? ORDER BY stable_key`,
    [vehicle],
  ) as {
    stable_key: string;
    kind: string;
    position: string | null;
    display_name: string;
    fitment: string;
    wear_type: string;
    category_id: string | null;
    catalog_node_id: string | null;
  }[];
  const expected = serviceableNodes().map((node) => ({
    stable_key: node.stableKey,
    kind: node.kind,
    position: node.position,
    display_name: node.displayName,
    fitment: 'unknown',
    wear_type: 'unset',
    category_id: node.categoryId ?? null,
    catalog_node_id: null,
  }));
  expected.sort((a, b) => a.stable_key.localeCompare(b.stable_key));
  assert.deepEqual(nodes, expected);
  assert.equal(nodes.some((node) => node.stable_key.startsWith('SAMPLE')), false);
  assert.equal(nodes.some((node) => node.stable_key === 'wheel-studs' || node.stable_key === 'tires'), false);
  const legacy = db.one(
    `SELECT vehicle_node_id, legacy_position FROM installations WHERE position = 'LF-1'`,
  ) as { vehicle_node_id: string | null; legacy_position: number };
  assert.equal(legacy.vehicle_node_id, null);
  assert.equal(legacy.legacy_position, 1);
  const stud = db.one(
    `SELECT vehicle_node_id, legacy_position FROM installations WHERE position = 'LF' AND status = 'active'`,
  ) as { vehicle_node_id: string | null; legacy_position: number };
  assert.equal(stud.vehicle_node_id, nodeIdFor(vehicle, 'front-hub.lf.stud-set'));
  assert.equal(stud.legacy_position, 0);
  const events = db.many(
    `SELECT actor_user_id, system_generated FROM vehicle_node_events WHERE event_type = 'create'`,
  ) as { actor_user_id: string | null; system_generated: number }[];
  assert.equal(events.length, expected.length);
  const users = new Set(ids(db, 'users'));
  for (const event of events) {
    assert.equal(event.actor_user_id, null);
    assert.equal(event.system_generated, 1);
    assert.equal(users.has(String(event.actor_user_id)), false);
  }
  const audits = db.many(
    `SELECT actor_user_id, after_json FROM audit_records WHERE action = 'vehicle_node_created'`,
  ) as { actor_user_id: string | null; after_json: string }[];
  assert.equal(audits.length, expected.length);
  for (const row of audits) {
    assert.equal(row.actor_user_id, null);
    assert.equal(JSON.parse(row.after_json).systemGenerated, true);
    assert.equal(users.has(String(row.actor_user_id)), false);
  }
  const eventCount = events.length;
  migrate(db);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assert.equal(
    (db.one(`SELECT COUNT(*) AS c FROM vehicle_node_events WHERE event_type = 'create'`) as { c: number }).c,
    eventCount,
  );
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM vehicle_nodes`) as { c: number }).c, expected.length);
  db.close();
});

test('a system event cannot name a real user and a human event cannot omit one', () => {
  const db = openDatabase(':memory:');
  const vehicle = randomUUID();
  const now = '2020-01-01T00:00:00.000Z';
  db.run(
    `INSERT INTO vehicles (id, name, notes, created_at, updated_at) VALUES (?, 'SAMPLE', '', ?, ?)`,
    [vehicle, now, now],
  );
  const user = randomUUID();
  db.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES (?, 'sample-admin', 'SAMPLE', 'administrator', 'hash', 1, ?, ?)`,
    [user, now, now],
  );
  db.run(
    `INSERT INTO vehicle_nodes (
      id, vehicle_id, stable_key, kind, display_name, fitment, wear_type, created_at
    ) VALUES ('SAMPLE-node', ?, 'SAMPLE-node', 'slot', 'SAMPLE', 'unknown', 'unset', ?)`,
    [vehicle, now],
  );
  assert.throws(
    () =>
      db.run(
        `INSERT INTO vehicle_node_events (
          id, vehicle_node_id, event_type, event_seq, actor_user_id, system_generated, created_at
        ) VALUES ('SAMPLE-event-user', 'SAMPLE-node', 'create', 1, ?, 1, ?)`,
        [user, now],
      ),
    /CHECK constraint failed/,
  );
  assert.throws(
    () =>
      db.run(
        `INSERT INTO vehicle_node_events (
          id, vehicle_node_id, event_type, event_seq, actor_user_id, system_generated, created_at
        ) VALUES ('SAMPLE-event-human', 'SAMPLE-node', 'create', 1, NULL, 0, ?)`,
        [now],
      ),
    /CHECK constraint failed/,
  );
  db.close();
});

for (const item of [
  {
    name: 'a bad kind',
    prepare: (_db: Store) => undefined,
    run: (db: Store) => migrateForTest(db, { injectNode: { stableKey: 'SAMPLE-bad-kind', kind: 'not-a-kind', position: null } }),
    message: /CHECK constraint failed/,
  },
  {
    name: 'a hub with NULL position',
    prepare: (_db: Store) => undefined,
    run: (db: Store) => migrateForTest(db, { injectNode: { stableKey: 'SAMPLE-null-hub', kind: 'hub', position: null } }),
    message: /CHECK constraint failed/,
  },
  {
    name: 'a .l key with NULL position',
    prepare: (_db: Store) => undefined,
    run: (db: Store) => migrateForTest(db, { injectNode: { stableKey: 'SAMPLE-pair.l', kind: 'slot', position: null } }),
    message: /CHECK constraint failed/,
  },
  {
    name: 'an unmapped active installation',
    prepare: (db: Store) => insertActiveInstall(db, 'SAMPLE-unmapped', 'active', 'component'),
    run: (db: Store) => migrate(db),
    message: /not in the component-tree position map/,
  },
  {
    name: 'a duplicate supersedes_id',
    prepare: (db: Store) => {
      const admin = userId(db);
      insertSpec(db, 'SAMPLE-root', 'SAMPLE-chain', 'SAMPLE-root', null, admin);
      insertSpec(db, 'SAMPLE-child-a', 'SAMPLE-chain', 'SAMPLE-a', 'SAMPLE-root', admin);
      insertSpec(db, 'SAMPLE-child-b', 'SAMPLE-chain', 'SAMPLE-b', 'SAMPLE-root', admin);
    },
    run: (db: Store) => migrate(db),
    message: /supersedes_id 'SAMPLE-root' is used by 2 rows/,
  },
  {
    name: 'two roots for one spec key',
    prepare: (db: Store) => {
      const admin = userId(db);
      insertSpec(db, 'SAMPLE-root-a', 'SAMPLE-fork', 'SAMPLE-a', null, admin);
      insertSpec(db, 'SAMPLE-root-b', 'SAMPLE-fork', 'SAMPLE-b', null, admin);
    },
    run: (db: Store) => migrate(db),
    message: /value_key 'SAMPLE-fork' has 2 rows with supersedes_id NULL/,
  },
]) {
  test(`version 9 migration rolls back on ${item.name}`, () => {
    expectRollback(item.prepare, item.run, item.message);
  });
}

test('version 9 refuses a second spec root and a second superseder', () => {
  const { db } = v8Seeded();
  migrate(db);
  const admin = userId(db);
  insertSpec(db, 'SAMPLE-root', 'SAMPLE-chain', 'SAMPLE-root', null, admin);
  assert.throws(
    () => insertSpec(db, 'SAMPLE-root-2', 'SAMPLE-chain', 'SAMPLE-root-2', null, admin),
    /UNIQUE constraint failed/,
  );
  insertSpec(db, 'SAMPLE-child', 'SAMPLE-chain', 'SAMPLE-child', 'SAMPLE-root', admin);
  assert.throws(
    () => insertSpec(db, 'SAMPLE-child-2', 'SAMPLE-chain', 'SAMPLE-child-2', 'SAMPLE-root', admin),
    /UNIQUE constraint failed/,
  );
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM spec_values WHERE value_key = 'SAMPLE-chain'`) as { c: number }).c, 2);
  db.close();
});

function rawNode(db: Store, vehicle: string, key: string, kind: string | null, position: string | null): void {
  db.run(
    `INSERT INTO vehicle_nodes (
      id, vehicle_id, parent_id, stable_key, kind, position, display_name, fitment, wear_type, created_at
    ) VALUES (?, ?, NULL, ?, ?, ?, 'SAMPLE injection', 'unknown', 'unset', '2020-01-01T00:00:00.000Z')`,
    [randomUUID(), vehicle, key, kind, position],
  );
}

function serviceNode(db: Store, input: CreateNodeInput): void {
  createVehicleNode(db, actor(db, 'admin'), vehicleId(db), input);
}

function assertNullSafety(db: Store): void {
  const vehicle = vehicleId(db);
  const before = (db.one('SELECT COUNT(*) AS c FROM vehicle_nodes') as { c: number }).c;
  for (const kind of ['hub', 'brake', 'sealed_stud_set']) {
    assert.throws(() => rawNode(db, vehicle, `SAMPLE-${kind}`, kind, null), /CHECK constraint failed/);
    assert.throws(
      () =>
        serviceNode(db, {
          stableKey: `SAMPLE-${kind}-svc`,
          kind,
          displayName: 'SAMPLE',
          position: null,
          parentId: null,
          categoryId: null,
        }),
      (error: unknown) => error instanceof AppError && error.status === 400,
    );
  }
  for (const [key, position] of [
    ['SAMPLE-left.l', null],
    ['SAMPLE-right.r', null],
    ['SAMPLE-left-wrong.l', 'R'],
    ['SAMPLE-left-corner.l', 'LF'],
    ['SAMPLE-right-wrong.r', 'L'],
  ] as const) {
    assert.throws(() => rawNode(db, vehicle, key, 'slot', position), /CHECK constraint failed/);
    assert.throws(
      () =>
        serviceNode(db, {
          stableKey: key.endsWith('.l') ? key.replace(/\.l$/, '-svc.l') : key.replace(/\.r$/, '-svc.r'),
          kind: 'slot',
          displayName: 'SAMPLE',
          position,
          parentId: null,
          categoryId: null,
        }),
      (error: unknown) => error instanceof AppError && error.status === 400,
    );
  }
  assert.throws(() => rawNode(db, vehicle, 'SAMPLE-null-kind', null, null), /CHECK constraint failed/);
  assert.throws(
    () =>
      serviceNode(db, {
        stableKey: 'SAMPLE-null-kind-svc',
        kind: null as unknown as string,
        displayName: 'SAMPLE',
        position: null,
        parentId: null,
        categoryId: null,
      }),
    (error: unknown) => error instanceof AppError && error.status === 400,
  );
  assert.equal((db.one('SELECT COUNT(*) AS c FROM vehicle_nodes') as { c: number }).c, before);
}

test('NULL-safe kind and position checks match the service on a fresh database and a migrated one', () => {
  const fresh = openDatabase(':memory:');
  const now = '2020-01-01T00:00:00.000Z';
  fresh.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES ('sample-admin', 'admin', 'SAMPLE', 'administrator', 'hash', 1, ?, ?)`,
    [now, now],
  );
  fresh.run(`INSERT INTO vehicles (id, name, notes, created_at, updated_at) VALUES ('sample-car', 'SAMPLE', '', ?, ?)`, [now, now]);
  assertNullSafety(fresh);
  fresh.close();

  const migrated = v8Seeded().db;
  migrate(migrated);
  assertNullSafety(migrated);
  migrated.close();
});

function flatten(nodes: { stableKey: string; children?: { stableKey: string; children?: never[] }[] }[]): string[] {
  const keys: string[] = [];
  for (const node of nodes) {
    keys.push(node.stableKey);
    if (node.children) keys.push(...flatten(node.children));
  }
  return keys;
}

test('component reads, create, and kind changes follow the contract', async () => {
  await withServer(async ({ db, base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const vehicle = vehicleId(db);
    const anonymous = await api(base, null, 'GET', `/api/cars/${vehicle}/components`);
    assert.equal(anonymous.status, 401);
    const tree = await api(base, crewToken, 'GET', `/api/cars/${vehicle}/components`);
    assert.equal(tree.status, 200);
    assert.equal(tree.body.certifiesSafety, false);
    assert.equal(tree.body.depth, 1);
    assert.ok(tree.body.readiness);
    assert.equal(tree.body.nodes.length, 13);
    assert.equal(tree.body.nodes.every((node: { children: unknown[] }) => node.children.length === 0), true);
    const tooDeep = await api(base, crewToken, 'GET', `/api/cars/${vehicle}/components?depth=9`);
    assert.equal(tooDeep.status, 400);
    const engineId = nodeIdFor(vehicle, 'engine');
    const engine = await api(base, crewToken, 'GET', `/api/cars/${vehicle}/components/${engineId}`);
    assert.equal(engine.status, 200);
    assert.equal(engine.body.certifiesSafety, false);
    assert.equal(engine.body.node.stableKey, 'engine');
    assert.equal(engine.body.node.ownStatus, 'no_data');
    assert.ok(engine.body.node.children.some((child: { stableKey: string }) => child.stableKey === 'engine.oil'));

    const created = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components`, {
      stableKey: 'SAMPLE-single-item.l',
      kind: 'slot',
      displayName: 'SAMPLE left',
      position: 'L',
    });
    assert.equal(created.status, 201);
    const again = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components`, {
      stableKey: 'SAMPLE-single-item.l',
      kind: 'slot',
      displayName: 'SAMPLE left',
      position: 'L',
    });
    assert.equal(again.status, 200);
    assert.equal(again.body.node.id, created.body.node.id);
    const conflict = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components`, {
      stableKey: 'SAMPLE-single-item.l',
      kind: 'slot',
      displayName: 'SAMPLE other',
      position: 'L',
    });
    assert.equal(conflict.status, 409);
    assert.equal(
      (db.one(`SELECT COUNT(*) AS c FROM vehicle_nodes WHERE stable_key = 'SAMPLE-single-item.l'`) as { c: number }).c,
      1,
    );

    const right = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components`, {
      stableKey: 'SAMPLE-single-item.r',
      kind: 'slot',
      displayName: 'SAMPLE right',
      position: 'R',
    });
    assert.equal(right.status, 201);
    const rightId = right.body.node.id as string;

    const badKind = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${engineId}/kind`, { kind: 'nope' });
    assert.equal(badKind.status, 400);
    const badCheck = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${engineId}/kind`, { kind: 'hub' });
    assert.equal(badCheck.status, 400);
    const missing = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/SAMPLE-missing/kind`, { kind: 'slot' });
    assert.equal(missing.status, 404);
    assert.equal((db.one(`SELECT kind FROM vehicle_nodes WHERE id = ?`, [engineId]) as { kind: string }).kind, 'system');
    assert.equal((db.one(`SELECT COUNT(*) AS c FROM vehicle_node_events WHERE event_type = 'kind'`) as { c: number }).c, 0);

    const crewBad = await fetch(`${base}/api/cars/${vehicle}/components/${engineId}/kind`, {
      method: 'POST',
      headers: { authorization: `Bearer ${crewToken}`, 'content-type': 'application/json' },
      body: '{',
    });
    assert.equal(crewBad.status, 403);
    const crewOk = await api(base, crewToken, 'POST', `/api/cars/${vehicle}/components/${engineId}/kind`, { kind: 'assembly' });
    assert.equal(crewOk.status, 403);
    assert.equal((db.one(`SELECT kind FROM vehicle_nodes WHERE id = ?`, [engineId]) as { kind: string }).kind, 'system');
    const crewAudit = db.many(
      `SELECT entity_id, actor_user_id FROM audit_records WHERE action = 'vehicle_node_kind_rejected'`,
    ) as { entity_id: string; actor_user_id: string }[];
    assert.equal(crewAudit.length, 2);
    assert.equal(crewAudit.every((row) => row.entity_id === engineId), true);

    const changed = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${engineId}/kind`, { kind: 'assembly' });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.node.kind, 'assembly');
    const kindEvent = db.one(
      `SELECT event_type, actor_user_id, system_generated, before_json, after_json
       FROM vehicle_node_events WHERE vehicle_node_id = ? AND event_type = 'kind'`,
      [engineId],
    ) as { event_type: string; actor_user_id: string; system_generated: number; before_json: string; after_json: string };
    assert.equal(kindEvent.system_generated, 0);
    assert.equal(kindEvent.actor_user_id, actor(db, 'admin').id);
    assert.deepEqual(JSON.parse(kindEvent.before_json), { kind: 'system' });
    assert.deepEqual(JSON.parse(kindEvent.after_json), { kind: 'assembly' });
    const kindAudit = db.one(
      `SELECT before_json, after_json, actor_user_id FROM audit_records WHERE action = 'vehicle_node_kind_changed' AND entity_id = ?`,
      [engineId],
    ) as { before_json: string; after_json: string; actor_user_id: string };
    assert.equal(kindAudit.actor_user_id, actor(db, 'admin').id);
    assert.deepEqual(JSON.parse(kindAudit.before_json), { kind: 'system' });
    assert.deepEqual(JSON.parse(kindAudit.after_json), { kind: 'assembly' });

    db.exec(`UPDATE vehicle_nodes SET kind = 'system' WHERE id = '${engineId}'`);
    db.exec(
      `CREATE TEMP TRIGGER fail_kind_audit BEFORE INSERT ON audit_records
       WHEN NEW.action = 'vehicle_node_kind_changed'
       BEGIN SELECT RAISE(ABORT, 'injected kind audit failure'); END;`,
    );
    assert.throws(() => changeNodeKind(db, actor(db, 'admin'), vehicle, engineId, 'assembly'));
    assert.equal((db.one(`SELECT kind FROM vehicle_nodes WHERE id = ?`, [engineId]) as { kind: string }).kind, 'system');
    assert.equal(
      (db.one(`SELECT COUNT(*) AS c FROM vehicle_node_events WHERE event_type = 'kind' AND vehicle_node_id = ?`, [engineId]) as { c: number }).c,
      1,
    );
    db.exec('DROP TRIGGER fail_kind_audit');

    const now = '2020-02-01T00:00:00.000Z';
    const adminId = userId(db);
    const txn = 'SAMPLE-txn-block';
    db.run(
      `INSERT INTO maintenance_transactions (
        id, idempotency_key, vehicle_id, kind, status, payload_json, created_by_user_id, created_at, committed_at, committed_by_user_id
      ) VALUES (?, ?, ?, 'initial_installation', 'committed', '{}', ?, ?, ?, ?)`,
      [txn, txn, vehicle, adminId, now, now, adminId],
    );
    db.run(
      `INSERT INTO parts (
        id, catalog_number, description, unit_of_measure, category, kit_kind, sealed_set_size, created_at, updated_at
      ) VALUES ('SAMPLE-block-part', 'SAMPLE-BLOCK', 'SAMPLE part', 'each', '', 'none', NULL, ?, ?)`,
      [now, now],
    );
    db.run(
      `INSERT INTO components (id, part_id, status, physical_mark, notes, created_at, updated_at)
       VALUES ('SAMPLE-block-component', 'SAMPLE-block-part', 'installed', '', '', ?, ?)`,
      [now, now],
    );
    db.run(
      `INSERT INTO installations (
        id, component_id, vehicle_id, position, installed_at, installed_by_user_id, measurements_json,
        notes, status, maintenance_transaction_id, created_at, vehicle_node_id
      ) VALUES ('SAMPLE-block-inst', 'SAMPLE-block-component', ?, 'SAMPLE-single-item.l', ?, ?, '{}', '', 'active', ?, ?, ?)`,
      [vehicle, now, adminId, txn, now, created.body.node.id],
    );
    const blocked = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${created.body.node.id}/kind`, {
      kind: 'assembly',
    });
    assert.equal(blocked.status, 409);
    assert.equal(
      (db.one(`SELECT kind FROM vehicle_nodes WHERE id = ?`, [created.body.node.id]) as { kind: string }).kind,
      'slot',
    );

    const kitTxn = 'SAMPLE-txn-kit';
    db.run(
      `INSERT INTO maintenance_transactions (
        id, idempotency_key, vehicle_id, kind, status, payload_json, created_by_user_id, created_at, committed_at, committed_by_user_id
      ) VALUES (?, ?, ?, 'initial_installation', 'committed', '{}', ?, ?, ?, ?)`,
      [kitTxn, kitTxn, vehicle, adminId, now, now, adminId],
    );
    db.run(
      `INSERT INTO parts (
        id, catalog_number, description, unit_of_measure, kit_kind, sealed_set_size, created_at, updated_at
      ) VALUES ('SAMPLE-kit-part', NULL, 'SAMPLE sealed set', 'sealed set of 5', 'sealed_stud_set', 5, ?, ?)`,
      [now, now],
    );
    db.run(
      `INSERT INTO kits (id, human_label, part_id, status, location, notes, created_at, updated_at)
       VALUES ('SAMPLE-installed-kit', 'SAMPLE-KIT', 'SAMPLE-kit-part', 'consumed', '', '', ?, ?)`,
      [now, now],
    );
    db.run(
      `INSERT INTO installations (
        id, kit_id, vehicle_id, position, installed_at, installed_by_user_id, measurements_json,
        notes, status, maintenance_transaction_id, created_at, vehicle_node_id
      ) VALUES ('SAMPLE-kit-inst', 'SAMPLE-installed-kit', ?, 'SAMPLE-single-item.r', ?, ?, '{}', '', 'active', ?, ?, ?)`,
      [vehicle, now, adminId, kitTxn, now, rightId],
    );
    const kitBlocked = await api(base, adminToken, 'POST', `/api/cars/${vehicle}/components/${rightId}/kind`, { kind: 'assembly' });
    assert.equal(kitBlocked.status, 409);
    assert.equal((db.one(`SELECT kind FROM vehicle_nodes WHERE id = ?`, [rightId]) as { kind: string }).kind, 'slot');
    const kindEvents = (db.one(`SELECT COUNT(*) AS c FROM vehicle_node_events WHERE event_type = 'kind'`) as { c: number }).c;
    assert.equal(kindEvents, 1);

    db.run(`UPDATE vehicle_nodes SET retired_at = ? WHERE stable_key = 'engine.pulleys'`, [now]);
    const hidden = await api(base, adminToken, 'GET', `/api/cars/${vehicle}/components?depth=8`);
    assert.equal(flatten(hidden.body.nodes).includes('engine.pulleys'), false);
    const shown = await api(base, adminToken, 'GET', `/api/cars/${vehicle}/components?depth=8&includeRetired=1`);
    assert.equal(flatten(shown.body.nodes).includes('engine.pulleys'), true);
  });
});
