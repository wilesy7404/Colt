import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessVehicle } from '../src/assessment.ts';
import { AppError } from '../src/errors.ts';
import { listCategories } from '../src/categories.ts';
import { approveCatalogItem, createPart as insertPart, onHand, recordStockMovement } from '../src/inventory.ts';
import { addChecklistItem, createChecklistTemplate, recordChecklistResult, startChecklistRun } from '../src/checklists.ts';
import {
  abortTransaction,
  commitTransaction,
  createDraftTransaction,
  createEvent,
  createRule,
  effectCounts,
  getTransaction,
  listBaselines,
  recordSession,
  updateRule,
} from '../src/maintenance.ts';
import { actor, api, login, studFixture, tempDb, withServer } from './helpers.ts';
import { createLooseComponent, linkPartCategory as setPartTracking } from '../src/component-work.ts';

function linkPartCategory(
  db: Parameters<typeof setPartTracking>[0],
  actorUser: Parameters<typeof setPartTracking>[1],
  partId: string,
  input: Parameters<typeof setPartTracking>[3],
) {
  const linked = setPartTracking(db, actorUser, partId, input);
  if (linked.catalogNumber) approveCatalogItem(db, actorUser, partId, 'Test fixture approval. Not a real source.');
  return linked;
}

function createPart(db: Parameters<typeof insertPart>[0], actorUser: Parameters<typeof insertPart>[1], input: Parameters<typeof insertPart>[2]) {
  const part = insertPart(db, actorUser, input);
  if (part.catalogNumber) approveCatalogItem(db, actorUser, part.id, 'Test fixture approval. Not a real source.');
  return part;
}

function retireSeededStudRule(db: ReturnType<typeof tempDb>): void {
  db.run(
    `UPDATE maintenance_rules SET rule_status = 'retired' WHERE name = 'Wheel studs' AND rule_kind = 'sealed_stud_set' AND part_id IS NULL`,
  );
}

function ruleInput(partId: string, category: string, overrides: Record<string, unknown> = {}) {
  return {
    name: 'Test rule',
    partId,
    category,
    action: 'replace' as const,
    lapInterval: null as number | null,
    engineHourInterval: null as number | null,
    calendarIntervalDays: null as number | null,
    warningThresholdLaps: null as number | null,
    warningThresholdHours: null as number | null,
    warningThresholdDays: null as number | null,
    criticalThresholdLaps: null as number | null,
    criticalThresholdHours: null as number | null,
    criticalThresholdDays: null as number | null,
    requiredMeasurements: [],
    requiredSignoffs: ['work_completed'],
    procedureSource: 'Test source only. Not an approved service interval.',
    procedureRevision: 'test',
    sourceType: 'team policy',
    policyText: '',
    safetyCritical: true,
    ruleStatus: 'active' as const,
    illustrativeDraft: false,
    ...overrides,
  };
}

test('the category catalog is seeded with tracking classes and no intervals', () => {
  const db = tempDb();
  const categories = listCategories(db);
  const byId = Object.fromEntries(categories.map((category) => [category.id, category]));
  assert.equal(byId['brake-pads'].trackingClass, 'counted');
  assert.equal(byId['brake-rotors'].trackingClass, 'counted');
  assert.equal(byId['brake-fluid'].trackingClass, 'bulk');
  assert.equal(byId['engine-oil'].trackingClass, 'bulk');
  assert.equal(byId['transmission-fluid'].trackingClass, 'bulk');
  assert.equal(byId['differential-oil'].trackingClass, 'bulk');
  assert.equal(byId.coolant.trackingClass, 'bulk');
  assert.equal(byId.tires.trackingClass, 'serialized');
  assert.equal(byId.suspension.trackingClass, null);
  assert.equal(byId['engine-drivetrain'].trackingClass, null);
  assert.equal(categories.some((category) => category.specCategory === 'wheel_stud'), false);
  assert.equal(categories.every((category) => category.intervalsSeeded === false), true);
  db.close();
});

test('proposed and empty rules stay unknown and a proposed rule cannot consume stock', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = createPart(db, admin, {
    catalogNumber: 'PAD-1',
    description: 'Brake pad',
    unitOfMeasure: 'set',
    category: '',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });
  linkPartCategory(db, admin, part.id, { categoryId: 'brake-pads' });
  recordStockMovement(db, admin, {
    partId: part.id,
    movementType: 'receive',
    quantityDelta: 2,
    notes: '',
    authorizedNegativeException: false,
    exceptionReason: '',
  });
  const component = createLooseComponent(db, admin, { partId: part.id, physicalMark: 'A', notes: '' }) as { id: string };
  const proposed = createRule(db, admin, ruleInput(part.id, 'brake-pads', {
    name: 'Proposed pads',
    lapInterval: 10,
    ruleStatus: 'proposed',
    procedureSource: 'Cited test source. Not approved.',
    procedureRevision: 'proposed-1',
  }));
  assert.equal(proposed.label, 'PROPOSED — not an approved interval');
  assert.equal(proposed.lapInterval, 10);
  const proposedView = assessVehicle(db, vehicleId);
  const proposedItem = proposedView.items.find((item) => item.ruleId === proposed.id);
  assert.ok(proposedItem);
  assert.equal(proposedItem.status, 'unknown');
  assert.equal(proposedItem.metrics.laps, 'unknown');
  assert.notEqual(proposedItem.status, 'not_due');
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'proposed-consume',
    vehicleId,
    ruleId: proposed.id,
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
      technicianUserId: admin.id,
      notes: '',
    },
  });
  assert.throws(() => commitTransaction(db, admin, draft.id), /not active|proposed/);
  assert.equal(onHand(db, part.id), 2);
  assert.equal(effectCounts(db).baselines, 0);

  const empty = createRule(db, admin, ruleInput(part.id, 'brake-pads', { name: 'Empty pads', ruleStatus: 'active' }));
  const emptyView = assessVehicle(db, vehicleId);
  const emptyItem = emptyView.items.find((item) => item.ruleId === empty.id);
  assert.ok(emptyItem);
  assert.equal(emptyItem.status, 'unknown');
  assert.match(emptyItem.reasons.join(' '), /not treated as healthy|unknown/i);
  db.close();
});

