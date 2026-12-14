import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { assessVehicle } from '../src/assessment.ts';
import { createLooseComponent, linkPartCategory } from '../src/component-work.ts';
import {
  abandonChecklistRun,
  completeChecklistRun,
  addChecklistItem,
  createChecklistTemplate,
  recordChecklistResult,
  startChecklistRun,
} from '../src/checklists.ts';
import { migrate, openDatabase, SCHEMA_VERSION, setSchemaMigrationTestHook } from '../src/db.ts';
import { AppError } from '../src/errors.ts';
import { createPart, onHand, recordStockMovement } from '../src/inventory.ts';
import {
  abortTransaction,
  commitTransaction,
  createDraftTransaction,
  createEvent,
  createRule,
  getTransaction,
  listBaselines,
  recordSession,
} from '../src/maintenance.ts';
import { actor, api, login, studFixture, tempDb, withServer } from './helpers.ts';

const schemaV3 = fs.readFileSync(new URL('./fixtures/schema-v3.sql', import.meta.url), 'utf8');
const triggersV3 = fs.readFileSync(new URL('./fixtures/triggers-v3.sql', import.meta.url), 'utf8');

function ruleInput(partId: string, category: string, overrides: Record<string, unknown> = {}) {
  return {
    name: 'Test rule',
    partId,
    category,
    action: 'replace' as const,
    lapInterval: null as number | null,
    engineHourInterval: null as number | null,
    calendarIntervalDays: null as number | null,
    warningThresholdLaps: null,
    warningThresholdHours: null,
    warningThresholdDays: null,
    criticalThresholdLaps: null,
    criticalThresholdHours: null,
    criticalThresholdDays: null,
    requiredMeasurements: [] as [],
    requiredSignoffs: ['work_completed'],
    procedureSource: 'Test source only. Not an approved service interval.',
    procedureRevision: 'test',
    safetyCritical: true,
    ruleStatus: 'active' as const,
    illustrativeDraft: false,
    ...overrides,
  };
}

