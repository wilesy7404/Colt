import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checksumTables, disasterRestore, exportSnapshot, restoreSnapshot, type Snapshot } from '../src/backup.ts';
import { openDatabase } from '../src/db.ts';
import { AppError } from '../src/errors.ts';
import { prepareDatabase } from '../src/bootstrap.ts';
import { createPart } from '../src/inventory.ts';
import { actor, tempDb } from './helpers.ts';

function reseal(snapshot: Snapshot): Snapshot {
  snapshot.checksum = checksumTables(snapshot.tables);
  return snapshot;
}

function counts(db: ReturnType<typeof tempDb>) {
  return {
    users: (db.one('SELECT COUNT(*) AS c FROM users') as { c: number }).c,
    parts: (db.one('SELECT COUNT(*) AS c FROM parts') as { c: number }).c,
    audits: (db.one('SELECT COUNT(*) AS c FROM audit_records') as { c: number }).c,
  };
}

test('restore writes only into an empty store', () => {
  const db = tempDb();
  const snapshot = exportSnapshot(db);
  const before = counts(db);
  assert.throws(() => restoreSnapshot(db, snapshot, { actorUserId: null, note: 'live' }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'store_not_empty');
    return true;
  });
  assert.deepEqual(counts(db), before);

  const empty = openDatabase(':memory:');
  restoreSnapshot(empty, snapshot, { actorUserId: null, note: 'empty' });
  assert.equal((empty.one('SELECT name FROM vehicles') as { name: string }).name, '350Z');
  const audit = empty.one(`SELECT after_json FROM audit_records WHERE action = 'backup_restored'`) as { after_json: string };
  assert.equal(JSON.parse(audit.after_json).archivePath, null);
  empty.close();
  db.close();
});

test('a backup is rejected before any write for negative stock, a loose consume, a scrapped unit, or broken audit history', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const part = createPart(db, admin, {
    catalogNumber: 'LOOSE',
    description: 'Loose part',
    unitOfMeasure: 'each',
    category: '',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });
  const base = exportSnapshot(db);
  const before = counts(db);
  const now = new Date().toISOString();

  const negative = structuredClone(base);
  negative.tables.stock_movements.push({
    id: 'neg-move',
    part_id: part.id,
    kit_id: null,
    movement_type: 'adjust',
    quantity_delta: -3,
    authorized_negative_exception: 1,
    exception_reason: 'old path',
    maintenance_transaction_id: null,
    notes: 'bad',
    actor_user_id: admin.id,
    created_at: now,
  });
  assert.throws(() => restoreSnapshot(db, reseal(negative), { actorUserId: admin.id, note: 'negative' }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'negative_stock');
    return true;
  });

  const consume = structuredClone(base);
  consume.tables.stock_movements.push(
    {
      id: 'recv',
      part_id: part.id,
      kit_id: null,
      movement_type: 'adjust',
      quantity_delta: 1,
      authorized_negative_exception: 0,
      exception_reason: null,
      maintenance_transaction_id: null,
      notes: 'in',
      actor_user_id: admin.id,
      created_at: now,
    },
    {
      id: 'consume-loose',
      part_id: part.id,
      kit_id: null,
      movement_type: 'consume',
      quantity_delta: -1,
      authorized_negative_exception: 0,
      exception_reason: null,
      maintenance_transaction_id: null,
      notes: 'no job',
      actor_user_id: admin.id,
      created_at: now,
    },
  );
  assert.throws(() => restoreSnapshot(db, reseal(consume), { actorUserId: admin.id, note: 'consume' }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'consume_without_commit');
    return true;
  });

  const scrapped = structuredClone(base);
  scrapped.tables.components.push({
    id: 'scrapped-unit',
    part_id: part.id,
    kit_id: null,
    status: 'scrapped',
    physical_mark: '',
    notes: '',
    created_at: now,
    updated_at: now,
  });
  assert.throws(() => restoreSnapshot(db, reseal(scrapped), { actorUserId: admin.id, note: 'scrapped' }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'scrapped_in_stock');
    return true;
  });

  const altered = structuredClone(base);
  altered.tables.audit_records[0].after_json = 'not-json';
  assert.throws(() => restoreSnapshot(db, reseal(altered), { actorUserId: admin.id, note: 'audit' }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'audit_history');
    return true;
  });

  assert.deepEqual(counts(db), before);
  const empty = openDatabase(':memory:');
  assert.throws(() => restoreSnapshot(empty, reseal(structuredClone(negative)), { actorUserId: null, note: 'empty negative' }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'negative_stock');
    return true;
  });
  assert.equal((empty.one('SELECT COUNT(*) AS c FROM users') as { c: number }).c, 0);
  empty.close();
  db.close();
});

test('disaster recovery archives the live file and a failure puts it back', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-dr-'));
  const dbPath = path.join(directory, 'maintenance.sqlite');
  const prepared = prepareDatabase(dbPath);
  prepared.db.run(`UPDATE vehicles SET name = 'ORIGINAL'`);
  const snapshot = exportSnapshot(prepared.db);
  prepared.db.run(`UPDATE vehicles SET name = 'LIVE'`);
  prepared.db.close();

  const restored = disasterRestore(dbPath, snapshot);
  assert.equal(fs.existsSync(restored.archivePath), true);
  assert.equal(fs.existsSync(restored.preRestorePath), true);
  const live = openDatabase(dbPath);
  assert.equal((live.one('SELECT name FROM vehicles') as { name: string }).name, 'ORIGINAL');
  const audit = live.one(`SELECT after_json FROM audit_records WHERE action = 'backup_restored'`) as { after_json: string };
  assert.equal(JSON.parse(audit.after_json).archivePath, restored.archivePath);
  live.close();
  const archived = openDatabase(restored.archivePath);
  assert.equal((archived.one('SELECT name FROM vehicles') as { name: string }).name, 'LIVE');
  archived.close();

  for (const failAt of ['pre_snapshot', 'archive', 'fresh_store', 'restore', 'audit'] as const) {
    const caseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-dr-fail-'));
    const casePath = path.join(caseDir, 'maintenance.sqlite');
    const opened = prepareDatabase(casePath);
    opened.db.run(`UPDATE vehicles SET name = 'LIVE'`);
    const good = exportSnapshot(opened.db);
    opened.db.close();
    assert.throws(() => disasterRestore(casePath, good, { failAt }));
    const after = openDatabase(casePath);
    assert.equal((after.one('SELECT name FROM vehicles') as { name: string }).name, 'LIVE');
    after.close();
    assert.equal(fs.existsSync(path.join(caseDir, 'archive')), failAt === 'pre_snapshot' || failAt === 'archive' ? false : true);
  }
});