test('a non-stud replacement is atomic and bulk volume can be partial', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const pads = createPart(db, admin, {
    catalogNumber: 'PAD-ATOMIC',
    description: 'Brake pad',
    unitOfMeasure: 'set',
    category: '',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });
  linkPartCategory(db, admin, pads.id, { categoryId: 'brake-pads' });
  recordStockMovement(db, admin, {
    partId: pads.id,
    movementType: 'receive',
    quantityDelta: 2,
    notes: '',
    authorizedNegativeException: false,
    exceptionReason: '',
  });
  const first = createLooseComponent(db, admin, { partId: pads.id, physicalMark: 'old', notes: '' }) as { id: string };
  const second = createLooseComponent(db, admin, { partId: pads.id, physicalMark: 'new', notes: '' }) as { id: string };
  const rule = createRule(db, admin, ruleInput(pads.id, 'brake-pads', { name: 'Pad life', lapInterval: 100 }));
  const missing = createDraftTransaction(db, admin, {
    idempotencyKey: 'pads-missing',
    vehicleId,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: {
      partId: pads.id,
      position: 'LF-pads',
      quantity: 1,
      componentId: first.id,
      lapReading: 0,
      engineHoursReading: null,
      performedAt: new Date().toISOString(),
      measurements: {},
      signoffs: [],
      technicianUserId: admin.id,
      notes: '',
    },
  });
  assert.throws(() => commitTransaction(db, admin, missing.id), /sign-off/);
  assert.equal(onHand(db, pads.id), 2);
  assert.equal(listBaselines(db).length, 0);
  assert.equal((db.one('SELECT status FROM components WHERE id = ?', [first.id]) as { status: string }).status, 'in_stock');

  const aborted = createDraftTransaction(db, admin, {
    idempotencyKey: 'pads-abort',
    vehicleId,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: {
      partId: pads.id,
      position: 'LF-pads',
      quantity: 1,
      componentId: first.id,
      lapReading: 0,
      engineHoursReading: null,
      performedAt: new Date().toISOString(),
      measurements: {},
      signoffs: ['work_completed'],
      technicianUserId: admin.id,
      notes: '',
    },
  });
  abortTransaction(db, admin, aborted.id);
  assert.equal(onHand(db, pads.id), 2);
  assert.equal(listBaselines(db).length, 0);

  const installed = createDraftTransaction(db, admin, {
    idempotencyKey: 'pads-install',
    vehicleId,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: {
      partId: pads.id,
      position: 'LF-pads',
      quantity: 1,
      componentId: first.id,
      lapReading: 0,
      engineHoursReading: null,
      performedAt: new Date().toISOString(),
      measurements: {},
      signoffs: ['work_completed'],
      technicianUserId: admin.id,
      notes: '',
    },
  });
  const committed = commitTransaction(db, admin, installed.id);
  assert.equal(committed.transaction.status, 'committed');
  commitTransaction(db, admin, installed.id);
  assert.equal(onHand(db, pads.id), 1);
  assert.equal(listBaselines(db).length, 1);
  assert.equal((db.one(`SELECT status FROM installations WHERE component_id = ?`, [first.id]) as { status: string }).status, 'active');

  const half = createDraftTransaction(db, admin, {
    idempotencyKey: 'pads-half',
    vehicleId,
    ruleId: rule.id,
    kind: 'replacement',
    payload: {
      partId: pads.id,
      position: 'LF-pads',
      quantity: 1,
      componentId: second.id,
      oldComponentId: first.id,
      lapReading: 0,
      engineHoursReading: null,
      performedAt: new Date().toISOString(),
      measurements: {},
      signoffs: ['work_completed'],
      technicianUserId: admin.id,
      notes: '',
    },
  });
  assert.throws(() => commitTransaction(db, admin, half.id), /removalReason|disposition/);
  assert.equal(onHand(db, pads.id), 1);
  assert.equal(listBaselines(db).length, 1);

  const replaced = createDraftTransaction(db, admin, {
    idempotencyKey: 'pads-replace',
    vehicleId,
    ruleId: rule.id,
    kind: 'replacement',
    payload: {
      partId: pads.id,
      position: 'LF-pads',
      quantity: 1,
      componentId: second.id,
      oldComponentId: first.id,
      removalReason: 'worn',
      disposition: 'scrapped',
      lapReading: 10,
      engineHoursReading: null,
      performedAt: new Date().toISOString(),
      measurements: {},
      signoffs: ['work_completed'],
      technicianUserId: admin.id,
      notes: '',
    },
  });
  commitTransaction(db, admin, replaced.id);
  assert.equal(onHand(db, pads.id), 0);
  assert.equal(listBaselines(db).length, 2);
  assert.equal((db.one('SELECT COUNT(*) AS c FROM removals') as { c: number }).c, 1);
  assert.equal((db.one(`SELECT status FROM installations WHERE component_id = ?`, [first.id]) as { status: string }).status, 'superseded');
  assert.throws(() => db.run('DELETE FROM installations WHERE component_id = ?', [first.id]), /cannot be deleted/);
  assert.throws(() => db.run('DELETE FROM removals'), /cannot be deleted/);

  const oil = createPart(db, admin, {
    catalogNumber: 'OIL-1',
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
  recordStockMovement(db, admin, {
    partId: oil.id,
    movementType: 'receive',
    quantityDelta: 4,
    notes: '',
    authorizedNegativeException: false,
    exceptionReason: '',
  });
  const oilRule = createRule(db, admin, ruleInput(oil.id, 'engine-oil', { name: 'Oil', safetyCritical: false }));
  const fraction = createDraftTransaction(db, admin, {
    idempotencyKey: 'oil-fraction-rejected-as-counted',
    vehicleId,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: {
      partId: pads.id,
      position: 'RF-pads',
      quantity: 1.5,
      lapReading: null,
      engineHoursReading: null,
      performedAt: new Date().toISOString(),
      measurements: {},
      signoffs: ['work_completed'],
      technicianUserId: admin.id,
      notes: '',
    },
  });
  assert.throws(() => commitTransaction(db, admin, fraction.id), /whole number/);
  assert.equal(onHand(db, pads.id), 0);

  const oilMissing = createDraftTransaction(db, admin, {
    idempotencyKey: 'oil-missing',
    vehicleId,
    ruleId: oilRule.id,
    kind: 'initial_installation',
    payload: {
      partId: oil.id,
      position: 'engine',
      quantity: 1.5,
      lapReading: null,
      engineHoursReading: null,
      performedAt: new Date().toISOString(),
      measurements: {},
      signoffs: [],
      technicianUserId: admin.id,
      notes: '',
    },
  });
  assert.throws(() => commitTransaction(db, admin, oilMissing.id), /sign-off/);
  assert.equal(onHand(db, oil.id), 4);
  const baselinesBeforeOil = listBaselines(db).length;
  const oilDone = createDraftTransaction(db, admin, {
    idempotencyKey: 'oil-done',
    vehicleId,
    ruleId: oilRule.id,
    kind: 'initial_installation',
    payload: {
      partId: oil.id,
      position: 'engine',
      quantity: 1.5,
      lapReading: null,
      engineHoursReading: null,
      performedAt: new Date().toISOString(),
      measurements: {},
      signoffs: ['work_completed'],
      technicianUserId: admin.id,
      notes: '',
    },
  });
  commitTransaction(db, admin, oilDone.id);
  assert.equal(onHand(db, oil.id), 2.5);
  assert.equal(listBaselines(db).length, baselinesBeforeOil);
  const snapshot = db.one(
    `SELECT catalog_number_snapshot FROM stock_movements WHERE part_id = ? AND movement_type = 'consume'`,
  [oil.id]) as { catalog_number_snapshot: string };
  assert.equal(snapshot.catalog_number_snapshot, 'OIL-1');
  db.close();
});

test('an empty-interval service is kept and a later interval uses that service', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const crew = actor(db, 'crew');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = createPart(db, admin, {
    catalogNumber: 'PAD-LATER',
    description: 'Brake pad',
    unitOfMeasure: 'set',
    category: '',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });
  linkPartCategory(db, admin, part.id, { categoryId: 'brake-pads' });
  recordStockMovement(db, admin, {
    partId: part.id,
    movementType: 'receive',
    quantityDelta: 1,
    notes: '',
    authorizedNegativeException: false,
    exceptionReason: '',
  });
  const component = createLooseComponent(db, admin, { partId: part.id, physicalMark: 'A', notes: '' }) as { id: string };
  const rule = createRule(db, admin, ruleInput(part.id, 'brake-pads', { name: 'Pads without an interval' }));
  recordSession(db, admin, {
    vehicleId,
    eventId: null,
    name: 'Before the service',
    lapsCompleted: 100,
    engineHoursAdded: 5,
    meterNote: '',
    notes: '',
  });
  const now = new Date('2026-06-15T12:00:00.000Z');
  const performedAt = new Date(now.getTime() - 10 * 86_400_000).toISOString();
  const rejected = createDraftTransaction(db, admin, {
    idempotencyKey: 'empty-wrong-tech',
    vehicleId,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: {
      partId: part.id,
      position: 'LF-pads',
      quantity: 1,
      componentId: component.id,
      lapReading: 90,
      engineHoursReading: 4,
      performedAt,
      measurements: {},
      signoffs: ['work_completed'],
      technicianUserId: crew.id,
      notes: '',
    },
  });
  assert.throws(() => commitTransaction(db, admin, rejected.id), /client-supplied technician/);
  assert.equal(onHand(db, part.id), 1);
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'empty-service',
    vehicleId,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: {
      partId: part.id,
      position: 'LF-pads',
      quantity: 1,
      componentId: component.id,
      lapReading: 90,
      engineHoursReading: 4,
      performedAt,
      measurements: {},
      signoffs: ['work_completed'],
      technicianUserId: admin.id,
      notes: 'Pads installed',
    },
  });
  const committed = commitTransaction(db, admin, draft.id);
  assert.equal(committed.transaction.status, 'committed');
  const saved = getTransaction(db, draft.id);
  const payload = saved.payload as { performedAt: string; partId: string; quantity: number };
  assert.equal(payload.performedAt, performedAt);
  assert.equal(payload.partId, part.id);
  assert.equal(payload.quantity, 1);
  assert.equal(saved.recordedSignoffs[0].userId, admin.id);
  assert.equal(onHand(db, part.id), 0);
  assert.equal(listBaselines(db).length, 0);
  const audit = db.one(
    `SELECT after_json FROM audit_records WHERE action = 'transaction_committed' AND entity_id = ?`,
  [draft.id]) as { after_json: string };
  const service = JSON.parse(audit.after_json).service as { technicianUserId: string; quantity: number; partId: string };
  assert.equal(service.technicianUserId, admin.id);
  assert.equal(service.partId, part.id);
  assert.equal(service.quantity, 1);
  const before = assessVehicle(db, vehicleId, now);
  const beforeItem = before.items.find((item) => item.ruleId === rule.id);
  assert.ok(beforeItem);
  assert.equal(beforeItem.status, 'unknown');
  assert.match(beforeItem.reasons.join(' '), /not approved|unknown/i);

  updateRule(db, admin, rule.id, ruleInput(part.id, 'brake-pads', {
    name: 'Pads without an interval',
    lapInterval: 20,
    engineHourInterval: 2,
    calendarIntervalDays: 5,
  }));
  assert.equal(listBaselines(db).length, 0);
  const after = assessVehicle(db, vehicleId, now);
  const afterItem = after.items.find((item) => item.ruleId === rule.id);
  assert.ok(afterItem);
  assert.equal(afterItem.metrics.laps, 'not_due');
  assert.equal(afterItem.metrics.engineHours, 'not_due');
  assert.equal(afterItem.metrics.calendar, 'due');
  assert.equal(afterItem.status, 'due');
  db.close();
});

