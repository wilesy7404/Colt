import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessVehicle } from '../src/assessment.ts';
import { checksumTables, exportSnapshot, restoreSnapshot, type Snapshot } from '../src/backup.ts';
import { newId, openDatabase } from '../src/db.ts';
import { AppError } from '../src/errors.ts';
import { approveCatalogItem, createKit, createPart, listParts, onHand, recordStockMovement, sealedCount, setPartCatalogNumber } from '../src/inventory.ts';
import {
  consumeCounted,
  consumeSealedKit,
  consumeSerializedUnit,
  cornerReady,
  postConsumeCorrection,
  receiveSerializedUnit,
  removeSerializedUnit,
  retireStockUnit,
  returnStock,
  scrapStock,
  serializedOnHand,
} from '../src/ledger.ts';
import { commitTransaction, createDraftTransaction } from '../src/maintenance.ts';
import { actor, studFixture, studPayload, tempDb } from './helpers.ts';

function codeOf(run: () => void): string {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof AppError);
    return error.code;
  }
  assert.fail('expected a rejection');
}

function reseal(snapshot: Snapshot): Snapshot {
  snapshot.checksum = checksumTables(snapshot.tables);
  return snapshot;
}

function counts(db: ReturnType<typeof tempDb>) {
  return {
    movements: (db.one('SELECT COUNT(*) AS c FROM stock_movements') as { c: number }).c,
    units: (db.one('SELECT COUNT(*) AS c FROM stock_units') as { c: number }).c,
    events: (db.one('SELECT COUNT(*) AS c FROM stock_events') as { c: number }).c,
    audits: (db.one('SELECT COUNT(*) AS c FROM audit_records') as { c: number }).c,
  };
}

function rejectRestore(db: ReturnType<typeof tempDb>, snapshot: Snapshot, code: string) {
  const before = counts(db);
  assert.equal(codeOf(() => restoreSnapshot(db, reseal(structuredClone(snapshot)), { actorUserId: null, note: code })), code);
  assert.deepEqual(counts(db), before);
  const empty = openDatabase(':memory:');
  assert.equal(codeOf(() => restoreSnapshot(empty, reseal(structuredClone(snapshot)), { actorUserId: null, note: code })), code);
  assert.equal((empty.one('SELECT COUNT(*) AS c FROM users') as { c: number }).c, 0);
  empty.close();
}

function countedPart(db: ReturnType<typeof tempDb>, catalogNumber: string, reorderThreshold: number | null = null) {
  return createPart(db, actor(db, 'admin'), {
    catalogNumber,
    description: 'Fixture counted item',
    unitOfMeasure: 'each',
    category: 'spare',
    reorderThreshold,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });
}

function approvedCounted(db: ReturnType<typeof tempDb>, catalogNumber: string, reorderThreshold: number | null = null) {
  const part = countedPart(db, catalogNumber, reorderThreshold);
  approveCatalogItem(db, actor(db, 'admin'), part.id, 'Test fixture approval. Not a real source.');
  return part;
}

function view(db: ReturnType<typeof tempDb>, partId: string) {
  const part = listParts(db).find((item) => item.id === partId);
  assert.ok(part);
  return part;
}

function sealedPart(db: ReturnType<typeof tempDb>, catalogNumber: string) {
  return createPart(db, actor(db, 'admin'), {
    catalogNumber,
    description: 'fixture sealed sets',
    unitOfMeasure: 'sealed set of 5',
    category: 'wheel-stud',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'sealed_stud_set',
  });
}

test('the outer sealed check still reaches catalog approval for a sealed bag', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = sealedPart(db, 'FIXTURE-BAG-OUTER');
  approveCatalogItem(db, admin, part.id, 'Test fixture approval. Not a real source.');
  const bag = createKit(db, admin, { partId: part.id, humanLabel: 'BAG-OUTER', location: '', notes: '' });
  db.run(`UPDATE parts SET catalog_status = 'draft' WHERE id = ?`, [part.id]);
  assert.equal(codeOf(() => consumeSealedKit(db, admin, {
    idempotencyKey: 'outer-sealed',
    kitId: bag.id,
    vehicleId,
    reasonCode: 'fixture',
    reasonText: 'Unapproved sealed bag',
  })), 'catalog_not_approved');
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM stock_movements WHERE kit_id = ? AND movement_type = 'consume'`, [bag.id]) as { c: number }).c, 0);
  assert.equal((db.one('SELECT status FROM kits WHERE id = ?', [bag.id]) as { status: string }).status, 'sealed');
  db.close();
});

test('the in-transaction sealed check consumes a bag that is still sealed', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = sealedPart(db, 'FIXTURE-BAG-INNER');
  approveCatalogItem(db, admin, part.id, 'Test fixture approval. Not a real source.');
  const bag = createKit(db, admin, { partId: part.id, humanLabel: 'BAG-INNER', location: '', notes: '' });
  const movement = consumeSealedKit(db, admin, {
    idempotencyKey: 'inner-sealed',
    kitId: bag.id,
    vehicleId,
    reasonCode: 'fixture',
    reasonText: 'Sealed at commit',
  });
  assert.equal(movement.movement_type, 'consume');
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM stock_movements WHERE kit_id = ? AND movement_type = 'consume'`, [bag.id]) as { c: number }).c, 1);
  assert.equal((db.one('SELECT status FROM kits WHERE id = ?', [bag.id]) as { status: string }).status, 'consumed');
  db.close();
});

test('a kit consumed at BEGIN IMMEDIATE conflicts and writes no consume movement', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = sealedPart(db, 'SAMPLE-BAG-RACE');
  approveCatalogItem(db, admin, part.id, 'Test fixture approval. Not a real source.');
  const bag = createKit(db, admin, { partId: part.id, humanLabel: 'SAMPLE-RACE', location: '', notes: '' });
  const exec = db.exec.bind(db);
  db.exec = (sql: string) => {
    if (sql === 'BEGIN IMMEDIATE') db.run(`UPDATE kits SET status = 'consumed' WHERE id = ?`, [bag.id]);
    exec(sql);
  };
  try {
    assert.equal(codeOf(() => consumeSealedKit(db, admin, {
      idempotencyKey: 'sample-race', kitId: bag.id, vehicleId, reasonCode: 'fixture', reasonText: 'SAMPLE concurrent consume',
    })), 'conflict');
    assert.equal((db.one(`SELECT COUNT(*) AS c FROM stock_movements WHERE kit_id = ? AND movement_type = 'consume'`, [bag.id]) as { c: number }).c, 0);
  } finally {
    db.exec = exec;
    db.close();
  }
});

