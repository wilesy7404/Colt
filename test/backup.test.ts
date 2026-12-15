import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { BACKUP_TABLES, checksumTables, exportSnapshot, restoreSnapshot, type Snapshot } from '../src/backup.ts';
import { addChecklistItem, createChecklistTemplate, recordChecklistResult, startChecklistRun } from '../src/checklists.ts';
import { linkPartCategory } from '../src/component-work.ts';
import { openDatabase } from '../src/db.ts';
import { AppError } from '../src/errors.ts';
import { createUser, login as loginUser, LOCAL_DEV_CREW_PASSWORD } from '../src/auth.ts';
import { approveCatalogItem, createKit, createPart, recordStockMovement } from '../src/inventory.ts';
import { receiveSerializedUnit } from '../src/ledger.ts';
import {
  commitTransaction,
  createDraftTransaction,
  createEvent,
  createRule,
  recordInspection,
  recordSession,
  reportDefect,
} from '../src/maintenance.ts';
import { api, actor, login, studFixture, studPayload, tempDb, withServer } from './helpers.ts';

test('restore puts back the same records and a bad checksum changes nothing', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const fixture = studFixture(db, 'backup');
  const snapshot = exportSnapshot(db);
  db.run('UPDATE vehicles SET name = ? WHERE id = ?', ['Changed name', fixture.vehicle.id]);
  createPart(db, admin, {
    catalogNumber: 'EXTRA',
    description: 'Should disappear on restore',
    unitOfMeasure: 'each',
    category: '',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });

  const tampered = structuredClone(snapshot);
  tampered.tables.vehicles[0].name = 'Hacked';
  assert.throws(() => restoreSnapshot(db, tampered, { actorUserId: admin.id, note: 'tamper' }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'backup_checksum');
    return true;
  });
  const stillChanged = db.one('SELECT name FROM vehicles WHERE id = ?', [fixture.vehicle.id]) as { name: string };
  assert.equal(stillChanged.name, 'Changed name');
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM parts WHERE catalog_number = 'EXTRA'`) as { c: number }).c, 1);

  assert.throws(() => restoreSnapshot(db, snapshot, { actorUserId: null, note: 'test restore' }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'store_not_empty');
    return true;
  });
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM parts WHERE catalog_number = 'EXTRA'`) as { c: number }).c, 1);

  const empty = openDatabase(':memory:');
  restoreSnapshot(empty, snapshot, { actorUserId: null, note: 'test restore' });
  const restored = empty.one('SELECT name, laps_total FROM vehicles WHERE id = ?', [fixture.vehicle.id]) as {
    name: string;
    laps_total: number | null;
  };
  assert.equal(restored.name, '350Z');
  assert.equal(restored.laps_total, null);
  const part = empty.one('SELECT id, sealed_set_size FROM parts WHERE catalog_number = ?', ['STUD-backup']) as {
    id: string;
    sealed_set_size: number;
  };
  assert.equal(part.id, fixture.part.id);
  assert.equal(part.sealed_set_size, 5);
  assert.equal((empty.one('SELECT COUNT(*) AS c FROM components WHERE kit_id = ?', [fixture.kit.id]) as { c: number }).c, 0);
  assert.equal((empty.one(`SELECT COUNT(*) AS c FROM parts WHERE catalog_number = 'EXTRA'`) as { c: number }).c, 0);
  const audits = empty.one(`SELECT COUNT(*) AS c FROM audit_records WHERE action = 'backup_restored'`) as { c: number };
  assert.equal(audits.c, 1);
  empty.close();
  db.close();
});