test('a pending safety-critical checklist item blocks readiness and a pending other item warns', () => {
  const db = tempDb();
  retireSeededStudRule(db);
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = createPart(db, admin, {
    catalogNumber: 'PAD-READY',
    description: 'Brake pad',
    unitOfMeasure: 'set',
    category: '',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });
  linkPartCategory(db, admin, part.id, { categoryId: 'brake-pads' });
  recordStockMovement(db, admin, {
    partId: part.id,
    movementType: 'receive',
    quantityDelta: 1,
    notes: '',
    authorizedNegativeException: false,
    exceptionReason: '',
  });
  const component = createLooseComponent(db, admin, { partId: part.id, physicalMark: 'A', notes: '' }) as { id: string };
  const rule = createRule(db, admin, ruleInput(part.id, 'brake-pads', { name: 'Ready pads', lapInterval: 100 }));
  commitTransaction(
    db,
    admin,
    createDraftTransaction(db, admin, {
      idempotencyKey: 'ready-pads',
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
        technicianUserId: admin.id,
        notes: '',
      },
    }).id,
  );
  recordSession(db, admin, {
    vehicleId,
    eventId: null,
    name: 'Short',
    lapsCompleted: 10,
    engineHoursAdded: 1,
    meterNote: '',
    notes: '',
  });
  const ready = assessVehicle(db, vehicleId);
  assert.equal(ready.readiness.blocksReady, false);
  const event = createEvent(db, admin, {
    vehicleId,
    name: 'Weekend',
    series: '',
    location: '',
    startsOn: null,
    endsOn: null,
    expectedLaps: null,
    expectedEngineHours: null,
    notes: '',
  }) as { id: string };
  const template = createChecklistTemplate(db, admin, { name: 'Grid', notes: '' }) as { id: string };
  const safety = addChecklistItem(db, admin, template.id, {
    prompt: 'Pedal firm',
    safetyCritical: true,
    categoryId: 'brake-pads',
  }) as { id: string };
  addChecklistItem(db, admin, template.id, { prompt: 'Note the fuel', safetyCritical: false, categoryId: null });
  const run = startChecklistRun(db, admin, { eventId: event.id, templateId: template.id, clientRequestId: 'grid-1' }) as {
    id: string;
    items: { id: string; template_item_id: string }[];
  };
  const pending = assessVehicle(db, vehicleId);
  assert.equal(pending.readiness.blocksReady, true);
  assert.equal(pending.readiness.reasons.some((reason) => /pending safety-critical checklist/i.test(reason)), true);
  const safetyRunItem = run.items.find((item) => item.template_item_id === safety.id);
  if (!safetyRunItem) throw new Error('missing safety checklist item');
  recordChecklistResult(db, admin, run.id, safetyRunItem.id, { result: 'pass', notes: '' });
  const warned = assessVehicle(db, vehicleId);
  assert.equal(warned.readiness.blocksReady, false);
  assert.equal(warned.readiness.notes.some((note) => /pending checklist item/i.test(note)), true);
  assert.equal(warned.readiness.reasons.some((reason) => /checklist/i.test(reason)), false);
  db.close();
});

