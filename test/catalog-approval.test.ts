import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checksumTables, exportSnapshot, restoreSnapshot, type Snapshot } from '../src/backup.ts';
import { applyGenericWork, applyTopUp, createLooseComponent, linkPartCategory, validateTopUpPayload } from '../src/component-work.ts';
import { openDatabase } from '../src/db.ts';
import { AppError } from '../src/errors.ts';
import { approveCatalogItem, createPart, onHand, recordStockMovement, setPartCatalogNumber } from '../src/inventory.ts';
import { receiveSerializedUnit } from '../src/ledger.ts';
import { commitTransaction, createDraftTransaction, createRule, getRule, updateRule } from '../src/maintenance.ts';
import { actor, api, login, tempDb, withServer } from './helpers.ts';

const source = 'Test fixture approval. Not a real source.';

function ruleBody(partId: string | null, ruleKind: 'vehicle' | 'sealed_stud_set') {
  return {
    name: 'Fixture rule',
    partId,
    category: '',
    action: 'inspect' as const,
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
    requiredSignoffs: [],
    procedureSource: 'Team notes',
    procedureRevision: 'v0',
    sourceType: 'team policy',
    policyText: '',
    lifeRequirement: 'not stated' as const,
    ruleKind,
    safetyCritical: false,
    ruleStatus: 'active' as const,
    illustrativeDraft: false,
  };
}

test('editing an approved part number resets approval to draft and keeps the old source in the audit', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const part = createPart(db, admin, {
    catalogNumber: 'FIXTURE-OLD',
    description: 'Fixture counted item',
    unitOfMeasure: 'each',
    category: 'spare',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });
  approveCatalogItem(db, admin, part.id, source);
  const updated = setPartCatalogNumber(db, admin, part.id, 'FIXTURE-NEW');
  assert.equal(updated.catalogNumber, 'FIXTURE-NEW');
  assert.equal(updated.catalogStatus, 'draft');
  assert.equal(updated.approvalSource, source);
  const audit = db.one(
    `SELECT before_json, after_json FROM audit_records WHERE entity_id = ? AND action = 'part_updated' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    [part.id],
  ) as { before_json: string; after_json: string };
  const before = JSON.parse(audit.before_json) as { catalogStatus: string; approvalSource: string; catalogNumber: string };
  const after = JSON.parse(audit.after_json) as { catalogStatus: string; approvalSource: string };
  assert.equal(before.catalogNumber, 'FIXTURE-OLD');
  assert.equal(before.catalogStatus, 'approved');
  assert.equal(before.approvalSource, source);
  assert.equal(after.catalogStatus, 'draft');
  assert.equal(after.approvalSource, source);
  const again = approveCatalogItem(db, admin, part.id, 'A later approval source. Not a real source.');
  assert.equal(again.catalogStatus, 'approved');
  const reapproved = db.one(
    `SELECT before_json FROM audit_records WHERE entity_id = ? AND action = 'catalog_approved' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    [part.id],
  ) as { before_json: string };
  assert.equal(JSON.parse(reapproved.before_json).approvalSource, source);
  db.close();
});

test('changing an approved part tracking class resets approval to draft', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const part = createPart(db, admin, {
    catalogNumber: 'FIXTURE-TRACK',
    description: 'Fixture counted item',
    unitOfMeasure: 'each',
    category: 'spare',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });
  approveCatalogItem(db, admin, part.id, source);
  const linked = linkPartCategory(db, admin, part.id, { categoryId: 'brake-pads' });
  assert.equal(linked.trackingClass, 'counted');
  assert.equal(linked.catalogStatus, 'draft');
  assert.equal(linked.approvalSource, source);
  const audit = db.one(
    `SELECT before_json, after_json FROM audit_records WHERE entity_id = ? AND action = 'part_tracking_set'`,
    [part.id],
  ) as { before_json: string; after_json: string };
  assert.equal(JSON.parse(audit.before_json).catalogStatus, 'approved');
  assert.equal(JSON.parse(audit.before_json).approvalSource, source);
  assert.equal(JSON.parse(audit.after_json).catalogStatus, 'draft');
  db.close();
});