function healthyPads(db: ReturnType<typeof tempDb>) {
  const admin = actor(db, 'admin');
  const vehicleId = (db.prepare('SELECT id FROM vehicles').get() as { id: string }).id;
  const part = createPart(db, admin, {
    catalogNumber: `PAD-${crypto.randomUUID().slice(0, 8)}`,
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
  const rule = createRule(db, admin, ruleInput(part.id, 'brake-pads', { name: 'Pads', lapInterval: 100 }));
  commitTransaction(
    db,
    admin,
    createDraftTransaction(db, admin, {
      idempotencyKey: `pads-${part.id}`,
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
  return { admin, vehicleId };
}

function grid(db: ReturnType<typeof tempDb>, admin: ReturnType<typeof actor>, vehicleId: string, name: string) {
  const event = createEvent(db, admin, {
    vehicleId,
    name,
    series: '',
    location: '',
    startsOn: null,
    endsOn: null,
    expectedLaps: null,
    expectedEngineHours: null,
    notes: '',
  }) as { id: string };
  const template = createChecklistTemplate(db, admin, { name, notes: '' }) as { id: string };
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
  return { event, template, safety, other };
}

test('completing a run is refused while a safety item is pending or not checked', () => {
  const db = tempDb();
  const { admin, vehicleId } = healthyPads(db);
  const crew = actor(db, 'crew');
  const { event, template, safety, other } = grid(db, admin, vehicleId, 'Grid');
  const run = startChecklistRun(db, crew, {
    eventId: event.id,
    templateId: template.id,
    clientRequestId: 'grid-life',
  }) as { id: string; items: { id: string; template_item_id: string }[] };
  const safetyItem = run.items.find((item) => item.template_item_id === safety.id);
  const otherItem = run.items.find((item) => item.template_item_id === other.id);
  if (!safetyItem || !otherItem) throw new Error('missing checklist items');
  assert.equal(assessVehicle(db, vehicleId).readiness.blocksReady, true);
  assert.throws(() => completeChecklistRun(db, crew, run.id), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 409);
    assert.equal(error.code, 'checklist_incomplete');
    return true;
  });
  assert.equal((db.prepare('SELECT status FROM checklist_runs WHERE id = ?').get(run.id) as { status: string }).status, 'in_progress');
  assert.equal(assessVehicle(db, vehicleId).readiness.reasons.some((reason) => /pending safety-critical checklist/i.test(reason)), true);
  const rejected = db.prepare(
    `SELECT before_json, after_json FROM audit_records WHERE entity_id = ? AND action = 'checklist_run_complete_rejected'`,
  ).get(run.id) as { before_json: string; after_json: string };
  assert.equal(JSON.parse(rejected.before_json).status, 'in_progress');
  assert.equal(JSON.parse(rejected.after_json).refused, true);

  recordChecklistResult(db, crew, run.id, safetyItem.id, { result: 'not_checked', notes: 'Could not reach it' });
  assert.throws(() => completeChecklistRun(db, admin, run.id), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 409);
    return true;
  });
  assert.equal(assessVehicle(db, vehicleId).readiness.reasons.some((reason) => /not checked/i.test(reason)), true);
  assert.equal((db.prepare('SELECT status FROM checklist_runs WHERE id = ?').get(run.id) as { status: string }).status, 'in_progress');

  recordChecklistResult(db, crew, run.id, safetyItem.id, { result: 'pass', notes: '' });
  const completed = completeChecklistRun(db, crew, run.id) as {
    status: string;
    completed_by_user_id: string;
    events: { event_type: string }[];
  };
  assert.equal(completed.status, 'completed');
  assert.equal(completed.completed_by_user_id, crew.id);
  assert.equal(completed.events.map((eventRow) => eventRow.event_type).join(','), 'started,completed');
  const closed = assessVehicle(db, vehicleId);
  assert.equal(closed.readiness.blocksReady, false);
  assert.equal(closed.readiness.notes.some((note) => /pending checklist item/i.test(note)), false);
  assert.equal((db.prepare('SELECT result FROM checklist_run_items WHERE id = ?').get(otherItem.id) as { result: string }).result, 'pending');
  completeChecklistRun(db, crew, run.id);
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS c FROM checklist_run_events WHERE run_id = ? AND event_type = 'completed'`).get(run.id) as { c: number }).c,
    1,
  );
  assert.throws(() => db.prepare('DELETE FROM checklist_runs WHERE id = ?').run(run.id), /cannot be deleted/);
  assert.throws(() => db.prepare('DELETE FROM checklist_run_events WHERE run_id = ?').run(run.id), /cannot be deleted/);
  assert.throws(() => db.prepare(`UPDATE checklist_run_events SET notes = 'changed' WHERE run_id = ?`).run(run.id), /append-only/);

  const again = startChecklistRun(db, crew, {
    eventId: event.id,
    templateId: template.id,
    clientRequestId: 'grid-life-2',
  }) as { id: string };
  assert.notEqual(again.id, run.id);
  assert.equal(assessVehicle(db, vehicleId).readiness.reasons.some((reason) => /pending safety-critical checklist/i.test(reason)), true);
  assert.throws(() => startChecklistRun(db, crew, {
    eventId: event.id,
    templateId: template.id,
    clientRequestId: 'grid-life-3',
  }), /active run/);
  db.close();
});

test('only an administrator can abandon a run, and the checklist signal stops', () => {
  const db = tempDb();
  const { admin, vehicleId } = healthyPads(db);
  const crew = actor(db, 'crew');
  const { event, template, safety } = grid(db, admin, vehicleId, 'Abandon');
  const run = startChecklistRun(db, crew, {
    eventId: event.id,
    templateId: template.id,
    clientRequestId: 'abandon-1',
  }) as { id: string; items: { id: string; template_item_id: string }[] };
  const safetyItem = run.items.find((item) => item.template_item_id === safety.id);
  if (!safetyItem) throw new Error('missing safety item');
  recordChecklistResult(db, crew, run.id, safetyItem.id, { result: 'fail', notes: 'Soft pedal' });
  assert.equal(assessVehicle(db, vehicleId).readiness.blocksReady, true);
  assert.throws(() => abandonChecklistRun(db, crew, run.id), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 403);
    return true;
  });
  assert.equal((db.prepare('SELECT status FROM checklist_runs WHERE id = ?').get(run.id) as { status: string }).status, 'in_progress');
  assert.equal((db.prepare('SELECT result FROM checklist_run_items WHERE id = ?').get(safetyItem.id) as { result: string }).result, 'fail');
  const rejected = db.prepare(
    `SELECT actor_user_id, before_json, after_json FROM audit_records WHERE entity_id = ? AND action = 'checklist_run_abandon_rejected'`,
  ).get(run.id) as { actor_user_id: string; before_json: string; after_json: string };
  assert.equal(rejected.actor_user_id, crew.id);
  assert.equal(JSON.parse(rejected.before_json).status, 'in_progress');
  assert.equal(JSON.parse(rejected.after_json).refused, true);
  assert.equal(assessVehicle(db, vehicleId).readiness.reasons.some((reason) => /failed safety-critical checklist/i.test(reason)), true);

  const abandoned = abandonChecklistRun(db, admin, run.id) as { status: string; abandoned_by_user_id: string; events: { event_type: string }[] };
  assert.equal(abandoned.status, 'abandoned');
  assert.equal(abandoned.abandoned_by_user_id, admin.id);
  assert.equal(abandoned.events.some((eventRow) => eventRow.event_type === 'abandoned'), true);
  assert.equal((db.prepare('SELECT result FROM checklist_run_items WHERE id = ?').get(safetyItem.id) as { result: string }).result, 'fail');
  const after = assessVehicle(db, vehicleId);
  assert.equal(after.readiness.reasons.some((reason) => /checklist/i.test(reason)), false);
  assert.equal(after.readiness.reasons.some((reason) => /critical defect/i.test(reason)), true);
  assert.equal(after.readiness.blocksReady, true);
  const auditRow = db.prepare(
    `SELECT before_json, after_json FROM audit_records WHERE entity_id = ? AND action = 'checklist_run_abandoned'`,
  ).get(run.id) as { before_json: string; after_json: string };
  assert.equal(JSON.parse(auditRow.before_json).status, 'in_progress');
  assert.equal(JSON.parse(auditRow.after_json).status, 'abandoned');
  assert.equal(JSON.parse(auditRow.after_json).abandonedByUserId, admin.id);
  db.close();
});

test('a completed run keeps a recorded safety fail and the opened defect blocks', () => {
  const db = tempDb();
  const { admin, vehicleId } = healthyPads(db);
  const { event, template, safety } = grid(db, admin, vehicleId, 'Fail close');
  const run = startChecklistRun(db, admin, {
    eventId: event.id,
    templateId: template.id,
    clientRequestId: 'fail-close',
  }) as { id: string; items: { id: string; template_item_id: string }[] };
  const safetyItem = run.items.find((item) => item.template_item_id === safety.id);
  if (!safetyItem) throw new Error('missing safety item');
  recordChecklistResult(db, admin, run.id, safetyItem.id, { result: 'fail', notes: 'Soft pedal' });
  const other = run.items.find((item) => item.template_item_id !== safety.id);
  if (!other) throw new Error('missing other item');
  recordChecklistResult(db, admin, run.id, other.id, { result: 'pass', notes: '' });
  const completed = completeChecklistRun(db, admin, run.id) as { status: string };
  assert.equal(completed.status, 'completed');
  assert.equal((db.prepare('SELECT result FROM checklist_run_items WHERE id = ?').get(safetyItem.id) as { result: string }).result, 'fail');
  const view = assessVehicle(db, vehicleId);
  assert.equal(view.readiness.reasons.some((reason) => /failed safety-critical checklist/i.test(reason)), false);
  assert.equal(view.readiness.reasons.some((reason) => /critical defect/i.test(reason)), true);
  assert.equal(view.readiness.blocksReady, true);
  db.close();
});

test('crew cannot mark not_checked over a safety fail, and an admin clear records the fail', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const crew = actor(db, 'crew');
  const vehicleId = (db.prepare('SELECT id FROM vehicles').get() as { id: string }).id;
  const event = createEvent(db, admin, {
    vehicleId,
    name: 'Clear',
    series: '',
    location: '',
    startsOn: null,
    endsOn: null,
    expectedLaps: null,
    expectedEngineHours: null,
    notes: '',
  }) as { id: string };
  const template = createChecklistTemplate(db, admin, { name: 'Clear', notes: '' }) as { id: string };
  const safety = addChecklistItem(db, admin, template.id, {
    prompt: 'Pedal firm',
    safetyCritical: true,
    categoryId: null,
  }) as { id: string };
  const run = startChecklistRun(db, crew, {
    eventId: event.id,
    templateId: template.id,
    clientRequestId: 'clear-1',
  }) as { id: string; items: { id: string; template_item_id: string }[] };
  const safetyItem = run.items.find((item) => item.template_item_id === safety.id);
  if (!safetyItem) throw new Error('missing safety item');
  recordChecklistResult(db, crew, run.id, safetyItem.id, { result: 'fail', notes: 'Soft pedal' });
  assert.throws(
    () => recordChecklistResult(db, crew, run.id, safetyItem.id, { result: 'not_checked', notes: 'Crew tried to skip it' }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.status, 403);
      return true;
    },
  );
  assert.equal((db.prepare('SELECT result FROM checklist_run_items WHERE id = ?').get(safetyItem.id) as { result: string }).result, 'fail');
  const rejected = db.prepare(
    `SELECT actor_user_id, before_json, after_json FROM audit_records WHERE entity_id = ? AND action = 'checklist_fail_clear_rejected'`,
  ).get(safetyItem.id) as { actor_user_id: string; before_json: string; after_json: string };
  assert.equal(rejected.actor_user_id, crew.id);
  assert.equal(JSON.parse(rejected.before_json).result, 'fail');
  assert.equal(JSON.parse(rejected.after_json).attemptedResult, 'not_checked');
  const cleared = recordChecklistResult(db, admin, run.id, safetyItem.id, { result: 'pass', notes: 'Admin checked it' }) as { result: string };
  assert.equal(cleared.result, 'pass');
  const rows = db.prepare(
    `SELECT before_json, after_json FROM audit_records WHERE entity_id = ? AND action = 'checklist_item_signed' ORDER BY created_at`,
  ).all(safetyItem.id) as { before_json: string | null; after_json: string }[];
  const adminClear = rows.find((row) => JSON.parse(row.after_json).result === 'pass');
  if (!adminClear) throw new Error('missing admin clear audit');
  assert.equal(JSON.parse(adminClear.before_json ?? 'null').result, 'fail');
  assert.equal(JSON.parse(adminClear.after_json).result, 'pass');
  assert.equal(JSON.parse(adminClear.after_json).signedByUserId, admin.id);
  db.close();
});

test('a bulk top-up records quantity and unit, consumes stock only when committed, and does not reset an interval', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const crew = actor(db, 'crew');
  const vehicleId = (db.prepare('SELECT id FROM vehicles').get() as { id: string }).id;
  const oil = createPart(db, admin, {
    catalogNumber: 'OIL-TOP',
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
    quantityDelta: 10,
    notes: '',
    authorizedNegativeException: false,
    exceptionReason: '',
  });
  const service = createRule(db, admin, ruleInput(oil.id, 'engine-oil', { name: 'Oil service', lapInterval: 50, safetyCritical: true }));
  const performedAt = new Date(Date.now() - 86_400_000).toISOString();
  commitTransaction(
    db,
    admin,
    createDraftTransaction(db, admin, {
      idempotencyKey: 'oil-service',
      vehicleId,
      ruleId: service.id,
      kind: 'initial_installation',
      payload: {
        partId: oil.id,
        position: 'engine',
        quantity: 1,
        lapReading: 0,
        engineHoursReading: null,
        performedAt,
        measurements: {},
        signoffs: ['work_completed'],
        technicianUserId: admin.id,
        notes: '',
      },
    }).id,
  );
  assert.equal(onHand(db, oil.id), 9);
  assert.equal(listBaselines(db).length, 1);
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM installations').get() as { c: number }).c, 0);
  recordSession(db, admin, {
    vehicleId,
    eventId: null,
    name: 'Long',
    lapsCompleted: 60,
    engineHoursAdded: 1,
    meterNote: '',
    notes: '',
  });
  const due = assessVehicle(db, vehicleId).items.find((item) => item.ruleId === service.id);
  assert.ok(due);
  assert.equal(due.status, 'due');

  const missing = createDraftTransaction(db, admin, {
    idempotencyKey: 'oil-top-missing',
    vehicleId,
    ruleId: service.id,
    kind: 'top_up',
    payload: {
      partId: oil.id,
      position: 'engine',
      quantity: 0.25,
      unit: 'quart',
      lapReading: 60,
      performedAt: new Date().toISOString(),
      measurements: {},
      signoffs: [],
      technicianUserId: admin.id,
      notes: '',
    },
  });
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM top_ups').get() as { c: number }).c, 0);
  assert.throws(() => commitTransaction(db, admin, missing.id), /sign-off/);
  assert.equal(onHand(db, oil.id), 9);
  assert.equal(listBaselines(db).length, 1);
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM top_ups').get() as { c: number }).c, 0);

  const wrongTech = createDraftTransaction(db, admin, {
    idempotencyKey: 'oil-top-tech',
    vehicleId,
    ruleId: service.id,
    kind: 'top_up',
    payload: {
      partId: oil.id,
      position: 'engine',
      quantity: 0.25,
      unit: 'quart',
      performedAt: new Date().toISOString(),
      measurements: {},
      signoffs: ['work_completed'],
      technicianUserId: crew.id,
      notes: '',
    },
  });
  assert.throws(() => commitTransaction(db, admin, wrongTech.id), /client-supplied technician/);
  assert.equal(onHand(db, oil.id), 9);

  const aborted = createDraftTransaction(db, admin, {
    idempotencyKey: 'oil-top-abort',
    vehicleId,
    ruleId: service.id,
    kind: 'top_up',
    payload: {
      partId: oil.id,
      position: 'engine',
      quantity: 0.25,
      unit: 'quart',
      performedAt: new Date().toISOString(),
      measurements: {},
      signoffs: ['work_completed'],
      notes: '',
    },
  });
  abortTransaction(db, admin, aborted.id);
  assert.equal(onHand(db, oil.id), 9);
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM top_ups').get() as { c: number }).c, 0);

  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'oil-top-done',
    vehicleId,
    ruleId: service.id,
    kind: 'top_up',
    payload: {
      partId: oil.id,
      position: 'engine',
      quantity: 0.25,
      unit: 'quart',
      lapReading: 60,
      engineHoursReading: 1,
      performedAt: new Date().toISOString(),
      measurements: {},
      signoffs: ['work_completed'],
      technicianUserId: admin.id,
      notes: 'Added a quarter',
    },
  });
  const committed = commitTransaction(db, admin, draft.id);
  assert.equal(committed.transaction.status, 'committed');
  assert.equal(committed.transaction.kind, 'top_up');
  assert.equal(committed.transaction.topUp?.quantity, 0.25);
  assert.equal(committed.transaction.topUp?.unit, 'quart');
  assert.equal(committed.transaction.topUp?.recordedByUserId, admin.id);
  commitTransaction(db, admin, draft.id);
  assert.equal(onHand(db, oil.id), 8.75);
  assert.equal(listBaselines(db).length, 1);
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM installations').get() as { c: number }).c, 0);
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS c FROM installations WHERE maintenance_transaction_id = ?').get(draft.id) as { c: number }).c,
    0,
  );
  const stillDue = assessVehicle(db, vehicleId).items.find((item) => item.ruleId === service.id);
  assert.ok(stillDue);
  assert.equal(stillDue.status, 'due');
  assert.throws(() => db.prepare('DELETE FROM top_ups').run(), /cannot be deleted/);
  assert.throws(() => db.prepare('UPDATE top_ups SET quantity = 9').run(), /append-only/);

  const onlyTopUp = createRule(db, admin, ruleInput(oil.id, 'engine-oil', { name: 'Oil top only', lapInterval: 10, safetyCritical: false }));
  commitTransaction(
    db,
    admin,
    createDraftTransaction(db, admin, {
      idempotencyKey: 'oil-top-only',
      vehicleId,
      ruleId: onlyTopUp.id,
      kind: 'top_up',
      payload: {
        partId: oil.id,
        position: 'engine',
        quantity: 0.5,
        unit: 'quart',
        lapReading: 60,
        performedAt: new Date().toISOString(),
        measurements: {},
        signoffs: ['work_completed'],
        notes: '',
      },
    }).id,
  );
  assert.equal(onHand(db, oil.id), 8.25);
  assert.equal(listBaselines(db).length, 1);
  const untouched = assessVehicle(db, vehicleId).items.find((item) => item.ruleId === onlyTopUp.id);
  assert.ok(untouched);
  assert.equal(untouched.status, 'unknown');

  const pads = createPart(db, admin, {
    catalogNumber: 'PAD-NOT-TOP',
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
  const padRule = createRule(db, admin, ruleInput(pads.id, 'brake-pads', { name: 'Not a fluid' }));
  const counted = createDraftTransaction(db, admin, {
    idempotencyKey: 'counted-top',
    vehicleId,
    ruleId: padRule.id,
    kind: 'top_up',
    payload: {
      partId: pads.id,
      position: 'LF-pads',
      quantity: 0.5,
      unit: 'set',
      performedAt: new Date().toISOString(),
      measurements: {},
      signoffs: ['work_completed'],
      notes: '',
    },
  });
  assert.throws(() => commitTransaction(db, admin, counted.id), /bulk fluid/);
  assert.equal(onHand(db, oil.id), 8.25);

  const { part: studPart, rule: studRule, kit } = studFixture(db, 'top');
  const studsBefore = onHand(db, studPart.id);
  const studTop = createDraftTransaction(db, admin, {
    idempotencyKey: 'stud-top',
    vehicleId,
    ruleId: studRule.id,
    kind: 'top_up',
    payload: {
      partId: studPart.id,
      position: 'engine',
      quantity: 1,
      unit: studPart.unitOfMeasure,
      kitId: kit.id,
      performedAt: new Date().toISOString(),
      measurements: {},
      signoffs: ['work_completed'],
      notes: '',
    },
  });
  assert.throws(() => commitTransaction(db, admin, studTop.id), /stud|bulk fluid|top-up/i);
  assert.equal(onHand(db, studPart.id), studsBefore);
  const saved = getTransaction(db, draft.id);
  assert.equal(saved.topUp?.quantity, 0.25);
  db.close();
});

test('tracking class cannot change once stock or movements exist', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const part = createPart(db, admin, {
    catalogNumber: 'ARM-LOCK',
    description: 'Control arm',
    unitOfMeasure: 'each',
    category: '',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'none',
  });
  const first = linkPartCategory(db, admin, part.id, { categoryId: 'suspension', trackingClass: 'counted' });
  assert.equal(first.trackingClass, 'counted');
  const changed = linkPartCategory(db, admin, part.id, { categoryId: 'suspension', trackingClass: 'serialized' });
  assert.equal(changed.trackingClass, 'serialized');
  recordStockMovement(db, admin, {
    partId: part.id,
    movementType: 'receive',
    quantityDelta: 1,
    notes: '',
    authorizedNegativeException: false,
    exceptionReason: '',
  });
  recordStockMovement(db, admin, {
    partId: part.id,
    movementType: 'adjust',
    quantityDelta: -1,
    notes: 'Returned',
    authorizedNegativeException: false,
    exceptionReason: '',
  });
  assert.equal(onHand(db, part.id), 0);
  assert.throws(
    () => linkPartCategory(db, admin, part.id, { categoryId: 'suspension', trackingClass: 'counted' }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.status, 409);
      assert.equal(error.code, 'tracking_class_locked');
      return true;
    },
  );
  const still = db.prepare('SELECT tracking_class, category_id FROM parts WHERE id = ?').get(part.id) as {
    tracking_class: string;
    category_id: string;
  };
  assert.equal(still.tracking_class, 'serialized');
  assert.equal(still.category_id, 'suspension');
  const auditRow = db.prepare(
    `SELECT before_json, after_json FROM audit_records WHERE entity_id = ? AND action = 'part_tracking_change_rejected'`,
  ).get(part.id) as { before_json: string; after_json: string };
  assert.equal(JSON.parse(auditRow.before_json).trackingClass, 'serialized');
  assert.equal(JSON.parse(auditRow.after_json).trackingClass, 'counted');
  assert.equal(JSON.parse(auditRow.after_json).refused, true);
  const same = linkPartCategory(db, admin, part.id, { categoryId: 'suspension', trackingClass: 'serialized' });
  assert.equal(same.trackingClass, 'serialized');
  db.close();
});

test('checklist complete ignores a client signer and crew cannot abandon over HTTP', async () => {
  await withServer(async ({ db, base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const admin = actor(db, 'admin');
    const crew = actor(db, 'crew');
    const vehicleId = (db.prepare('SELECT id FROM vehicles').get() as { id: string }).id;
    const template = await api(base, adminToken, 'POST', '/api/checklist-templates', { name: 'HTTP grid' });
    const safety = await api(base, adminToken, 'POST', `/api/checklist-templates/${template.body.template.id}/items`, {
      prompt: 'Pedal firm',
      safetyCritical: true,
    });
    const event = createEvent(db, admin, {
      vehicleId,
      name: 'HTTP',
      series: '',
      location: '',
      startsOn: null,
      endsOn: null,
      expectedLaps: null,
      expectedEngineHours: null,
      notes: '',
    }) as { id: string };
    const run = await api(base, crewToken, 'POST', `/api/events/${event.id}/checklist-runs`, {
      templateId: template.body.template.id,
      clientRequestId: 'http-life',
    });
    const itemId = run.body.run.items[0].id as string;
    assert.equal(safety.body.item.id, run.body.run.items[0].templateItemId);
    await api(base, crewToken, 'POST', `/api/checklist-runs/${run.body.run.id}/items/${itemId}`, { result: 'pass', notes: '' });
    const completed = await api(base, crewToken, 'POST', `/api/checklist-runs/${run.body.run.id}/complete`, {
      signedByUserId: admin.id,
      completedByUserId: admin.id,
    });
    assert.equal(completed.status, 200);
    assert.equal(completed.body.run.completedByUserId, crew.id);
    assert.notEqual(completed.body.run.completedByUserId, admin.id);
    assert.equal(completed.body.run.certifiesSafety, false);
    const refused = await api(base, crewToken, 'POST', `/api/checklist-runs/${run.body.run.id}/abandon`, { abandonedByUserId: crew.id });
    assert.equal(refused.status, 403);
    const abandonedAudit = db.prepare(
      `SELECT actor_user_id FROM audit_records WHERE entity_id = ? AND action = 'checklist_run_abandon_rejected'`,
    ).get(run.body.run.id) as { actor_user_id: string };
    assert.equal(abandonedAudit.actor_user_id, crew.id);
    assert.equal((db.prepare('SELECT status FROM checklist_runs WHERE id = ?').get(run.body.run.id) as { status: string }).status, 'completed');
  });
});

function v3Database(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaV3);
  db.exec(triggersV3);
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

function seedV3(db: DatabaseSync, runCount: number): { userId: string; vehicleId: string; runIds: string[] } {
  const userId = 'user-v3';
  const vehicleId = 'vehicle-v3';
  const now = '2026-01-01T00:00:00.000Z';
  db.prepare(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES (?, 'v3-admin', 'V3', 'administrator', 'hash', 1, ?, ?)`,
  ).run(userId, now, now);
  db.prepare(
    `INSERT INTO vehicles (id, name, notes, created_at, updated_at) VALUES (?, '350Z', '', ?, ?)`,
  ).run(vehicleId, now, now);
  db.prepare(
    `INSERT INTO events (id, vehicle_id, name, created_at, updated_at) VALUES ('event-v3', ?, 'Event', ?, ?)`,
  ).run(vehicleId, now, now);
  db.prepare(
    `INSERT INTO checklist_templates (id, name, active, created_by_user_id, created_at, updated_at)
     VALUES ('template-v3', 'Grid', 1, ?, ?, ?)`,
  ).run(userId, now, now);
  const runIds: string[] = [];
  for (let index = 0; index < runCount; index += 1) {
    const runId = `run-v3-${index}`;
    runIds.push(runId);
    db.prepare(
      `INSERT INTO checklist_runs (
        id, template_id, event_id, vehicle_id, status, client_request_id, created_by_user_id, created_at, completed_at
      ) VALUES (?, 'template-v3', 'event-v3', ?, 'in_progress', ?, ?, ?, NULL)`,
    ).run(runId, vehicleId, `client-${index}`, userId, now);
  }
  db.prepare(
    `INSERT INTO maintenance_transactions (
      id, idempotency_key, vehicle_id, kind, status, payload_json, created_by_user_id, created_at
    ) VALUES ('tx-v3', 'tx-v3', ?, 'initial_installation', 'draft', '{}', ?, ?)`,
  ).run(vehicleId, userId, now);
  return { userId, vehicleId, runIds };
}

test('a failed v3 to v4 migration rolls back and leaves the version 3 database', () => {
  const db = v3Database();
  const seeded = seedV3(db, 1);
  setSchemaMigrationTestHook(() => {
    throw new Error('migration boom');
  });
  try {
    assert.throws(() => migrate(db), /migration boom/);
  } finally {
    setSchemaMigrationTestHook(null);
  }
  const version = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value: string };
  assert.equal(version.value, '3');
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM checklist_runs').get() as { c: number }).c, 1);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'top_ups'").get(), undefined);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'checklist_run_events'").get(), undefined);
  const columns = db.prepare('PRAGMA table_info(checklist_runs)').all() as { name: string }[];
  assert.equal(columns.some((column) => column.name === 'abandoned_at'), false);
  assert.throws(() => db.prepare("UPDATE checklist_runs SET status = 'abandoned' WHERE id = ?").run(seeded.runIds[0]), /CHECK constraint/);
  assert.throws(
    () =>
      db.prepare(
        `INSERT INTO maintenance_transactions (
          id, idempotency_key, vehicle_id, kind, status, payload_json, created_by_user_id, created_at
        ) VALUES ('tx-top', 'tx-top', ?, 'top_up', 'draft', '{}', ?, 't')`,
      ).run(seeded.vehicleId, seeded.userId),
    /CHECK constraint/,
  );
  assert.equal((db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value: string }).value, '3');
  assert.throws(() => db.prepare('DELETE FROM checklist_runs').run(), /cannot be deleted/);
  assert.equal((db.prepare(`SELECT COUNT(*) AS c FROM audit_records WHERE action = 'schema_migrated'`).get() as { c: number }).c, 0);
  db.close();

  const duplicate = v3Database();
  seedV3(duplicate, 2);
  assert.throws(() => migrate(duplicate), /UNIQUE constraint failed/);
  assert.equal((duplicate.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value: string }).value, '3');
  assert.equal((duplicate.prepare('SELECT COUNT(*) AS c FROM checklist_runs').get() as { c: number }).c, 2);
  assert.equal(duplicate.prepare("SELECT name FROM sqlite_master WHERE name = 'top_ups'").get(), undefined);
  duplicate.close();
});