test('a not-checked safety item blocks readiness and a not-checked other item warns', () => {
  const db = tempDb();
  retireSeededStudRule(db);
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = createPart(db, admin, {
    catalogNumber: 'PAD-UNCHECKED',
    description: 'Brake pad',
    unitOfMeasure: 'set',
    category: '',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });
  linkPartCategory(db, admin, part.id, { categoryId: 'brake-pads' });
  recordStockMovement(db, admin, {
    partId: part.id,
    movementType: 'receive',
    quantityDelta: 1,
    notes: '',
    authorizedNegativeException: false,
    exceptionReason: '',
  });
  const component = createLooseComponent(db, admin, { partId: part.id, physicalMark: 'A', notes: '' }) as { id: string };
  const rule = createRule(db, admin, ruleInput(part.id, 'brake-pads', { name: 'Unchecked pads', lapInterval: 100 }));
  commitTransaction(
    db,
    admin,
    createDraftTransaction(db, admin, {
      idempotencyKey: 'unchecked-pads',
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
        technicianUserId: admin.id,
        notes: '',
      },
    }).id,
  );
  recordSession(db, admin, {
    vehicleId,
    eventId: null,
    name: 'Short',
    lapsCompleted: 10,
    engineHoursAdded: 1,
    meterNote: '',
    notes: '',
  });
  const event = createEvent(db, admin, {
    vehicleId,
    name: 'Unchecked weekend',
    series: '',
    location: '',
    startsOn: null,
    endsOn: null,
    expectedLaps: null,
    expectedEngineHours: null,
    notes: '',
  }) as { id: string };
  const template = createChecklistTemplate(db, admin, { name: 'Unchecked grid', notes: '' }) as { id: string };
  const safety = addChecklistItem(db, admin, template.id, {
    prompt: 'Pedal firm',
    safetyCritical: true,
    categoryId: 'brake-pads',
  }) as { id: string };
  const other = addChecklistItem(db, admin, template.id, {
    prompt: 'Note the fuel',
    safetyCritical: false,
    categoryId: null,
  }) as { id: string };
  const run = startChecklistRun(db, admin, {
    eventId: event.id,
    templateId: template.id,
    clientRequestId: 'unchecked-1',
  }) as { id: string; items: { id: string; template_item_id: string }[] };
  const safetyRunItem = run.items.find((item) => item.template_item_id === safety.id);
  const otherRunItem = run.items.find((item) => item.template_item_id === other.id);
  if (!safetyRunItem || !otherRunItem) throw new Error('missing checklist items');
  recordChecklistResult(db, admin, run.id, safetyRunItem.id, { result: 'not_checked', notes: 'Could not reach it' });
  recordChecklistResult(db, admin, run.id, otherRunItem.id, { result: 'pass', notes: '' });
  const blocked = assessVehicle(db, vehicleId);
  assert.equal(blocked.readiness.blocksReady, true);
  const notCheckedReason = blocked.readiness.reasons.find((reason) => /not checked/i.test(reason));
  assert.ok(notCheckedReason);
  assert.equal(/pending/i.test(notCheckedReason), false);
  assert.equal(/failed safety-critical/i.test(notCheckedReason), false);
  recordChecklistResult(db, admin, run.id, safetyRunItem.id, { result: 'pass', notes: '' });
  recordChecklistResult(db, admin, run.id, otherRunItem.id, { result: 'not_checked', notes: 'Skipped the note' });
  const warned = assessVehicle(db, vehicleId);
  assert.equal(warned.readiness.blocksReady, false);
  assert.equal(warned.readiness.notes.some((note) => /not checked/i.test(note) && /not safety-critical/i.test(note)), true);
  assert.equal(warned.readiness.reasons.some((reason) => /not checked/i.test(reason)), false);
  db.close();
});