test('a consume correction is refused unless the bag is consumed', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = sealedPart(db, 'FIXTURE-BAG-STATUS');
  approveCatalogItem(db, admin, part.id, 'Test fixture approval. Not a real source.');
  const bag = createKit(db, admin, { partId: part.id, humanLabel: 'BAG-STATUS', location: '', notes: '' });
  const consumed = consumeSealedKit(db, admin, {
    idempotencyKey: 'status-consume',
    kitId: bag.id,
    vehicleId,
    reasonCode: 'fixture',
    reasonText: 'Consume before a status change',
  });
  db.run(`UPDATE kits SET status = 'sealed' WHERE id = ?`, [bag.id]);
  let message = '';
  try {
    postConsumeCorrection(db, admin, {
      idempotencyKey: 'status-correction',
      relatedMovementId: consumed.id,
      reasonText: 'Bag is sealed again',
    });
    assert.fail('expected a rejection');
  } catch (error) {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'consume_correction');
    message = error.message;
  }
  assert.equal(message, 'A consume correction is allowed only while the bag is consumed.');
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM stock_movements WHERE kit_id = ? AND reason_code = 'consume_correction'`, [bag.id]) as { c: number }).c, 0);
  assert.equal((db.one('SELECT status FROM kits WHERE id = ?', [bag.id]) as { status: string }).status, 'sealed');
  db.close();
});

test('a consumed sealed kit cannot be consumed again', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = createPart(db, admin, {
    catalogNumber: 'FIXTURE-BAG-AGAIN',
    description: 'fixture sealed sets',
    unitOfMeasure: 'sealed set of 5',
    category: 'wheel-stud',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'sealed_stud_set',
  });
  approveCatalogItem(db, admin, part.id, 'Test fixture approval. Not a real source.');
  const bag = createKit(db, admin, { partId: part.id, humanLabel: 'BAG-AGAIN', location: '', notes: '' });
  consumeSealedKit(db, admin, {
    idempotencyKey: 'consume-once',
    kitId: bag.id,
    vehicleId,
    reasonCode: 'fixture',
    reasonText: 'First consume',
  });
  const consumes = (db.one(`SELECT COUNT(*) AS c FROM stock_movements WHERE kit_id = ? AND movement_type = 'consume'`, [bag.id]) as { c: number }).c;
  assert.equal(codeOf(() => consumeSealedKit(db, admin, {
    idempotencyKey: 'consume-twice',
    kitId: bag.id,
    vehicleId,
    reasonCode: 'fixture',
    reasonText: 'Second consume',
  })), 'conflict');
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM stock_movements WHERE kit_id = ? AND movement_type = 'consume'`, [bag.id]) as { c: number }).c, consumes);
  assert.equal((db.one('SELECT status FROM kits WHERE id = ?', [bag.id]) as { status: string }).status, 'consumed');
  db.close();
});

test('wheel-stud reorder warns at 4 or fewer sealed bags and ignores loose studs', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const studs = createPart(db, admin, {
    catalogNumber: null,
    description: 'fixture sealed sets',
    unitOfMeasure: 'sealed set of 5',
    category: 'wheel-stud',
    reorderThreshold: 100,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'sealed_stud_set',
  });
  assert.equal(studs.catalogNumber, null);
  assert.equal(studs.sealedSetTarget, 4);
  assert.equal(studs.reorderWarning, true);
  setPartCatalogNumber(db, admin, studs.id, 'FIXTURE-STUDS');
  approveCatalogItem(db, admin, studs.id, 'Test fixture approval. Not a real source.');
  for (let index = 1; index <= 4; index += 1) {
    createKit(db, admin, { partId: studs.id, humanLabel: `BAG-${index}`, location: '', notes: '' });
  }
  assert.equal(sealedCount(db, studs.id), 4);
  assert.equal(view(db, studs.id).reorderWarning, true);
  createKit(db, admin, { partId: studs.id, humanLabel: 'BAG-5', location: '', notes: '' });
  assert.equal(view(db, studs.id).reorderWarning, false);
  assert.equal(sealedCount(db, studs.id), 5);
  assert.throws(() => {
    db.run(
      `INSERT INTO components (id, part_id, kit_id, status, physical_mark, notes, created_at, updated_at)
       VALUES (?, ?, NULL, 'in_stock', '', '', 't', 't')`,
      [newId(), studs.id],
    );
  }, /no per-stud rows|loose untracked/);
  assert.equal(view(db, studs.id).sealedSetCount, 5);
  assert.equal(view(db, studs.id).reorderWarning, false);

  const blank = countedPart(db, 'FIXTURE-BLANK');
  assert.equal(blank.reorderWarning, null);
  assert.equal(blank.reorderStatus, 'unknown');
  const watched = approvedCounted(db, 'FIXTURE-WATCH', 2);
  recordStockMovement(db, admin, { partId: watched.id, movementType: 'receive', quantityDelta: 2, notes: 'fixture' });
  assert.equal(view(db, watched.id).reorderWarning, true);
  recordStockMovement(db, admin, { partId: watched.id, movementType: 'receive', quantityDelta: 1, notes: 'fixture' });
  assert.equal(view(db, watched.id).reorderWarning, false);
  db.close();
});