test('updateRule refuses a stud part on a vehicle rule and writes an audit', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const stud = createPart(db, admin, {
    catalogNumber: null,
    description: 'extended studs',
    unitOfMeasure: 'sealed set of 5',
    category: 'wheel-stud',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'sealed_stud_set',
  });
  const rule = createRule(db, admin, ruleBody(null, 'vehicle'));
  assert.throws(() => updateRule(db, admin, rule.id, ruleBody(stud.id, 'vehicle')), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 409);
    assert.equal(error.code, 'stud_rule_link');
    return true;
  });
  assert.equal(getRule(db, rule.id).part_id, null);
  const audit = db.one(
    `SELECT action, entity_id, after_json FROM audit_records WHERE action = 'rule_update_rejected' AND entity_id = ?`,
    [rule.id],
  ) as { action: string; entity_id: string; after_json: string };
  assert.equal(audit.entity_id, rule.id);
  assert.equal(JSON.parse(audit.after_json).status, 409);
  db.close();
});

test('approve refuses a retired catalog item', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const part = createPart(db, admin, {
    catalogNumber: 'FIXTURE-RETIRED',
    description: 'Fixture counted item',
    unitOfMeasure: 'each',
    category: 'spare',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });
  db.run(`UPDATE parts SET catalog_status = 'retired' WHERE id = ?`, [part.id]);
  assert.throws(() => approveCatalogItem(db, admin, part.id, source), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 409);
    assert.equal(error.code, 'catalog_retired');
    return true;
  });
  assert.equal((db.one(`SELECT catalog_status FROM parts WHERE id = ?`, [part.id]) as { catalog_status: string }).catalog_status, 'retired');
  db.close();
});

test('a crew inventory request with an empty body is an audited 403', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const created = await api(base, adminToken, 'POST', '/api/parts', {
      catalogNumber: 'FIXTURE-CREW',
      description: 'Fixture counted item',
      unitOfMeasure: 'each',
      kitKind: 'none',
    });
    assert.equal(created.status, 201);
    const partId = created.body.part.id as string;
    const approve = await api(base, crewToken, 'POST', `/api/parts/${partId}/approve`, {});
    assert.equal(approve.status, 403);
    const stock = await api(base, crewToken, 'POST', '/api/stock-movements', {});
    assert.equal(stock.status, 403);
    const number = await api(base, crewToken, 'PATCH', `/api/parts/${partId}`, {});
    assert.equal(number.status, 403);
    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    const actions = audit.body.auditRecords.map((row: { action: string }) => row.action);
    assert.equal(actions.includes('catalog_approve_rejected'), true);
    assert.equal(actions.includes('stock_movement_rejected'), true);
    assert.equal(actions.includes('part_update_rejected'), true);
  });
});

function countedInput(catalogNumber: string) {
  return {
    catalogNumber,
    description: 'Fixture counted item',
    unitOfMeasure: 'each',
    category: 'spare',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none' as const,
  };
}