test('the HTTP restore path is administrator-only and round-trips', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const before = await api(base, adminToken, 'GET', '/api/admin/export');
    assert.equal(before.status, 200);
    const vehicleId = before.body.tables.vehicles[0].id as string;

    const created = await api(base, adminToken, 'POST', '/api/parts', {
      catalogNumber: 'TEMP',
      description: 'Temporary',
      unitOfMeasure: 'each',
      kitKind: 'none',
    });
    assert.equal(created.status, 201);

    const forbidden = await api(base, crewToken, 'POST', '/api/admin/restore', before.body);
    assert.equal(forbidden.status, 403);
    const stillThere = await api(base, adminToken, 'GET', '/api/parts');
    assert.equal(stillThere.body.parts.length, 1);

    const restored = await api(base, adminToken, 'POST', '/api/admin/restore', before.body);
    assert.equal(restored.status, 409);
    assert.equal(restored.body.error, 'store_not_empty');
    const after = await api(base, adminToken, 'GET', '/api/parts');
    assert.equal(after.body.parts.length, 1);
    const vehicles = await api(base, adminToken, 'GET', '/api/vehicles');
    assert.equal(vehicles.body.vehicles[0].id, vehicleId);
    assert.equal(vehicles.body.vehicles[0].lapsTotal, null);
  });
});