test('a sealed bag can be corrected once before install, and a return is always rejected', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const crew = actor(db, 'crew');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = createPart(db, admin, {
    catalogNumber: 'FIXTURE-BAG-A',
    description: 'fixture sealed sets',
    unitOfMeasure: 'sealed set of 5',
    category: 'wheel-stud',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'sealed_stud_set',
  });
  approveCatalogItem(db, admin, part.id, 'Test fixture approval. Not a real source.');
  const bag = createKit(db, admin, { partId: part.id, humanLabel: 'BAG-A', location: '', notes: '' });
  const before = counts(db);
  assert.equal(codeOf(() => postConsumeCorrection(db, crew, {
    idempotencyKey: 'crew-fix',
    relatedMovementId: 'missing',
    reasonText: 'crew tried',
  })), 'forbidden');
  assert.equal(codeOf(() => postConsumeCorrection(db, admin, {
    idempotencyKey: 'blank-reason',
    relatedMovementId: 'missing',
    reasonText: '  ',
  })), 'validation');
  assert.equal(counts(db).movements, before.movements);
  assert.equal(counts(db).audits, before.audits + 1);
  approveCatalogItem(db, admin, part.id, 'Test fixture approval. Not a real source.');

  const consumed = consumeSealedKit(db, admin, {
    idempotencyKey: 'consume-bag',
    kitId: bag.id,
    vehicleId,
    reasonCode: 'fixture',
    reasonText: 'Took the bag out before it was installed',
  });
  assert.equal(onHand(db, part.id), 0);
  assert.equal(codeOf(() => returnStock(db, admin, {
    idempotencyKey: 'return-bag',
    quantityDelta: 1,
    relatedMovementId: consumed.id,
    reasonCode: 'fixture',
    reasonText: 'Trying to return a sealed bag',
  })), 'sealed_kit_return');
  assert.equal(codeOf(() => postConsumeCorrection(db, admin, {
    idempotencyKey: 'partial',
    relatedMovementId: consumed.id,
    reasonText: 'Too much',
    quantityDelta: 2,
  })), 'consume_correction');
  assert.equal(onHand(db, part.id), 0);

  const corrected = postConsumeCorrection(db, admin, {
    idempotencyKey: 'fix-once',
    relatedMovementId: consumed.id,
    reasonText: 'The bag never went on the car',
  });
  assert.equal(corrected.quantity_delta, 1);
  assert.equal(corrected.related_movement_id, consumed.id);
  assert.equal((db.one('SELECT status FROM kits WHERE id = ?', [bag.id]) as { status: string }).status, 'sealed');
  assert.equal(onHand(db, part.id), 1);
  const replay = postConsumeCorrection(db, admin, {
    idempotencyKey: 'fix-once',
    relatedMovementId: consumed.id,
    reasonText: 'The bag never went on the car',
  });
  assert.equal(replay.id, corrected.id);
  assert.equal(onHand(db, part.id), 1);
  assert.equal(codeOf(() => postConsumeCorrection(db, admin, {
    idempotencyKey: 'fix-twice',
    relatedMovementId: consumed.id,
    reasonText: 'A second correction',
  })), 'consume_correction');
  assert.equal(onHand(db, part.id), 1);
  const audit = db.one(`SELECT action FROM audit_records WHERE entity_id = ? AND action = 'consume_correction'`, [corrected.id]) as { action: string };
  assert.equal(audit.action, 'consume_correction');
  assert.throws(() => db.run(`UPDATE audit_records SET action = 'rewritten' WHERE entity_id = ?`, [corrected.id]), /cannot be altered/);
  db.close();
});

test('an installed sealed bag rejects correction and return, and scrap is the exit', () => {
  const db = tempDb();
  const { admin, vehicle, rule, kit } = studFixture(db, 'installed-bag');
  const crew = actor(db, 'crew');
  const draft = createDraftTransaction(db, crew, {
    idempotencyKey: 'install-bag',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, crew.id),
  });
  commitTransaction(db, crew, draft.id);
  const consumed = db.one(
    `SELECT id FROM stock_movements WHERE kit_id = ? AND movement_type = 'consume'`,
    [kit.id],
  ) as { id: string };
  const before = counts(db);
  const onHandBefore = onHand(db, kit.partId);
  assert.equal(codeOf(() => postConsumeCorrection(db, admin, {
    idempotencyKey: 'after-install',
    relatedMovementId: consumed.id,
    reasonText: 'Too late',
  })), 'consume_correction');
  assert.equal(codeOf(() => returnStock(db, admin, {
    idempotencyKey: 'return-installed',
    quantityDelta: 1,
    relatedMovementId: consumed.id,
    reasonCode: 'fixture',
    reasonText: 'Trying to return an installed bag',
  })), 'sealed_kit_return');
  assert.deepEqual(counts(db), before);
  const scrapped = scrapStock(db, admin, {
    idempotencyKey: 'scrap-installed',
    kitId: kit.id,
    reasonCode: 'fixture',
    reasonText: 'Scrap is the only exit after install',
  });
  assert.equal(scrapped.quantity_delta, 0);
  assert.equal(scrapped.movement_type, 'scrap');
  assert.equal(onHand(db, kit.partId), onHandBefore);
  assert.equal((db.one('SELECT status FROM kits WHERE id = ?', [kit.id]) as { status: string }).status, 'scrapped');
  db.close();
});

test('counted returns stay inside the consume, and negative stock is refused', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = approvedCounted(db, 'FIXTURE-COUNT');
  const before = counts(db);
  assert.equal(codeOf(() => recordStockMovement(db, admin, {
    partId: part.id,
    movementType: 'adjust',
    quantityDelta: -1,
    notes: 'below zero',
    reason: 'below zero',
  })), 'negative_stock');
  assert.throws(() => db.run(
    `INSERT INTO stock_movements (
      id, part_id, kit_id, movement_type, quantity_delta, authorized_negative_exception, exception_reason,
      maintenance_transaction_id, notes, actor_user_id, created_at
    ) VALUES (?, ?, NULL, 'adjust', 1, 1, 'old path', NULL, 'no', ?, ?)`,
    [newId(), part.id, admin.id, new Date().toISOString()],
  ), /negative stock exception|CHECK constraint/);
  assert.equal(onHand(db, part.id), 0);
  assert.deepEqual(counts(db), before);

  recordStockMovement(db, admin, { partId: part.id, movementType: 'receive', quantityDelta: 4, notes: 'fixture' });
  const consumed = consumeCounted(db, admin, {
    idempotencyKey: 'count-out',
    partId: part.id,
    vehicleId,
    quantity: 3,
    reasonCode: 'fixture',
    reasonText: 'Used three',
  });
  assert.equal(codeOf(() => returnStock(db, admin, {
    idempotencyKey: 'no-ref',
    quantityDelta: 1,
    relatedMovementId: 'not-a-movement',
    reasonCode: 'fixture',
    reasonText: 'Missing consume',
  })), 'not_found');
  const receive = db.one(`SELECT id FROM stock_movements WHERE part_id = ? AND movement_type = 'receive'`, [part.id]) as { id: string };
  assert.equal(codeOf(() => returnStock(db, admin, {
    idempotencyKey: 'bad-ref',
    quantityDelta: 1,
    relatedMovementId: receive.id,
    reasonCode: 'fixture',
    reasonText: 'Not a consume',
  })), 'return_reference');
  const stockBefore = onHand(db, part.id);
  const movementsBefore = counts(db).movements;
  assert.equal(codeOf(() => returnStock(db, admin, {
    idempotencyKey: 'too-many',
    quantityDelta: 4,
    relatedMovementId: consumed.id,
    reasonCode: 'fixture',
    reasonText: 'More than went out',
  })), 'over_return');
  assert.equal(onHand(db, part.id), stockBefore);
  assert.equal(counts(db).movements, movementsBefore);

  returnStock(db, admin, {
    idempotencyKey: 'partial-1',
    quantityDelta: 1,
    relatedMovementId: consumed.id,
    reasonCode: 'fixture',
    reasonText: 'One came back',
  });
  returnStock(db, admin, {
    idempotencyKey: 'partial-2',
    quantityDelta: 2,
    relatedMovementId: consumed.id,
    reasonCode: 'fixture',
    reasonText: 'The rest came back',
  });
  assert.equal(onHand(db, part.id), 4);
  assert.equal(codeOf(() => returnStock(db, admin, {
    idempotencyKey: 'partial-3',
    quantityDelta: 1,
    relatedMovementId: consumed.id,
    reasonCode: 'fixture',
    reasonText: 'Nothing left out',
  })), 'over_return');
  assert.equal(onHand(db, part.id), 4);
  db.close();
});