test('a positive adjust of an unapproved catalog item is an audited 409 and a negative adjust or write-off stays allowed', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const part = createPart(db, admin, countedInput('FIXTURE-ADJUST'));
  linkPartCategory(db, admin, part.id, { categoryId: 'brake-pads' });
  approveCatalogItem(db, admin, part.id, source);
  recordStockMovement(db, admin, {
    partId: part.id,
    movementType: 'receive',
    quantityDelta: 3,
    notes: '',
    reason: 'fixture receipt',
  });
  setPartCatalogNumber(db, admin, part.id, 'FIXTURE-ADJUST-2');
  assert.equal((db.one(`SELECT catalog_status FROM parts WHERE id = ?`, [part.id]) as { catalog_status: string }).catalog_status, 'draft');
  recordStockMovement(db, admin, {
    partId: part.id,
    movementType: 'adjust',
    quantityDelta: -1,
    notes: '',
    reason: 'fixture count correction',
  });
  recordStockMovement(db, admin, {
    partId: part.id,
    movementType: 'adjust',
    quantityDelta: -1,
    notes: '',
    reason: 'fixture write-off',
  });
  assert.equal(onHand(db, part.id), 1);
  const movements = (db.one(`SELECT COUNT(*) AS c FROM stock_movements WHERE part_id = ?`, [part.id]) as { c: number }).c;
  assert.throws(() => recordStockMovement(db, admin, {
    partId: part.id,
    movementType: 'adjust',
    quantityDelta: 1,
    notes: '',
    reason: 'fixture increase',
  }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 409);
    assert.equal(error.code, 'catalog_not_approved');
    return true;
  });
  assert.equal(onHand(db, part.id), 1);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM stock_movements WHERE part_id = ?`, [part.id]) as { c: number }).c, movements);
  const rejected = db.one(
    `SELECT after_json FROM audit_records WHERE entity_id = ? AND action = 'stock_adjust_rejected' ORDER BY rowid DESC LIMIT 1`,
    [part.id],
  ) as { after_json: string };
  assert.equal(JSON.parse(rejected.after_json).status, 409);
  db.close();
});

test('changing an approved part category resets it to draft and audits the old status', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const part = createPart(db, admin, countedInput('FIXTURE-CATEGORY'));
  linkPartCategory(db, admin, part.id, { categoryId: 'brake-pads' });
  approveCatalogItem(db, admin, part.id, source);
  const updated = linkPartCategory(db, admin, part.id, { categoryId: 'brake-rotors' });
  assert.equal(updated.categoryId, 'brake-rotors');
  assert.equal(updated.trackingClass, 'counted');
  assert.equal(updated.catalogStatus, 'draft');
  assert.equal(updated.approvalSource, source);
  const audit = db.one(
    `SELECT before_json, after_json FROM audit_records WHERE entity_id = ? AND action = 'part_tracking_set' ORDER BY rowid DESC LIMIT 1`,
    [part.id],
  ) as { before_json: string; after_json: string };
  const before = JSON.parse(audit.before_json) as { catalogStatus: string; categoryId: string };
  const after = JSON.parse(audit.after_json) as { catalogStatus: string; categoryId: string };
  assert.equal(before.categoryId, 'brake-pads');
  assert.equal(before.catalogStatus, 'approved');
  assert.equal(after.categoryId, 'brake-rotors');
  assert.equal(after.catalogStatus, 'draft');
  db.close();
});

test('an unapproved catalog item cannot be received as a serialized unit', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const part = createPart(db, admin, countedInput('FIXTURE-SERIAL'));
  const units = (db.one('SELECT COUNT(*) AS c FROM stock_units') as { c: number }).c;
  const movements = (db.one('SELECT COUNT(*) AS c FROM stock_movements') as { c: number }).c;
  assert.throws(() => receiveSerializedUnit(db, admin, {
    idempotencyKey: 'unapproved-serialized-receive',
    partId: part.id,
    condition: 'new',
    reasonCode: 'fixture',
    reasonText: 'Unapproved serialized receive',
  }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 409);
    assert.equal(error.code, 'catalog_not_approved');
    return true;
  });
  assert.equal((db.one('SELECT COUNT(*) AS c FROM stock_units') as { c: number }).c, units);
  assert.equal((db.one('SELECT COUNT(*) AS c FROM stock_movements') as { c: number }).c, movements);
  db.close();
});

function reseal(snapshot: Snapshot): Snapshot {
  snapshot.checksum = checksumTables(snapshot.tables);
  return snapshot;
}

test('restore refuses an approved part that has no approval source and writes nothing', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const part = createPart(db, admin, countedInput('FIXTURE-RESTORE'));
  approveCatalogItem(db, admin, part.id, source);
  const snapshot = exportSnapshot(db);
  const row = snapshot.tables.parts.find((item) => item.id === part.id);
  assert.ok(row);
  row.approval_source = null;
  const broken = reseal(structuredClone(snapshot));
  const partsBefore = (db.one('SELECT COUNT(*) AS c FROM parts') as { c: number }).c;
  const auditsBefore = (db.one('SELECT COUNT(*) AS c FROM audit_records') as { c: number }).c;
  assert.throws(() => restoreSnapshot(db, broken, { actorUserId: null, note: 'missing source' }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'catalog_approval_source');
    assert.match(error.message, /no approval source/);
    return true;
  });
  assert.equal((db.one('SELECT COUNT(*) AS c FROM parts') as { c: number }).c, partsBefore);
  assert.equal((db.one('SELECT COUNT(*) AS c FROM audit_records') as { c: number }).c, auditsBefore);
  assert.equal((db.one(`SELECT approval_source FROM parts WHERE id = ?`, [part.id]) as { approval_source: string }).approval_source, source);
  const empty = openDatabase(':memory:');
  assert.throws(() => restoreSnapshot(empty, broken, { actorUserId: null, note: 'missing source' }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'catalog_approval_source');
    return true;
  });
  assert.equal((empty.one('SELECT COUNT(*) AS c FROM parts') as { c: number }).c, 0);
  assert.equal((empty.one('SELECT COUNT(*) AS c FROM users') as { c: number }).c, 0);
  empty.close();
  db.close();
});

test('a crew request with malformed JSON to an admin route is an audited 403', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const created = await api(base, adminToken, 'POST', '/api/parts', {
      catalogNumber: 'FIXTURE-JSON',
      description: 'Fixture counted item',
      unitOfMeasure: 'each',
      kitKind: 'none',
    });
    assert.equal(created.status, 201);
    const partId = created.body.part.id as string;
    const crew = await fetch(`${base}/api/parts/${partId}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${crewToken}` },
      body: '{',
    });
    const crewBody = await crew.json() as { error: string };
    assert.equal(crew.status, 403);
    assert.equal(crewBody.error, 'forbidden');
    const admin = await fetch(`${base}/api/parts/${partId}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: '{',
    });
    const adminBody = await admin.json() as { error: string };
    assert.equal(admin.status, 400);
    assert.equal(adminBody.error, 'json');
    const listed = await api(base, adminToken, 'GET', '/api/parts');
    const part = listed.body.parts.find((item: { id: string }) => item.id === partId);
    assert.equal(part.catalogStatus, 'draft');
    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    const rejected = audit.body.auditRecords.find((row: { action: string; entityId: string }) => row.action === 'catalog_approve_rejected' && row.entityId === partId);
    assert.ok(rejected);
    assert.equal(JSON.parse(rejected.afterJson).status, 403);
  });
});