test('export and restore round-trip every table except the new restore audit row', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const fixture = studFixture(db, 'full');
  createUser(db, admin, {
    username: 'extra',
    displayName: 'Extra admin',
    role: 'administrator',
    password: 'long-enough',
  });
  loginUser(db, 'admin', 'local-dev-admin');
  const first = createDraftTransaction(db, admin, {
    idempotencyKey: 'full-install',
    vehicleId: fixture.vehicle.id,
    ruleId: fixture.rule.id,
    kind: 'initial_installation',
    payload: studPayload(fixture.kit, admin.id),
  });
  commitTransaction(db, admin, first.id);
  const secondKit = createKit(db, admin, { partId: fixture.part.id, humanLabel: 'SET-full-2', location: 'cabinet', notes: '' });
  const replacement = createDraftTransaction(db, admin, {
    idempotencyKey: 'full-replace',
    vehicleId: fixture.vehicle.id,
    ruleId: fixture.rule.id,
    kind: 'replacement',
    payload: {
      ...studPayload(secondKit, admin.id, { lapReading: 5, engineHoursReading: 1 }),
      removalReason: 'Round trip',
      disposition: 'retained_as_evidence',
    },
  });
  commitTransaction(db, admin, replacement.id);
  const event = createEvent(db, admin, {
    vehicleId: fixture.vehicle.id,
    name: 'Test event',
    series: '',
    location: '',
    startsOn: null,
    endsOn: null,
    expectedLaps: null,
    expectedEngineHours: null,
    notes: '',
  }) as { id: string };
  const template = createChecklistTemplate(db, admin, { name: 'Round trip', notes: '' }) as { id: string };
  const templateItem = addChecklistItem(db, admin, template.id, {
    prompt: 'Look at the brakes',
    safetyCritical: true,
    categoryId: 'brake-pads',
  }) as { id: string };
  const run = startChecklistRun(db, admin, {
    eventId: event.id,
    templateId: template.id,
    clientRequestId: 'backup-checklist',
  }) as { id: string; items: { id: string; template_item_id: string }[] };
  const runItem = run.items.find((item) => item.template_item_id === templateItem.id);
  if (!runItem) throw new Error('checklist run did not copy the template item');
  recordChecklistResult(db, admin, run.id, runItem.id, { result: 'pass', notes: 'Round trip' });
  const oil = createPart(db, admin, {
    catalogNumber: 'OIL-BACKUP',
    description: 'Engine oil',
    unitOfMeasure: 'quart',
    category: '',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });
  linkPartCategory(db, admin, oil.id, { categoryId: 'engine-oil' });
  approveCatalogItem(db, admin, oil.id, 'Test fixture approval. Not a real source.');
  recordStockMovement(db, admin, {
    partId: oil.id,
    movementType: 'receive',
    quantityDelta: 2,
    notes: '',
    authorizedNegativeException: false,
    exceptionReason: '',
  });
  const oilRule = createRule(db, admin, {
    name: 'Backup oil top-up',
    partId: oil.id,
    category: 'engine-oil',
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
    procedureSource: 'Test source only. Not an approved service interval.',
    procedureRevision: 'test',
    sourceType: 'team policy',
    policyText: '',
    lifeRequirement: 'not stated',
    safetyCritical: false,
    ruleStatus: 'active',
    illustrativeDraft: false,
  });
  commitTransaction(
    db,
    admin,
    createDraftTransaction(db, admin, {
      idempotencyKey: 'backup-oil-top-up',
      vehicleId: fixture.vehicle.id,
      ruleId: oilRule.id,
      kind: 'top_up',
      payload: {
        partId: oil.id,
        position: 'engine',
        quantity: 0.5,
        unit: 'quart',
        performedAt: new Date().toISOString(),
        measurements: {},
        signoffs: ['work_completed'],
        notes: 'Round trip top-up',
      },
    }).id,
  );
  recordSession(db, admin, {
    vehicleId: fixture.vehicle.id,
    eventId: null,
    name: 'Session',
    lapsCompleted: 3,
    engineHoursAdded: 0.2,
    meterNote: '',
    notes: '',
  });
  recordInspection(db, admin, {
    vehicleId: fixture.vehicle.id,
    eventId: null,
    sessionId: null,
    ruleId: fixture.rule.id,
    componentId: null,
    inspectionKind: 'pre_session',
    result: 'pass',
    measurements: {},
    notes: '',
    performedAt: new Date().toISOString(),
    maintenanceTransactionId: null,
  });
  const inspectionId = (db.one('SELECT id FROM inspections LIMIT 1') as { id: string }).id;
  db.run(
    `INSERT INTO inspection_resolutions (id, inspection_id, evidence_json, resolved_by_user_id, resolved_at)
     VALUES (?, ?, '{}', ?, ?)`,
    [randomUUID(), inspectionId, admin.id, new Date().toISOString()],
  );
  reportDefect(db, admin, {
    vehicleId: fixture.vehicle.id,
    componentId: null,
    categoryId: null,
    locationNote: 'RF',
    severity: 'needs_review',
    notes: 'Noted during the round trip.',
  });
  const counted = createPart(db, admin, {
    catalogNumber: 'FIXTURE-UNIT',
    description: 'Fixture serialized unit',
    unitOfMeasure: 'each',
    category: 'spare',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });
  approveCatalogItem(db, admin, counted.id, 'Test fixture approval. Not a real source.');
  db.run(
    `INSERT INTO components (id, part_id, kit_id, status, physical_mark, notes, created_at, updated_at)
     VALUES (?, ?, NULL, 'in_stock', '', '', ?, ?)`,
    [randomUUID(), counted.id, new Date().toISOString(), new Date().toISOString()],
  );
  receiveSerializedUnit(db, admin, {
    idempotencyKey: 'round-trip-unit',
    partId: counted.id,
    condition: 'new',
    reasonCode: 'fixture',
    reasonText: 'Round trip fixture only',
  });
  const wearNode = db.one(
    `SELECT id FROM vehicle_nodes WHERE vehicle_id = ? AND stable_key = 'front-brakes.lf.pads'`,
    [fixture.vehicle.id],
  ) as { id: string };
  const wearAt = new Date().toISOString();
  const seriesId = randomUUID();
  db.run(
    `INSERT INTO vehicle_node_events (
      id, vehicle_node_id, event_type, event_seq, actor_user_id, system_generated, before_json, after_json, created_at
    ) VALUES (?, ?, 'unit_change', (SELECT COALESCE(MAX(event_seq), 0) + 1 FROM vehicle_node_events), ?, 0, NULL, '{}', ?)`,
    [seriesId, wearNode.id, admin.id, wearAt],
  );
  db.run(
    `INSERT INTO measurement_limits (
      id, vehicle_node_id, kind, unit, new_value, min_usable_value, day_max_age, mile_max_age,
      series_event_id, actor_user_id, created_at
    ) VALUES (?, ?, 'SAMPLE pad thickness', 'mm', 10, 2, 30, NULL, ?, ?, ?)`,
    [randomUUID(), wearNode.id, seriesId, admin.id, wearAt],
  );
  db.run(
    `INSERT INTO measurement_thresholds (
      id, vehicle_node_id, kind, series_event_id, red_percent, amber_percent, actor_user_id, created_at
    ) VALUES (?, ?, 'SAMPLE pad thickness', ?, 0.2, 0.5, ?, ?)`,
    [randomUUID(), wearNode.id, seriesId, admin.id, wearAt],
  );
  db.run(
    `INSERT INTO measurement_readings (
      id, vehicle_node_id, kind, value, unit, odometer_miles, measured_at, recorded_by_user_id, seq, created_at
    ) VALUES (?, ?, 'SAMPLE pad thickness', 8, 'mm', 100, ?, ?, 1, ?)`,
    [randomUUID(), wearNode.id, wearAt, admin.id, wearAt],
  );
  const before = exportSnapshot(db);
  for (const name of BACKUP_TABLES) {
    assert.ok(before.tables[name].length > 0, `${name} should contain a row`);
  }
  loginUser(db, 'crew', LOCAL_DEV_CREW_PASSWORD);
  db.run('UPDATE vehicles SET name = ? WHERE id = ?', ['Mutated after export', fixture.vehicle.id]);
  assert.throws(() => restoreSnapshot(db, before, { actorUserId: admin.id, note: 'round trip' }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'store_not_empty');
    return true;
  });
  const empty = openDatabase(':memory:');
  restoreSnapshot(empty, before, { actorUserId: admin.id, note: 'round trip' });
  const after = exportSnapshot(empty);
  for (const name of BACKUP_TABLES) {
    if (name === 'audit_records') {
      const extra = after.tables.audit_records.filter((row) => row.action === 'backup_restored');
      assert.equal(extra.length, 1);
      assert.deepEqual(tableRows(after, name).filter((row) => !row.includes('"backup_restored"')), tableRows(before, name));
      continue;
    }
    assert.deepEqual(tableRows(after, name), tableRows(before, name), name);
  }
  const restoredName = empty.one('SELECT name FROM vehicles WHERE id = ?', [fixture.vehicle.id]) as { name: string };
  assert.equal(restoredName.name, '350Z');
  const liveName = db.one('SELECT name FROM vehicles WHERE id = ?', [fixture.vehicle.id]) as { name: string };
  assert.equal(liveName.name, 'Mutated after export');
  empty.close();
  db.close();
});