test('serialized returns happen once per cycle as used, and a pending corner is not ready', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = approvedCounted(db, 'FIXTURE-UNIT');
  const received = receiveSerializedUnit(db, admin, {
    idempotencyKey: 'unit-in',
    partId: part.id,
    condition: 'new',
    reasonCode: 'fixture',
    reasonText: 'Received a fixture unit',
    usageCount: 3,
    usageLabel: 'fixture cycles',
  });
  assert.equal(serializedOnHand(db, part.id), 1);
  const mounted = consumeSerializedUnit(db, admin, {
    idempotencyKey: 'unit-on',
    stockUnitId: received.unit.id,
    vehicleId,
    wheelCorner: 'LF',
    reasonCode: 'fixture',
    reasonText: 'Mounted',
  });
  assert.equal(serializedOnHand(db, part.id), 0);
  assert.equal((db.one('SELECT state FROM stock_units WHERE id = ?', [received.unit.id]) as { state: string }).state, 'installed');
  const removed = removeSerializedUnit(db, admin, {
    idempotencyKey: 'unit-off',
    stockUnitId: received.unit.id,
    vehicleId,
    wheelCorner: 'LF',
    removalReasonCode: 'other',
    removalReasonDetail: 'Off the car',
  });
  const pending = db.one('SELECT state, condition, usage_count FROM stock_units WHERE id = ?', [received.unit.id]) as {
    state: string;
    condition: string;
    usage_count: number;
  };
  assert.equal(pending.state, 'removed - pending disposition');
  assert.equal(pending.usage_count, 3);
  assert.equal(serializedOnHand(db, part.id), 0);
  assert.equal(cornerReady(db, vehicleId, 'LF'), false);
  assert.equal(cornerReady(db, vehicleId, 'RF'), true);
  const assessment = assessVehicle(db, vehicleId);
  assert.equal(assessment.readiness.blocksReady, true);
  assert.equal(assessment.readiness.reasons.some((reason) => reason.startsWith('LF is not ready')), true);

  const eventsBefore = counts(db).events;
  assert.equal(codeOf(() => returnStock(db, admin, {
    idempotencyKey: 'over-unit',
    quantityDelta: 2,
    relatedMovementId: mounted.id,
    relatedStockEventId: removed.eventId,
    stockUnitId: received.unit.id,
    reasonCode: 'fixture',
    reasonText: 'Too many',
  })), 'over_return');
  assert.equal(codeOf(() => returnStock(db, actor(db, 'crew'), {
    idempotencyKey: 'crew-return',
    quantityDelta: 1,
    relatedMovementId: mounted.id,
    relatedStockEventId: removed.eventId,
    stockUnitId: received.unit.id,
    reasonCode: 'fixture',
    reasonText: 'Crew cannot return',
  })), 'forbidden');
  const cameBack = returnStock(db, admin, {
    idempotencyKey: 'unit-back',
    quantityDelta: 1,
    relatedMovementId: mounted.id,
    relatedStockEventId: removed.eventId,
    stockUnitId: received.unit.id,
    reasonCode: 'fixture',
    reasonText: 'Back as used',
  });
  const afterReturn = db.one('SELECT id, state, condition, usage_count FROM stock_units WHERE id = ?', [received.unit.id]) as {
    id: string;
    state: string;
    condition: string;
    usage_count: number;
  };
  assert.equal(afterReturn.id, received.unit.id);
  assert.equal(afterReturn.state, 'in_stock');
  assert.equal(afterReturn.condition, 'used');
  assert.equal(afterReturn.usage_count, 3);
  assert.equal(counts(db).events, eventsBefore);
  assert.equal(cameBack.related_movement_id, mounted.id);
  assert.equal(cameBack.related_stock_event_id, removed.eventId);
  assert.equal(cornerReady(db, vehicleId, 'LF'), false);
  assert.equal(codeOf(() => returnStock(db, admin, {
    idempotencyKey: 'unit-back-again',
    quantityDelta: 1,
    relatedMovementId: mounted.id,
    relatedStockEventId: removed.eventId,
    stockUnitId: received.unit.id,
    reasonCode: 'fixture',
    reasonText: 'Second return of the same cycle',
  })), 'double_return');

  consumeSerializedUnit(db, admin, {
    idempotencyKey: 'unit-on-2',
    stockUnitId: received.unit.id,
    vehicleId,
    wheelCorner: 'LF',
    reasonCode: 'fixture',
    reasonText: 'Mounted again',
  });
  assert.equal(cornerReady(db, vehicleId, 'LF'), true);
  const removedAgain = removeSerializedUnit(db, admin, {
    idempotencyKey: 'unit-off-2',
    stockUnitId: received.unit.id,
    vehicleId,
    wheelCorner: 'LF',
    removalReasonCode: 'other',
    removalReasonDetail: 'Off again',
  });
  const secondConsume = db.one(
    `SELECT id FROM stock_movements WHERE stock_unit_id = ? AND movement_type = 'consume' ORDER BY rowid DESC LIMIT 1`,
    [received.unit.id],
  ) as { id: string };
  assert.equal(codeOf(() => returnStock(db, admin, {
    idempotencyKey: 'old-consume-new-removal',
    quantityDelta: 1,
    relatedMovementId: mounted.id,
    relatedStockEventId: removedAgain.eventId,
    stockUnitId: received.unit.id,
    reasonCode: 'fixture',
    reasonText: 'Earlier consume',
  })), 'cycle_mismatch');
  assert.equal(codeOf(() => returnStock(db, admin, {
    idempotencyKey: 'new-consume-old-removal',
    quantityDelta: 1,
    relatedMovementId: secondConsume.id,
    relatedStockEventId: removed.eventId,
    stockUnitId: received.unit.id,
    reasonCode: 'fixture',
    reasonText: 'Earlier removal',
  })), 'cycle_mismatch');
  returnStock(db, admin, {
    idempotencyKey: 'unit-back-2',
    quantityDelta: 1,
    relatedMovementId: secondConsume.id,
    relatedStockEventId: removedAgain.eventId,
    stockUnitId: received.unit.id,
    reasonCode: 'fixture',
    reasonText: 'Second cycle came back',
  });
  assert.equal(codeOf(() => returnStock(db, admin, {
    idempotencyKey: 'old-cycle-again',
    quantityDelta: 1,
    relatedMovementId: mounted.id,
    relatedStockEventId: removed.eventId,
    stockUnitId: received.unit.id,
    reasonCode: 'fixture',
    reasonText: 'First cycle again',
  })), 'double_return');
  assert.equal((db.one('SELECT condition FROM stock_units WHERE id = ?', [received.unit.id]) as { condition: string }).condition, 'used');
  db.close();
});