test('restore refuses an approved part that has no part number and writes nothing', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const part = createPart(db, admin, countedInput('FIXTURE-NUMBER'));
  approveCatalogItem(db, admin, part.id, source);
  const snapshot = exportSnapshot(db);
  const row = snapshot.tables.parts.find((item) => item.id === part.id);
  assert.ok(row);
  row.catalog_number = null;
  const broken = reseal(structuredClone(snapshot));
  const partsBefore = (db.one('SELECT COUNT(*) AS c FROM parts') as { c: number }).c;
  const auditsBefore = (db.one('SELECT COUNT(*) AS c FROM audit_records') as { c: number }).c;
  assert.throws(() => restoreSnapshot(db, broken, { actorUserId: null, note: 'missing number' }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'catalog_number');
    assert.match(error.message, /no part number/);
    return true;
  });
  assert.equal((db.one('SELECT COUNT(*) AS c FROM parts') as { c: number }).c, partsBefore);
  assert.equal((db.one('SELECT COUNT(*) AS c FROM audit_records') as { c: number }).c, auditsBefore);
  assert.equal((db.one(`SELECT catalog_number FROM parts WHERE id = ?`, [part.id]) as { catalog_number: string }).catalog_number, 'FIXTURE-NUMBER');
  const empty = openDatabase(':memory:');
  assert.throws(() => restoreSnapshot(empty, broken, { actorUserId: null, note: 'missing number' }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'catalog_number');
    assert.match(error.message, /no part number/);
    return true;
  });
  assert.equal((empty.one('SELECT COUNT(*) AS c FROM parts') as { c: number }).c, 0);
  assert.equal((empty.one('SELECT COUNT(*) AS c FROM users') as { c: number }).c, 0);
  empty.close();
  db.close();
});

test('an unapproved catalog item cannot be consumed by generic maintenance work', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = createPart(db, admin, countedInput('FIXTURE-CONSUME'));
  linkPartCategory(db, admin, part.id, { categoryId: 'brake-pads' });
  approveCatalogItem(db, admin, part.id, source);
  recordStockMovement(db, admin, {
    partId: part.id,
    movementType: 'receive',
    quantityDelta: 1,
    notes: '',
  });
  const component = createLooseComponent(db, admin, { partId: part.id, physicalMark: 'fixture', notes: '' });
  const rule = createRule(db, admin, {
    ...ruleBody(part.id, 'vehicle'),
    name: 'Fixture consume rule',
    category: 'brake-pads',
    action: 'replace',
    ruleStatus: 'active',
  });
  db.run(`UPDATE parts SET catalog_status = 'draft' WHERE id = ?`, [part.id]);
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'unapproved-generic-consume',
    vehicleId,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: {
      partId: part.id,
      position: 'LF-pads',
      quantity: 1,
      componentId: component.id,
      lapReading: 0,
      engineHoursReading: null,
      performedAt: new Date().toISOString(),
      measurements: {},
      signoffs: ['work_completed'],
      notes: '',
    },
  });
  const movements = (db.one('SELECT COUNT(*) AS c FROM stock_movements') as { c: number }).c;
  assert.throws(() => commitTransaction(db, admin, draft.id), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 409);
    assert.equal(error.code, 'catalog_not_approved');
    return true;
  });
  assert.equal(onHand(db, part.id), 1);
  assert.equal((db.one('SELECT COUNT(*) AS c FROM stock_movements') as { c: number }).c, movements);
  assert.equal((db.one('SELECT status FROM components WHERE id = ?', [component.id]) as { status: string }).status, 'in_stock');
  assert.equal((db.one('SELECT status FROM maintenance_transactions WHERE id = ?', [draft.id]) as { status: string }).status, 'draft');
  db.close();
});