test('a version 3 database migrates to version 4 and a version 2 database is refused', () => {
  const refused = v3Database();
  refused.prepare("UPDATE schema_meta SET value = '2' WHERE key = 'schema_version'").run();
  assert.throws(() => migrate(refused), /no v2-to-v3 migration/);
  assert.equal((refused.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value: string }).value, '2');
  assert.equal(refused.prepare("SELECT name FROM sqlite_master WHERE name = 'top_ups'").get(), undefined);
  refused.close();

  const db = v3Database();
  const seeded = seedV3(db, 1);
  migrate(db);
  assert.equal((db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value: string }).value, SCHEMA_VERSION);
  assert.equal(SCHEMA_VERSION, '4');
  const run = db.prepare('SELECT id, status FROM checklist_runs WHERE id = ?').get(seeded.runIds[0]) as { id: string; status: string };
  assert.equal(run.status, 'in_progress');
  const event = db.prepare('SELECT event_type, actor_user_id FROM checklist_run_events WHERE run_id = ?').get(run.id) as {
    event_type: string;
    actor_user_id: string;
  };
  assert.equal(event.event_type, 'started');
  assert.equal(event.actor_user_id, seeded.userId);
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  db.prepare("UPDATE checklist_runs SET status = 'abandoned' WHERE id = ?").run(run.id);
  db.prepare(
    `INSERT INTO maintenance_transactions (
      id, idempotency_key, vehicle_id, kind, status, payload_json, created_by_user_id, created_at
    ) VALUES ('tx-top', 'tx-top', ?, 'top_up', 'draft', '{}', ?, 't')`,
  ).run(seeded.vehicleId, seeded.userId);
  const migratedTx = db.prepare('SELECT kind FROM maintenance_transactions WHERE id = ?').get('tx-v3') as { kind: string };
  assert.equal(migratedTx.kind, 'initial_installation');
  assert.throws(() => db.prepare('DELETE FROM checklist_run_events').run(), /cannot be deleted/);
  const fresh = tempDb();
  const migratedColumns = (db.prepare('PRAGMA table_info(checklist_runs)').all() as { name: string }[]).map((column) => column.name);
  const freshColumns = (fresh.prepare('PRAGMA table_info(checklist_runs)').all() as { name: string }[]).map((column) => column.name);
  assert.deepEqual(migratedColumns, freshColumns);
  const migratedTopUps = (db.prepare('PRAGMA table_info(top_ups)').all() as { name: string }[]).map((column) => column.name);
  const freshTopUps = (fresh.prepare('PRAGMA table_info(top_ups)').all() as { name: string }[]).map((column) => column.name);
  assert.deepEqual(migratedTopUps, freshTopUps);
  fresh.close();
  db.close();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colt-v3-'));
  const file = path.join(dir, 'v3.sqlite');
  const fileDb = new DatabaseSync(file);
  fileDb.exec(schemaV3);
  fileDb.exec(triggersV3);
  seedV3(fileDb, 1);
  fileDb.close();
  const opened = openDatabase(file);
  assert.equal((opened.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value: string }).value, '4');
  assert.equal((opened.prepare('SELECT COUNT(*) AS c FROM checklist_runs').get() as { c: number }).c, 1);
  opened.close();
});