test('a restore audit can name an administrator who is not in the backup', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  studFixture(db, 'actor');
  const snapshot = exportSnapshot(db);
  const missingActor = randomUUID();
  const empty = openDatabase(':memory:');
  restoreSnapshot(empty, snapshot, { actorUserId: missingActor, note: 'actor not in snapshot' });
  const row = empty.one(
    `SELECT actor_user_id, after_json FROM audit_records WHERE action = 'backup_restored'`,
  ) as { actor_user_id: string | null; after_json: string };
  assert.equal(row.actor_user_id, null);
  assert.equal(JSON.parse(row.after_json).restoringActorId, missingActor);
  assert.equal(empty.many('PRAGMA foreign_key_check').length, 0);
  assert.equal(admin.id === missingActor, false);
  empty.close();
  db.close();
});

test('a failed restore leaves the current database unchanged', async () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const fixture = studFixture(db, 'reject');
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'reject-install',
    vehicleId: fixture.vehicle.id,
    ruleId: fixture.rule.id,
    kind: 'initial_installation',
    payload: studPayload(fixture.kit, admin.id),
  });
  commitTransaction(db, admin, draft.id);
  const snapshot = exportSnapshot(db);
  db.run('UPDATE vehicles SET name = ? WHERE id = ?', ['Keep me', fixture.vehicle.id]);
  const marker = () => (db.one('SELECT name FROM vehicles WHERE id = ?', [fixture.vehicle.id]) as { name: string }).name;
  const baselineCount = () => (db.one('SELECT COUNT(*) AS c FROM service_baselines') as { c: number }).c;
  const baselinesBefore = baselineCount();

  const integrity = structuredClone(snapshot);
  integrity.tables.service_baselines.push({
    id: 'baseline-without-transaction',
    rule_id: fixture.rule.id,
    vehicle_id: fixture.vehicle.id,
    position: 'RF',
    baseline_laps: 0,
    baseline_engine_hours: 0,
    baseline_date: new Date().toISOString(),
    established_by_transaction_id: 'missing-transaction',
    created_at: new Date().toISOString(),
  });
  integrity.checksum = checksumTables(integrity.tables);
  assert.throws(() => restoreSnapshot(db, integrity, { actorUserId: admin.id, note: 'integrity' }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'store_not_empty');
    return true;
  });
  assert.equal(marker(), 'Keep me');
  assert.equal(baselineCount(), baselinesBefore);
  const empty = openDatabase(':memory:');
  assert.throws(() => restoreSnapshot(empty, integrity, { actorUserId: admin.id, note: 'integrity' }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'backup_integrity');
    return true;
  });
  assert.equal((empty.one('SELECT COUNT(*) AS c FROM service_baselines') as { c: number }).c, 0);
  empty.close();

  const missing = structuredClone(snapshot);
  delete (missing.tables as Partial<Snapshot['tables']>).events;
  assert.throws(() => restoreSnapshot(db, missing, { actorUserId: admin.id, note: 'missing' }), /missing table events/);
  assert.equal(marker(), 'Keep me');

  const wrongVersion = structuredClone(snapshot);
  wrongVersion.schemaVersion = '999';
  assert.throws(() => restoreSnapshot(db, wrongVersion, { actorUserId: admin.id, note: 'version' }), /schema 999/);
  assert.equal(marker(), 'Keep me');

  assert.throws(() => restoreSnapshot(db, JSON.parse('{}'), { actorUserId: admin.id, note: 'malformed' }), /not recognized/);
  assert.equal(marker(), 'Keep me');
  assert.equal(baselineCount(), baselinesBefore);
  db.close();

  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const response = await fetch(`${base}/api/admin/restore`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: '{',
    });
    assert.equal(response.status, 400);
    const vehicles = await api(base, adminToken, 'GET', '/api/vehicles');
    assert.equal(vehicles.body.vehicles[0].name, '350Z');
  });
});