test('only an administrator can clear a safety-critical checklist failure', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const crew = actor(db, 'crew');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const event = createEvent(db, admin, {
    vehicleId,
    name: 'Fail weekend',
    series: '',
    location: '',
    startsOn: null,
    endsOn: null,
    expectedLaps: null,
    expectedEngineHours: null,
    notes: '',
  }) as { id: string };
  const template = createChecklistTemplate(db, admin, { name: 'Fail grid', notes: '' }) as { id: string };
  const safety = addChecklistItem(db, admin, template.id, {
    prompt: 'Pedal firm',
    safetyCritical: true,
    categoryId: 'brake-pads',
  }) as { id: string };
  const run = startChecklistRun(db, crew, {
    eventId: event.id,
    templateId: template.id,
    clientRequestId: 'fail-1',
  }) as { id: string; items: { id: string; template_item_id: string }[] };
  const safetyRunItem = run.items.find((item) => item.template_item_id === safety.id);
  if (!safetyRunItem) throw new Error('missing safety checklist item');
  recordChecklistResult(db, crew, run.id, safetyRunItem.id, { result: 'fail', notes: 'Soft pedal' });
  assert.throws(
    () => recordChecklistResult(db, crew, run.id, safetyRunItem.id, { result: 'pass', notes: 'Crew tried to clear it' }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.status, 403);
      return true;
    },
  );
  const stillFailed = db.one('SELECT result FROM checklist_run_items WHERE id = ?', [safetyRunItem.id]) as { result: string };
  assert.equal(stillFailed.result, 'fail');
  const rejected = db.one(
    `SELECT actor_user_id, action, after_json FROM audit_records WHERE entity_id = ? AND action = 'checklist_fail_clear_rejected'`,
  [safetyRunItem.id]) as { actor_user_id: string; action: string; after_json: string };
  assert.equal(rejected.actor_user_id, crew.id);
  assert.equal(JSON.parse(rejected.after_json).attemptedResult, 'pass');
  const cleared = recordChecklistResult(db, admin, run.id, safetyRunItem.id, { result: 'pass', notes: 'Admin replaced the pad' });
  assert.equal((cleared as { result: string }).result, 'pass');
  db.close();
});