test('pending disposition scraps, and retired is an audited admin action from in-stock only', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = approvedCounted(db, 'FIXTURE-END');
  const first = receiveSerializedUnit(db, admin, {
    idempotencyKey: 'end-1',
    partId: part.id,
    condition: 'used',
    reasonCode: 'fixture',
    reasonText: 'First unit',
  });
  assert.equal(codeOf(() => scrapStock(db, admin, {
    idempotencyKey: 'scrap-stocked',
    stockUnitId: first.unit.id,
    reasonCode: 'fixture',
    reasonText: 'Still in stock',
  })), 'pending_disposition');
  consumeSerializedUnit(db, admin, {
    idempotencyKey: 'end-on',
    stockUnitId: first.unit.id,
    vehicleId,
    wheelCorner: 'RR',
    reasonCode: 'fixture',
    reasonText: 'Mounted',
  });
  removeSerializedUnit(db, admin, {
    idempotencyKey: 'end-off',
    stockUnitId: first.unit.id,
    vehicleId,
    wheelCorner: 'RR',
    removalReasonCode: 'other',
    removalReasonDetail: 'Pending',
  });
  assert.equal(codeOf(() => retireStockUnit(db, admin, {
    idempotencyKey: 'retire-pending',
    stockUnitId: first.unit.id,
    reasonText: 'Not from pending',
  })), 'pending_disposition');
  const scrapped = scrapStock(db, admin, {
    idempotencyKey: 'scrap-pending',
    stockUnitId: first.unit.id,
    reasonCode: 'fixture',
    reasonText: 'Scrapped off the car',
  });
  assert.equal(scrapped.quantity_delta, 0);
  assert.equal((db.one('SELECT state FROM stock_units WHERE id = ?', [first.unit.id]) as { state: string }).state, 'scrapped');
  assert.equal(serializedOnHand(db, part.id), 0);

  const second = receiveSerializedUnit(db, admin, {
    idempotencyKey: 'end-2',
    partId: part.id,
    condition: 'new',
    reasonCode: 'fixture',
    reasonText: 'Second unit',
  });
  const retired = retireStockUnit(db, admin, {
    idempotencyKey: 'retire-stocked',
    stockUnitId: second.unit.id,
    reasonText: 'Explicit admin retirement',
  });
  assert.equal(retired.movement_type, 'adjust');
  assert.equal(retired.reason_code, 'retired');
  assert.equal((db.one('SELECT state FROM stock_units WHERE id = ?', [second.unit.id]) as { state: string }).state, 'retired');
  assert.equal(serializedOnHand(db, part.id), 0);
  const retirement = db.one(
    `SELECT action FROM audit_records WHERE entity_id = ? AND action = 'stock_unit_retired'`,
    [second.unit.id],
  ) as { action: string };
  assert.equal(retirement.action, 'stock_unit_retired');
  db.close();
});