test('the generic consume gate refuses an unapproved part before it writes stock', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = createPart(db, admin, countedInput('FIXTURE-GATE'));
  linkPartCategory(db, admin, part.id, { categoryId: 'brake-pads' });
  approveCatalogItem(db, admin, part.id, source);
  recordStockMovement(db, admin, { partId: part.id, movementType: 'receive', quantityDelta: 1, notes: '' });
  db.run(`UPDATE parts SET catalog_status = 'draft' WHERE id = ?`, [part.id]);
  const rule = createRule(db, admin, {
    ...ruleBody(part.id, 'vehicle'),
    name: 'Fixture gate rule',
    category: 'brake-pads',
    action: 'replace',
    ruleStatus: 'active',
  });
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'generic-consume-gate',
    vehicleId,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: {
      partId: part.id,
      position: 'LF-pads',
      quantity: 1,
      performedAt: new Date().toISOString(),
      notes: '',
    },
  });
  db.run(`UPDATE maintenance_transactions SET status = 'committed' WHERE id = ?`, [draft.id]);
  const movements = (db.one('SELECT COUNT(*) AS c FROM stock_movements') as { c: number }).c;
  assert.throws(() => applyGenericWork(db, admin, draft.id, 'initial_installation', {
    partId: part.id,
    position: 'LF-pads',
    quantity: 1,
    performedAt: new Date().toISOString(),
    notes: '',
  }, getRule(db, rule.id), vehicleId), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'catalog_not_approved');
    return true;
  });
  assert.equal((db.one('SELECT COUNT(*) AS c FROM stock_movements') as { c: number }).c, movements);
  db.close();
});

test('a tracking-class-only change on a category with no preset class resets approval to draft', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const part = createPart(db, admin, countedInput('FIXTURE-CLASS'));
  const linked = linkPartCategory(db, admin, part.id, { categoryId: 'suspension', trackingClass: 'counted' });
  assert.equal(linked.categoryId, 'suspension');
  assert.equal(linked.trackingClass, 'counted');
  approveCatalogItem(db, admin, part.id, source);
  const updated = linkPartCategory(db, admin, part.id, { categoryId: 'suspension', trackingClass: 'serialized' });
  assert.equal(updated.categoryId, 'suspension');
  assert.equal(updated.trackingClass, 'serialized');
  assert.equal(updated.catalogStatus, 'draft');
  assert.equal(updated.approvalSource, source);
  const audit = db.one(
    `SELECT before_json, after_json FROM audit_records WHERE entity_id = ? AND action = 'part_tracking_set' ORDER BY rowid DESC LIMIT 1`,
    [part.id],
  ) as { before_json: string; after_json: string };
  const before = JSON.parse(audit.before_json) as { catalogStatus: string; trackingClass: string; categoryId: string };
  const after = JSON.parse(audit.after_json) as { catalogStatus: string; trackingClass: string; categoryId: string };
  assert.equal(before.categoryId, 'suspension');
  assert.equal(before.trackingClass, 'counted');
  assert.equal(before.catalogStatus, 'approved');
  assert.equal(after.categoryId, 'suspension');
  assert.equal(after.trackingClass, 'serialized');
  assert.equal(after.catalogStatus, 'draft');
  db.close();
});