test('usage, defects, and checklist results are not deletable', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  db.run(
    `INSERT INTO sessions (
      id, vehicle_id, name, laps_completed, engine_hours_added, totals_before_were_unknown,
      client_request_id, recorded_by_user_id, recorded_at
    ) VALUES ('s1', ?, 'Practice', 1, 0, 1, 'c1', ?, 't')`,
  [vehicleId, admin.id]);
  db.run(
    `INSERT INTO defects (
      id, vehicle_id, location_note, severity, notes, status, reported_by_user_id, reported_at
    ) VALUES ('d1', ?, 'LF', 'critical', 'play', 'open', ?, 't')`,
  [vehicleId, admin.id]);
  assert.throws(() => db.run(`DELETE FROM sessions WHERE id = 's1'`), /cannot be deleted/);
  assert.throws(() => db.run(`UPDATE sessions SET laps_completed = 9 WHERE id = 's1'`), /cannot be changed/);
  assert.throws(() => db.run(`DELETE FROM defects WHERE id = 'd1'`), /cannot be deleted/);
  db.close();
});

test('race-day routes: usage is idempotent, defects and checklists block readiness, signers are the server user', async () => {
  await withServer(async ({ db, base }) => {
    retireSeededStudRule(db);
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const admin = actor(db, 'admin');
    const crew = actor(db, 'crew');
    const vehicleId = (await api(base, adminToken, 'GET', '/api/vehicles')).body.vehicles[0].id as string;

    assert.equal((await api(base, null, 'GET', '/api/component-categories')).status, 401);
    const catalog = await api(base, crewToken, 'GET', '/api/component-categories');
    assert.equal(catalog.status, 200);
    assert.equal(catalog.body.categories.some((category: { id: string }) => category.id === 'brake-pads'), true);
    assert.equal((await api(base, crewToken, 'POST', '/api/component-categories', { name: 'Nope', groupKey: 'brakes', specCategory: 'filter' })).status, 403);
    assert.equal(
      (await api(base, adminToken, 'POST', '/api/component-categories', { name: 'Filter', groupKey: 'engine_drivetrain', specCategory: 'filter', lapInterval: 5 })).status,
      400,
    );

    const part = await api(base, adminToken, 'POST', '/api/parts', {
      catalogNumber: 'PAD-HTTP',
      description: 'Brake pad',
      unitOfMeasure: 'set',
      kitKind: 'none',
    });
    assert.equal(part.status, 201);
    const partId = part.body.part.id as string;
    approveCatalogItem(db, admin, partId, 'Test fixture approval. Not a real source.');
    assert.equal((await api(base, crewToken, 'POST', `/api/parts/${partId}/tracking`, { categoryId: 'brake-pads' })).status, 403);
    const linked = await api(base, adminToken, 'POST', `/api/parts/${partId}/tracking`, { categoryId: 'brake-pads' });
    assert.equal(linked.status, 200);
    assert.equal(linked.body.part.trackingClass, 'counted');
    approveCatalogItem(db, admin, partId, 'Test fixture approval. Not a real source.');
    assert.equal((await api(base, crewToken, 'POST', '/api/components', { partId })).status, 403);
    await api(base, adminToken, 'POST', '/api/stock-movements', { partId, movementType: 'receive', quantityDelta: 1 });
    const component = await api(base, adminToken, 'POST', '/api/components', { partId, physicalMark: 'A' });
    assert.equal(component.status, 201);

    const suspension = await api(base, adminToken, 'POST', '/api/parts', {
      catalogNumber: 'ARM-1',
      description: 'Control arm',
      unitOfMeasure: 'each',
      kitKind: 'none',
    });
    assert.equal((await api(base, adminToken, 'POST', `/api/parts/${suspension.body.part.id}/tracking`, { categoryId: 'suspension' })).status, 400);
    const suspensionLinked = await api(base, adminToken, 'POST', `/api/parts/${suspension.body.part.id}/tracking`, {
      categoryId: 'suspension',
      trackingClass: 'counted',
    });
    assert.equal(suspensionLinked.status, 200);
    assert.equal(suspensionLinked.body.part.trackingClass, 'counted');

    const rule = createRule(db, admin, ruleInput(partId, 'brake-pads', { name: 'HTTP pads', lapInterval: 100 }));
    const installed = createDraftTransaction(db, admin, {
      idempotencyKey: 'http-pads',
      vehicleId,
      ruleId: rule.id,
      kind: 'initial_installation',
      payload: {
        partId,
        position: 'LF-pads',
        quantity: 1,
        componentId: component.body.component.id,
        lapReading: 0,
        engineHoursReading: null,
        performedAt: new Date().toISOString(),
        measurements: {},
        signoffs: ['work_completed'],
        technicianUserId: admin.id,
        notes: '',
      },
    });
    commitTransaction(db, admin, installed.id);

    const sessionBody = {
      vehicleId,
      name: 'Practice',
      lapsCompleted: 5,
      engineHoursAdded: 2,
      clientRequestId: 'session-1',
    };
    assert.equal((await api(base, crewToken, 'POST', '/api/sessions', { vehicleId, name: 'Practice', lapsCompleted: 1, engineHoursAdded: 1 })).status, 400);
    const first = await api(base, crewToken, 'POST', '/api/sessions', sessionBody);
    const replay = await api(base, crewToken, 'POST', '/api/sessions', sessionBody);
    assert.equal(first.status, 201);
    assert.equal(replay.status, 201);
    assert.equal(replay.body.session.id, first.body.session.id);
    const conflict = await api(base, crewToken, 'POST', '/api/sessions', { ...sessionBody, lapsCompleted: 9 });
    assert.equal(conflict.status, 409);
    const added = await api(base, crewToken, 'POST', '/api/sessions', {
      vehicleId,
      name: 'Second',
      lapsCompleted: 3,
      engineHoursAdded: 0,
      clientRequestId: 'session-2',
    });
    assert.equal(added.status, 201);
    const vehicle = (await api(base, crewToken, 'GET', '/api/vehicles')).body.vehicles[0];
    assert.equal(vehicle.lapsTotal, 8);
    assert.equal(vehicle.engineHoursTotal, 2);

    assert.equal(
      (await api(base, crewToken, 'POST', `/api/sessions/${first.body.session.id}/corrections`, {
        clientRequestId: 'corr-1',
        lapsCompleted: 4,
        engineHoursAdded: 2,
      })).status,
      403,
    );
    const corrected = await api(base, adminToken, 'POST', `/api/sessions/${first.body.session.id}/corrections`, {
      clientRequestId: 'corr-1',
      lapsCompleted: 4,
      engineHoursAdded: 2,
      notes: 'Lap counter was one high',
    });
    assert.equal(corrected.status, 201);
    const afterCorrection = (await api(base, adminToken, 'GET', '/api/vehicles')).body.vehicles[0];
    assert.equal(afterCorrection.lapsTotal, 7);
    assert.equal(afterCorrection.engineHoursTotal, 2);
    assert.throws(() => db.run('DELETE FROM sessions WHERE id = ?', [first.body.session.id]), /cannot be deleted/);

    const readyBefore = await api(base, crewToken, 'GET', `/api/vehicles/${vehicleId}/assessment`);
    const padItem = readyBefore.body.items.find((item: { ruleId: string }) => item.ruleId === rule.id);
    assert.equal(padItem.status, 'not_due');
    assert.equal(readyBefore.body.readiness.state, 'no_known_blockers');
    assert.match(readyBefore.body.readiness.disclaimer, /not a certification/i);

    updateRule(db, admin, rule.id, ruleInput(partId, 'brake-pads', {
      name: 'HTTP pads',
      lapInterval: 100,
      ruleStatus: 'proposed',
      procedureSource: 'Cited test source. Not approved.',
      procedureRevision: 'proposed-2',
    }));
    const demoted = await api(base, crewToken, 'GET', `/api/vehicles/${vehicleId}/assessment`);
    const demotedItem = demoted.body.items.find((item: { ruleId: string }) => item.ruleId === rule.id);
    assert.equal(demotedItem.status, 'unknown');
    assert.equal(demotedItem.metrics.laps, 'unknown');
    assert.equal(demoted.body.readiness.blocksReady, true);
    assert.equal((await api(base, crewToken, 'PATCH', `/api/maintenance-rules/${rule.id}`, { ruleStatus: 'active' })).status, 403);
    updateRule(db, admin, rule.id, ruleInput(partId, 'brake-pads', { name: 'HTTP pads', lapInterval: 100, ruleStatus: 'active' }));

    const defect = await api(base, crewToken, 'POST', '/api/defects', {
      vehicleId,
      categoryId: 'brake-pads',
      locationNote: 'LF pads',
      severity: 'safety_critical',
      notes: 'Pad worn to the backing plate',
      systemGenerated: 1,
      reportedByUserId: admin.id,
    });
    assert.equal(defect.status, 201);
    assert.equal(defect.body.defect.categoryId, 'brake-pads');
    assert.equal(defect.body.defect.reportedByUserId, crew.id);
    assert.equal(defect.body.defect.systemGenerated, 0);
    assert.equal(defect.body.defect.reporter, crew.displayName);
    assert.equal(defect.body.defect.severity, 'safety_critical');
    const blocked = await api(base, crewToken, 'GET', `/api/vehicles/${vehicleId}/assessment`);
    assert.equal(blocked.body.readiness.blocksReady, true);
    assert.equal(blocked.body.readiness.reasons.some((reason: string) => /critical defect/i.test(reason)), true);
    assert.equal((await api(base, crewToken, 'POST', `/api/defects/${defect.body.defect.id}/resolve`, { resolutionNotes: 'crew close' })).status, 403);
    assert.equal((await api(base, adminToken, 'POST', `/api/defects/${defect.body.defect.id}/resolve`, { resolutionNotes: 'Admin replaced the pad' })).status, 200);
    const afterClose = await api(base, crewToken, 'GET', `/api/vehicles/${vehicleId}/assessment`);
    assert.equal(afterClose.body.readiness.blocksReady, false);
    assert.throws(() => db.run('DELETE FROM defects WHERE id = ?', [defect.body.defect.id]), /cannot be deleted/);

    assert.equal((await api(base, crewToken, 'POST', '/api/checklist-templates', { name: 'Pre-grid' })).status, 403);
    const template = await api(base, adminToken, 'POST', '/api/checklist-templates', { name: 'Pre-grid' });
    assert.equal(template.status, 201);
    const safetyItem = await api(base, adminToken, 'POST', `/api/checklist-templates/${template.body.template.id}/items`, {
      prompt: 'Brake pedal firm',
      safetyCritical: true,
      categoryId: 'brake-pads',
    });
    const noteItem = await api(base, adminToken, 'POST', `/api/checklist-templates/${template.body.template.id}/items`, {
      prompt: 'Fuel sample noted',
      safetyCritical: false,
    });
    assert.equal((await api(base, crewToken, 'POST', '/api/events', { vehicleId, name: 'Test' })).status, 403);
    const event = createEvent(db, admin, {
      vehicleId,
      name: 'Regional',
      series: 'NASA',
      location: '',
      startsOn: null,
      endsOn: null,
      expectedLaps: null,
      expectedEngineHours: null,
      notes: '',
    }) as { id: string };
    const run = await api(base, crewToken, 'POST', `/api/events/${event.id}/checklist-runs`, {
      templateId: template.body.template.id,
      clientRequestId: 'run-1',
    });
    assert.equal(run.status, 201);
    assert.equal(run.body.run.certifiesSafety, false);
    const replayRun = await api(base, crewToken, 'POST', `/api/events/${event.id}/checklist-runs`, {
      templateId: template.body.template.id,
      clientRequestId: 'run-1',
    });
    assert.equal(replayRun.body.run.id, run.body.run.id);
    const safetyRunItem = run.body.run.items.find((item: { templateItemId: string }) => item.templateItemId === safetyItem.body.item.id);
    const noteRunItem = run.body.run.items.find((item: { templateItemId: string }) => item.templateItemId === noteItem.body.item.id);
    const signed = await api(base, crewToken, 'POST', `/api/checklist-runs/${run.body.run.id}/items/${safetyRunItem.id}`, {
      result: 'fail',
      notes: 'Pedal went soft',
      signedByUserId: admin.id,
    });
    assert.equal(signed.status, 200);
    assert.equal(signed.body.item.signedByUserId, crew.id);
    assert.notEqual(signed.body.item.signedByUserId, admin.id);
    await api(base, crewToken, 'POST', `/api/checklist-runs/${run.body.run.id}/items/${noteRunItem.id}`, { result: 'pass', notes: '' });
    const afterFail = await api(base, crewToken, 'GET', `/api/vehicles/${vehicleId}/assessment`);
    assert.equal(afterFail.body.readiness.blocksReady, true);
    assert.equal(afterFail.body.readiness.reasons.some((reason: string) => /checklist/i.test(reason)), true);
    assert.match(afterFail.body.readiness.disclaimer, /not a certification/i);
    assert.throws(() => db.run('DELETE FROM checklist_runs WHERE id = ?', [run.body.run.id]), /cannot be deleted/);

    const { part: studPart } = studFixture(db, 'untouched');
    assert.equal((await api(base, adminToken, 'POST', `/api/parts/${studPart.id}/tracking`, { categoryId: 'brake-pads' })).status, 409);
  });
});