test('restore rejects the ledger violations before any write', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const crew = actor(db, 'crew');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const studs = createPart(db, admin, {
    catalogNumber: 'FIXTURE-BAG',
    description: 'fixture sealed sets',
    unitOfMeasure: 'sealed set of 5',
    category: 'wheel-stud',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'sealed_stud_set',
  });
  approveCatalogItem(db, admin, studs.id, 'Test fixture approval. Not a real source.');
  const bag = createKit(db, admin, { partId: studs.id, humanLabel: 'BAG-R', location: '', notes: '' });
  const consumed = consumeSealedKit(db, admin, {
    idempotencyKey: 'restore-consume',
    kitId: bag.id,
    vehicleId,
    reasonCode: 'fixture',
    reasonText: 'Consumed for a correction',
  });
  postConsumeCorrection(db, admin, {
    idempotencyKey: 'restore-fix',
    relatedMovementId: consumed.id,
    reasonText: 'Put the bag back',
  });
  const counted = approvedCounted(db, 'FIXTURE-RESTORE');
  recordStockMovement(db, admin, { partId: counted.id, movementType: 'receive', quantityDelta: 3, notes: 'fixture' });
  const countedConsume = consumeCounted(db, admin, {
    idempotencyKey: 'restore-count',
    partId: counted.id,
    vehicleId,
    quantity: 2,
    reasonCode: 'fixture',
    reasonText: 'Counted consume',
  });
  returnStock(db, admin, {
    idempotencyKey: 'restore-return',
    quantityDelta: 1,
    relatedMovementId: countedConsume.id,
    reasonCode: 'fixture',
    reasonText: 'Partial return',
  });
  const unitPart = approvedCounted(db, 'FIXTURE-RESTORE-UNIT');
  const unit = receiveSerializedUnit(db, admin, {
    idempotencyKey: 'restore-unit',
    partId: unitPart.id,
    condition: 'new',
    reasonCode: 'fixture',
    reasonText: 'Unit',
  });
  const mounted = consumeSerializedUnit(db, admin, {
    idempotencyKey: 'restore-mount',
    stockUnitId: unit.unit.id,
    vehicleId,
    wheelCorner: 'RF',
    reasonCode: 'fixture',
    reasonText: 'Mount',
  });
  const removed = removeSerializedUnit(db, admin, {
    idempotencyKey: 'restore-remove',
    stockUnitId: unit.unit.id,
    vehicleId,
    wheelCorner: 'RF',
    removalReasonCode: 'other',
    removalReasonDetail: 'Off',
  });
  returnStock(db, admin, {
    idempotencyKey: 'restore-unit-return',
    quantityDelta: 1,
    relatedMovementId: mounted.id,
    relatedStockEventId: removed.eventId,
    stockUnitId: unit.unit.id,
    reasonCode: 'fixture',
    reasonText: 'Returned',
  });
  const scrappedUnit = receiveSerializedUnit(db, admin, {
    idempotencyKey: 'restore-scrap-unit',
    partId: unitPart.id,
    condition: 'used',
    reasonCode: 'fixture',
    reasonText: 'To scrap',
  });
  consumeSerializedUnit(db, admin, {
    idempotencyKey: 'restore-scrap-mount',
    stockUnitId: scrappedUnit.unit.id,
    vehicleId,
    wheelCorner: 'LR',
    reasonCode: 'fixture',
    reasonText: 'Mount to scrap',
  });
  removeSerializedUnit(db, admin, {
    idempotencyKey: 'restore-scrap-remove',
    stockUnitId: scrappedUnit.unit.id,
    vehicleId,
    wheelCorner: 'LR',
    removalReasonCode: 'other',
    removalReasonDetail: 'Pending scrap',
  });
  scrapStock(db, admin, {
    idempotencyKey: 'restore-scrap',
    stockUnitId: scrappedUnit.unit.id,
    reasonCode: 'fixture',
    reasonText: 'Scrapped',
  });
  const retiredUnit = receiveSerializedUnit(db, admin, {
    idempotencyKey: 'restore-retire-unit',
    partId: unitPart.id,
    condition: 'new',
    reasonCode: 'fixture',
    reasonText: 'To retire',
  });
  retireStockUnit(db, admin, {
    idempotencyKey: 'restore-retire',
    stockUnitId: retiredUnit.unit.id,
    reasonText: 'Retired for the backup',
  });

  const base = exportSnapshot(db);
  const empty = openDatabase(':memory:');
  restoreSnapshot(empty, base, { actorUserId: admin.id, note: 'valid' });
  const restoredAudit = empty.one(`SELECT after_json FROM audit_records WHERE action = 'backup_restored'`) as { after_json: string };
  assert.equal(JSON.parse(restoredAudit.after_json).archive_reference, 'none - store was empty');
  assert.equal((empty.one('SELECT state FROM stock_units WHERE id = ?', [unit.unit.id]) as { state: string }).state, 'in_stock');
  empty.close();

  const negative = structuredClone(base);
  negative.tables.stock_movements.push({
    ...negative.tables.stock_movements[0],
    id: 'neg-move',
    idempotency_key: 'neg-move',
    movement_type: 'adjust',
    quantity_delta: -20,
    authorized_negative_exception: 1,
    reason_code: 'fixture',
    reason_text: 'below zero',
    related_movement_id: null,
    related_stock_event_id: null,
  });
  rejectRestore(db, negative, 'negative_stock');

  const loose = structuredClone(base);
  loose.tables.stock_movements.push({
    ...loose.tables.stock_movements.find((row) => row.movement_type === 'receive' && row.part_id === counted.id),
    id: 'loose-consume',
    idempotency_key: 'loose-consume',
    movement_type: 'consume',
    quantity_delta: -1,
    maintenance_transaction_id: null,
    related_movement_id: null,
  });
  rejectRestore(db, loose, 'consume_without_commit');

  const noRef = structuredClone(base);
  noRef.tables.stock_movements.push({
    ...noRef.tables.stock_movements.find((row) => row.id === countedConsume.id),
    id: 'return-no-ref',
    idempotency_key: 'return-no-ref',
    movement_type: 'return',
    quantity_delta: 1,
    related_movement_id: null,
    kit_id: null,
    stock_unit_id: null,
    reason_code: 'fixture',
    reason_text: 'no consume',
  });
  rejectRestore(db, noRef, 'return_reference');

  const over = structuredClone(base);
  const partial = over.tables.stock_movements.find((row) => row.idempotency_key === 'restore-return');
  assert.ok(partial);
  partial.quantity_delta = 5;
  rejectRestore(db, over, 'over_return');

  const doubled = structuredClone(base);
  const unitReturn = doubled.tables.stock_movements.find((row) => row.idempotency_key === 'restore-unit-return');
  assert.ok(unitReturn);
  doubled.tables.stock_movements.push({ ...unitReturn, id: 'second-return', idempotency_key: 'second-return' });
  rejectRestore(db, doubled, 'double_return');

  const outside = structuredClone(base);
  const outsideReturn = outside.tables.stock_movements.find((row) => row.idempotency_key === 'restore-unit-return');
  const installEvent = outside.tables.stock_events.find((row) => row.event_kind === 'installation' && row.stock_unit_id === unit.unit.id);
  assert.ok(outsideReturn && installEvent);
  outsideReturn.related_stock_event_id = installEvent.id;
  rejectRestore(db, outside, 'cycle_mismatch');

  const sealedReturn = structuredClone(base);
  sealedReturn.tables.stock_movements.push({
    ...sealedReturn.tables.stock_movements.find((row) => row.id === consumed.id),
    id: 'sealed-return',
    idempotency_key: 'sealed-return',
    movement_type: 'return',
    quantity_delta: 1,
    related_movement_id: consumed.id,
    reason_code: 'fixture',
    reason_text: 'sealed return',
    maintenance_transaction_id: null,
  });
  rejectRestore(db, sealedReturn, 'sealed_kit_return');

  const installedBag = studFixture(db, 'restore-installed');
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'restore-install',
    vehicleId: installedBag.vehicle.id,
    ruleId: installedBag.rule.id,
    kind: 'initial_installation',
    payload: studPayload(installedBag.kit, admin.id),
  });
  commitTransaction(db, admin, draft.id);
  const installedBase = exportSnapshot(db);
  const installedConsume = installedBase.tables.stock_movements.find((row) => row.kit_id === installedBag.kit.id && row.movement_type === 'consume');
  assert.ok(installedConsume);
  const installedReturn = structuredClone(installedBase);
  installedReturn.tables.stock_movements.push({
    ...installedConsume,
    id: 'installed-return',
    idempotency_key: 'installed-return',
    movement_type: 'return',
    quantity_delta: 1,
    related_movement_id: installedConsume.id,
    reason_code: 'fixture',
    reason_text: 'installed bag',
    maintenance_transaction_id: null,
  });
  rejectRestore(db, installedReturn, 'sealed_kit_return');

  const badFix = structuredClone(base);
  const fix = badFix.tables.stock_movements.find((row) => row.reason_code === 'consume_correction');
  assert.ok(fix);
  badFix.tables.stock_movements.push({ ...fix, id: 'second-fix', idempotency_key: 'second-fix' });
  rejectRestore(db, badFix, 'consume_correction');

  const missingLink = structuredClone(base);
  const unlinked = missingLink.tables.stock_movements.find((row) => row.reason_code === 'consume_correction');
  assert.ok(unlinked);
  unlinked.related_movement_id = null;
  rejectRestore(db, missingLink, 'consume_correction');

  const blankReason = structuredClone(base);
  const unspoken = blankReason.tables.stock_movements.find((row) => row.reason_code === 'consume_correction');
  assert.ok(unspoken);
  unspoken.reason_text = ' ';
  rejectRestore(db, blankReason, 'consume_correction');

  const crewFix = structuredClone(base);
  const byCrew = crewFix.tables.stock_movements.find((row) => row.reason_code === 'consume_correction');
  assert.ok(byCrew);
  byCrew.actor_user_id = crew.id;
  rejectRestore(db, crewFix, 'consume_correction');

  const afterInstall = structuredClone(installedBase);
  const installConsume = afterInstall.tables.stock_movements.find((row) => row.kit_id === installedBag.kit.id && row.movement_type === 'consume');
  assert.ok(installConsume);
  afterInstall.tables.stock_movements.push({
    ...installConsume,
    id: 'fix-after-install',
    idempotency_key: 'fix-after-install',
    movement_type: 'adjust',
    quantity_delta: 1,
    reason_code: 'consume_correction',
    reason_text: 'after the bag was installed',
    related_movement_id: installConsume.id,
    related_stock_event_id: null,
    maintenance_transaction_id: null,
    actor_user_id: admin.id,
  });
  rejectRestore(db, afterInstall, 'consume_correction');

  const scrappedBack = structuredClone(base);
  const scrappedRow = scrappedBack.tables.stock_units.find((row) => row.id === scrappedUnit.unit.id);
  assert.ok(scrappedRow);
  scrappedRow.state = 'in_stock';
  rejectRestore(db, scrappedBack, 'scrapped_in_stock');

  const retiredBack = structuredClone(base);
  const retiredRow = retiredBack.tables.stock_units.find((row) => row.id === retiredUnit.unit.id);
  assert.ok(retiredRow);
  retiredRow.state = 'in_stock';
  rejectRestore(db, retiredBack, 'retired_in_stock');

  const broken = structuredClone(base);
  broken.tables.audit_records[0].after_json = 'not-json';
  rejectRestore(db, broken, 'audit_history');

  const missingArchive = structuredClone(base);
  missingArchive.tables.audit_records.push({
    ...missingArchive.tables.audit_records[0],
    id: 'restore-audit',
    action: 'backup_restored',
    entity_type: 'database',
    entity_id: 'schema',
    after_json: '{}',
    before_json: null,
  });
  rejectRestore(db, missingArchive, 'archive_reference');
  db.close();
});