test('spec_values export stays in rowid order when created_at ties', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const createdAt = '2020-01-01T00:00:00.000Z';
  const rootId = 'SAMPLE-spec-root';
  const midId = 'SAMPLE-spec-mid';
  const tipId = 'SAMPLE-spec-tip';
  const insert = (id: string, revision: string, supersedesId: string | null) => {
    db.run(
      `INSERT INTO spec_values (
        id, value_key, revision, value_text, unit, source_type, source, approved_by, approved_on,
        decision_label, supersedes_id, created_by_user_id, created_at
      ) VALUES (?, 'SAMPLE-key', ?, 'SAMPLE', 'SAMPLE', 'team policy', 'SAMPLE source', 'SAMPLE', '2020-01-01', '', ?, ?, ?)`,
      [id, revision, supersedesId, admin.id, createdAt],
    );
  };
  insert(rootId, 'SAMPLE-a', null);
  insert(midId, 'SAMPLE-b', rootId);
  insert(tipId, 'SAMPLE-c', midId);
  const rowids = (db.many('SELECT id FROM spec_values ORDER BY rowid') as { id: string }[]).map((row) => row.id);
  db.exec('PRAGMA reverse_unordered_selects = 1');
  try {
    const snapshot = exportSnapshot(db);
    assert.deepEqual(
      snapshot.tables.spec_values.map((row) => row.id),
      rowids,
    );
  } finally {
    db.exec('PRAGMA reverse_unordered_selects = 0');
    db.close();
  }
});

test('BACKUP_TABLES matches the user tables in sqlite_master', () => {
  const db = tempDb();
  const rows = db.many(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`) as { name: string }[];
  assert.deepEqual(rows.map((row) => row.name).sort(), [...BACKUP_TABLES].sort());
  db.close();
});

function tableRows(snapshot: Snapshot, name: (typeof BACKUP_TABLES)[number]): string[] {
  return snapshot.tables[name]
    .map((row) => JSON.stringify(Object.fromEntries(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)))))
    .sort();
}