function bulkOil(db: ReturnType<typeof tempDb>, admin: ReturnType<typeof actor>, catalogNumber: string) {
  const part = createPart(db, admin, {
    catalogNumber,
    description: 'Fixture bulk fluid',
    unitOfMeasure: 'quart',
    category: 'fluid',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });
  linkPartCategory(db, admin, part.id, { categoryId: 'engine-oil' });
  approveCatalogItem(db, admin, part.id, source);
  recordStockMovement(db, admin, { partId: part.id, movementType: 'receive', quantityDelta: 2, notes: '' });
  const rule = createRule(db, admin, {
    ...ruleBody(part.id, 'vehicle'),
    name: 'Fixture oil rule',
    category: 'engine-oil',
    action: 'inspect',
    ruleStatus: 'active',
  });
  return { part, rule };
}

function oilPayload(partId: string) {
  return {
    partId,
    position: 'engine',
    quantity: 0.5,
    unit: 'quart',
    performedAt: new Date().toISOString(),
    measurements: {},
    signoffs: ['work_completed'],
    notes: '',
  };
}

test('the top-up validate gate refuses an unapproved bulk part', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const { part, rule } = bulkOil(db, admin, 'FIXTURE-OIL-V');
  db.run(`UPDATE parts SET catalog_status = 'draft' WHERE id = ?`, [part.id]);
  assert.throws(() => validateTopUpPayload(db, oilPayload(part.id), getRule(db, rule.id)), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'catalog_not_approved');
    return true;
  });
  db.close();
});

test('the top-up apply gate refuses an unapproved bulk part before it writes', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const { part, rule } = bulkOil(db, admin, 'FIXTURE-OIL-A');
  db.run(`UPDATE parts SET catalog_status = 'draft' WHERE id = ?`, [part.id]);
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'top-up-apply-gate',
    vehicleId,
    ruleId: rule.id,
    kind: 'top_up',
    payload: oilPayload(part.id),
  });
  db.run(`UPDATE maintenance_transactions SET status = 'committed' WHERE id = ?`, [draft.id]);
  assert.throws(() => applyTopUp(db, admin, draft.id, oilPayload(part.id), vehicleId), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'catalog_not_approved');
    return true;
  });
  assert.equal((db.one('SELECT COUNT(*) AS c FROM top_ups') as { c: number }).c, 0);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM stock_movements WHERE movement_type = 'consume'`) as { c: number }).c, 0);
  db.close();
});

test('the maintenance top-up branch refuses an unapproved part before apply', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = createPart(db, admin, {
    catalogNumber: 'FIXTURE-OIL-M',
    description: 'Fixture bulk fluid',
    unitOfMeasure: 'quart',
    category: 'fluid',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });
  linkPartCategory(db, admin, part.id, { categoryId: 'suspension', trackingClass: 'bulk' });
  approveCatalogItem(db, admin, part.id, source);
  recordStockMovement(db, admin, { partId: part.id, movementType: 'receive', quantityDelta: 2, notes: '' });
  const rule = createRule(db, admin, {
    ...ruleBody(part.id, 'vehicle'),
    name: 'Fixture oil rule',
    category: 'suspension',
    action: 'inspect',
    ruleStatus: 'active',
  });
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'top-up-branch-gate',
    vehicleId,
    ruleId: rule.id,
    kind: 'top_up',
    payload: oilPayload(part.id),
  });
  db.exec(`
    CREATE TRIGGER flip_topup_part_for_gate
    AFTER UPDATE OF status ON maintenance_transactions
    WHEN NEW.status = 'committed' AND NEW.id = '${draft.id}'
    BEGIN
      UPDATE parts SET catalog_status = 'draft', tracking_class = 'counted' WHERE id = '${part.id}';
    END;
  `);
  try {
    assert.throws(() => commitTransaction(db, admin, draft.id), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'catalog_not_approved');
      return true;
    });
  } finally {
    db.exec('DROP TRIGGER IF EXISTS flip_topup_part_for_gate');
  }
  assert.equal((db.one('SELECT status FROM maintenance_transactions WHERE id = ?', [draft.id]) as { status: string }).status, 'draft');
  assert.equal((db.one('SELECT catalog_status FROM parts WHERE id = ?', [part.id]) as { catalog_status: string }).catalog_status, 'approved');
  assert.equal((db.one('SELECT tracking_class FROM parts WHERE id = ?', [part.id]) as { tracking_class: string }).tracking_class, 'bulk');
  assert.equal((db.one('SELECT COUNT(*) AS c FROM top_ups') as { c: number }).c, 0);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM stock_movements WHERE movement_type = 'consume'`) as { c: number }).c, 0);
  db.close();
});