test('a scrapped bag cannot be put back by a consume correction', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const { kit } = studFixture(db, 'scrap-fix');
  const consumed = consumeSealedKit(db, admin, {
    idempotencyKey: 'scrap-fix-consume',
    kitId: kit.id,
    vehicleId,
    reasonCode: 'fixture',
    reasonText: 'Consumed then scrapped',
  });
  scrapStock(db, admin, {
    idempotencyKey: 'scrap-fix-scrap',
    kitId: kit.id,
    reasonCode: 'fixture',
    reasonText: 'Bag is gone',
  });
  const before = counts(db);
  assert.equal(codeOf(() => postConsumeCorrection(db, admin, {
    idempotencyKey: 'scrap-fix-correct',
    relatedMovementId: consumed.id,
    reasonText: 'Trying to resurrect the bag',
  })), 'consume_correction');
  assert.equal(onHand(db, kit.partId), 0);
  assert.notEqual((db.one('SELECT status FROM kits WHERE id = ?', [kit.id]) as { status: string }).status, 'sealed');
  assert.equal(counts(db).movements, before.movements);
  assert.throws(() => db.run(
    `INSERT INTO stock_movements (
      id, part_id, kit_id, movement_type, quantity_delta, reason_code, reason_text,
      related_movement_id, notes, actor_user_id, created_at
    ) VALUES (?, ?, ?, 'adjust', 1, 'consume_correction', 'raw resurrect', ?, '', ?, ?)`,
    [newId(), kit.partId, kit.id, consumed.id, admin.id, new Date().toISOString()],
  ), /consume correction is not allowed/);
  assert.equal(onHand(db, kit.partId), 0);
  assert.notEqual((db.one('SELECT status FROM kits WHERE id = ?', [kit.id]) as { status: string }).status, 'sealed');
  db.close();
});

test('a refused correction, return, or scrap writes a rejection audit and no ledger row', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const crew = actor(db, 'crew');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = approvedCounted(db, 'FIXTURE-AUDIT');
  recordStockMovement(db, admin, { partId: part.id, movementType: 'receive', quantityDelta: 2, notes: 'fixture' });
  const consumed = consumeCounted(db, admin, {
    idempotencyKey: 'audit-consume',
    partId: part.id,
    vehicleId,
    quantity: 1,
    reasonCode: 'fixture',
    reasonText: 'One out',
  });
  const before = counts(db);
  assert.equal(codeOf(() => returnStock(db, crew, {
    idempotencyKey: 'crew-return',
    quantityDelta: 1,
    relatedMovementId: consumed.id,
    reasonCode: 'fixture',
    reasonText: 'crew return',
  })), 'forbidden');
  assert.equal(codeOf(() => scrapStock(db, crew, {
    idempotencyKey: 'crew-scrap',
    stockUnitId: 'missing-unit',
    reasonCode: 'fixture',
    reasonText: 'crew scrap',
  })), 'forbidden');
  assert.equal(codeOf(() => returnStock(db, admin, {
    idempotencyKey: 'bad-link',
    quantityDelta: 1,
    relatedMovementId: consumed.id + '-no',
    reasonCode: 'fixture',
    reasonText: 'not a consume',
  })), 'not_found');
  assert.equal(counts(db).movements, before.movements);
  assert.equal(counts(db).units, before.units);
  assert.equal(counts(db).events, before.events);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM audit_records WHERE action = 'stock_return_rejected'`) as { c: number }).c, 2);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM audit_records WHERE action = 'stock_scrap_rejected'`) as { c: number }).c, 1);
  assert.equal(onHand(db, part.id), 1);
  db.close();
});

test('an adjust without a reason is refused', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const part = approvedCounted(db, 'FIXTURE-REASON');
  recordStockMovement(db, admin, { partId: part.id, movementType: 'receive', quantityDelta: 2, notes: 'fixture' });
  assert.equal(codeOf(() => recordStockMovement(db, admin, {
    partId: part.id,
    movementType: 'adjust',
    quantityDelta: -1,
    notes: '',
  })), 'validation');
  assert.equal(onHand(db, part.id), 2);
  db.close();
});

test('removing a serialized unit from the wrong corner is refused', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = approvedCounted(db, 'FIXTURE-CORNER');
  const received = receiveSerializedUnit(db, admin, {
    idempotencyKey: 'corner-in',
    partId: part.id,
    condition: 'new',
    reasonCode: 'fixture',
    reasonText: 'One unit',
  });
  consumeSerializedUnit(db, admin, {
    idempotencyKey: 'corner-on',
    stockUnitId: received.unit.id,
    vehicleId,
    wheelCorner: 'LF',
    reasonCode: 'fixture',
    reasonText: 'Mounted left front',
  });
  assert.equal(codeOf(() => removeSerializedUnit(db, admin, {
    idempotencyKey: 'corner-off',
    stockUnitId: received.unit.id,
    vehicleId,
    wheelCorner: 'RR',
    removalReasonCode: 'other',
    removalReasonDetail: 'Wrong corner',
  })), 'conflict');
  assert.equal((db.one('SELECT state FROM stock_units WHERE id = ?', [received.unit.id]) as { state: string }).state, 'installed');
  db.close();
});

test('a corner that already holds a serialized unit rejects a second one', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = approvedCounted(db, 'FIXTURE-SLOT');
  const first = receiveSerializedUnit(db, admin, {
    idempotencyKey: 'slot-1',
    partId: part.id,
    condition: 'new',
    reasonCode: 'fixture',
    reasonText: 'First',
  });
  const second = receiveSerializedUnit(db, admin, {
    idempotencyKey: 'slot-2',
    partId: part.id,
    condition: 'new',
    reasonCode: 'fixture',
    reasonText: 'Second',
  });
  consumeSerializedUnit(db, admin, {
    idempotencyKey: 'slot-on-1',
    stockUnitId: first.unit.id,
    vehicleId,
    wheelCorner: 'LF',
    reasonCode: 'fixture',
    reasonText: 'First occupies the corner',
  });
  assert.equal(codeOf(() => consumeSerializedUnit(db, admin, {
    idempotencyKey: 'slot-on-2',
    stockUnitId: second.unit.id,
    vehicleId,
    wheelCorner: 'LF',
    reasonCode: 'fixture',
    reasonText: 'Second should not fit',
  })), 'conflict');
  assert.equal((db.one('SELECT state FROM stock_units WHERE id = ?', [second.unit.id]) as { state: string }).state, 'in_stock');
  db.close();
});

test('an unapproved catalog item cannot be consumed', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = countedPart(db, 'FIXTURE-DRAFT');
  const beforeReceive = counts(db);
  assert.equal(codeOf(() => recordStockMovement(db, admin, {
    partId: part.id,
    movementType: 'receive',
    quantityDelta: 1,
    notes: 'fixture',
  })), 'catalog_not_approved');
  assert.equal(counts(db).movements, beforeReceive.movements);
  approveCatalogItem(db, admin, part.id, 'Test fixture approval. Not a real source.');
  recordStockMovement(db, admin, { partId: part.id, movementType: 'receive', quantityDelta: 1, notes: 'fixture' });
  db.run(`UPDATE parts SET catalog_status = 'draft' WHERE id = ?`, [part.id]);
  const before = counts(db);
  assert.equal(codeOf(() => consumeCounted(db, admin, {
    idempotencyKey: 'draft-consume',
    partId: part.id,
    vehicleId,
    quantity: 1,
    reasonCode: 'fixture',
    reasonText: 'Should fail closed',
  })), 'catalog_not_approved');
  assert.equal(onHand(db, part.id), 1);
  assert.equal(counts(db).movements, before.movements);
  db.close();
});

test('an empty correction or return link is audited and writes no ledger row', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const before = counts(db);
  assert.equal(codeOf(() => postConsumeCorrection(db, admin, {
    idempotencyKey: 'empty-correction',
    relatedMovementId: '   ',
    reasonText: 'No consume named',
  })), 'validation');
  assert.equal(codeOf(() => returnStock(db, admin, {
    idempotencyKey: 'empty-return',
    quantityDelta: 1,
    relatedMovementId: '',
    reasonCode: 'fixture',
    reasonText: 'No consume named',
  })), 'validation');
  assert.equal(counts(db).movements, before.movements);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM audit_records WHERE action = 'consume_correction_rejected'`) as { c: number }).c, 1);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM audit_records WHERE action = 'stock_return_rejected'`) as { c: number }).c, 1);
  db.close();
});

test('a missing or bogus removal event link is audited and writes no return', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = approvedCounted(db, 'FIXTURE-LINK');
  const received = receiveSerializedUnit(db, admin, {
    idempotencyKey: 'link-in',
    partId: part.id,
    condition: 'new',
    reasonCode: 'fixture',
    reasonText: 'One unit',
  });
  const mounted = consumeSerializedUnit(db, admin, {
    idempotencyKey: 'link-on',
    stockUnitId: received.unit.id,
    vehicleId,
    wheelCorner: 'LF',
    reasonCode: 'fixture',
    reasonText: 'Mounted',
  });
  const removed = removeSerializedUnit(db, admin, {
    idempotencyKey: 'link-off',
    stockUnitId: received.unit.id,
    vehicleId,
    wheelCorner: 'LF',
    removalReasonCode: 'other',
    removalReasonDetail: 'Off the car',
  });
  const before = counts(db);
  assert.equal(codeOf(() => returnStock(db, admin, {
    idempotencyKey: 'link-missing',
    quantityDelta: 1,
    relatedMovementId: mounted.id,
    stockUnitId: received.unit.id,
    reasonCode: 'fixture',
    reasonText: 'No removal named',
  })), 'return_reference');
  assert.equal(codeOf(() => returnStock(db, admin, {
    idempotencyKey: 'link-bogus',
    quantityDelta: 1,
    relatedMovementId: mounted.id,
    relatedStockEventId: 'not-a-removal',
    stockUnitId: received.unit.id,
    reasonCode: 'fixture',
    reasonText: 'Bogus removal',
  })), 'cycle_mismatch');
  assert.equal(counts(db).movements, before.movements);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM audit_records WHERE action = 'stock_return_rejected'`) as { c: number }).c, 2);
  assert.equal((db.one(`SELECT state FROM stock_units WHERE id = ?`, [received.unit.id]) as { state: string }).state, 'removed - pending disposition');
  assert.ok(removed.eventId);
  db.close();
});
