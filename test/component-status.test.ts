import assert from 'node:assert/strict';
import { test } from 'node:test';
import { componentStatus } from '../src/component-status.ts';
import { linkPartCategory } from '../src/component-work.ts';
import { AppError } from '../src/errors.ts';
import { approveCatalogItem, createPart, recordStockMovement } from '../src/inventory.ts';
import {
  commitTransaction,
  createDraftTransaction,
  createEvent,
  createRule,
  recordInspection,
  recordSession,
  reportDefect,
} from '../src/maintenance.ts';
import { createLooseComponent } from '../src/component-work.ts';
import {
  addChecklistItem,
  createChecklistTemplate,
  recordChecklistResult,
  startChecklistRun,
} from '../src/checklists.ts';
import { actor, api, login, studFixture, studPayload, tempDb, withServer } from './helpers.ts';

test('component status is derived from installations, assessment, defects, and the latest result', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  db.run(`UPDATE maintenance_rules SET rule_status = 'retired' WHERE name = 'Wheel studs'`);
  const vehicleId = (db.prepare('SELECT id FROM vehicles').get() as { id: string }).id;
  const part = createPart(db, admin, {
    catalogNumber: 'PAD-VIEW',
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
  approveCatalogItem(db, admin, part.id, 'Test fixture approval. Not a real source.');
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
  const rule = createRule(db, admin, {
    name: 'View pads',
    partId: part.id,
    category: 'brake-pads',
    action: 'replace',
    lapInterval: 100,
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
    safetyCritical: true,
    ruleStatus: 'active',
    illustrativeDraft: false,
  });
  commitTransaction(
    db,
    admin,
    createDraftTransaction(db, admin, {
      idempotencyKey: 'view-pads',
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
    }).id,
  );

  const missing = componentStatus(db, vehicleId);
  const missingPad = missing.areas.find((area) => area.corner === 'LF')?.entries.find((entry) => entry.id === component.id);
  assert.ok(missingPad);
  assert.equal(missingPad.kind, 'component');
  assert.equal(missingPad.name, 'Brake pad');
  assert.equal(missingPad.corner, 'LF');
  assert.equal(missingPad.position, 'LF-pads');
  assert.equal(missingPad.status, 'unknown');
  assert.equal(missingPad.blocksReadiness, true);
  assert.equal(missingPad.latestResult, null);
  assert.equal(missing.certifiesSafety, false);
  assert.equal(missing.areas.some((area) => area.corner === 'RF'), false);

  recordSession(db, admin, {
    vehicleId,
    eventId: null,
    name: 'Short',
    lapsCompleted: 10,
    engineHoursAdded: 1,
    meterNote: '',
    notes: '',
  });
  const ready = componentStatus(db, vehicleId);
  const pad = ready.areas.find((area) => area.corner === 'LF')?.entries.find((entry) => entry.id === component.id);
  assert.ok(pad);
  assert.equal(pad.status, 'not_due');
  assert.equal(pad.blocksReadiness, false);
  assert.equal(ready.readiness.blocksReady, false);

  const event = createEvent(db, admin, {
    vehicleId,
    name: 'View',
    series: '',
    location: '',
    startsOn: null,
    endsOn: null,
    expectedLaps: null,
    expectedEngineHours: null,
    notes: '',
  }) as { id: string };
  const template = createChecklistTemplate(db, admin, { name: 'View', notes: '' }) as { id: string };
  const safety = addChecklistItem(db, admin, template.id, {
    prompt: 'Pedal firm',
    safetyCritical: true,
    categoryId: 'brake-pads',
  }) as { id: string };
  const run = startChecklistRun(db, admin, {
    eventId: event.id,
    templateId: template.id,
    clientRequestId: 'view-run',
  }) as { id: string; items: { id: string; template_item_id: string }[] };
  const runItem = run.items.find((item) => item.template_item_id === safety.id);
  if (!runItem) throw new Error('missing checklist item');
  recordChecklistResult(db, admin, run.id, runItem.id, { result: 'fail', notes: 'Soft pedal' });
  const checked = componentStatus(db, vehicleId);
  const checkedPad = checked.areas.find((area) => area.corner === 'LF')?.entries.find((entry) => entry.id === component.id);
  assert.ok(checkedPad);
  assert.equal(checkedPad.latestResult?.source, 'checklist');
  assert.equal(checkedPad.latestResult?.id, runItem.id);
  assert.equal(checkedPad.latestResult?.result, 'fail');
  assert.equal(typeof checkedPad.latestResult?.at, 'string');

  const inspection = recordInspection(db, admin, {
    vehicleId,
    eventId: null,
    sessionId: null,
    ruleId: rule.id,
    componentId: component.id,
    inspectionKind: 'component',
    result: 'fail',
    measurements: {},
    notes: 'Worn',
    performedAt: new Date(Date.now() + 60_000).toISOString(),
    maintenanceTransactionId: null,
  }) as { id: string };
  const failed = componentStatus(db, vehicleId);
  const failedPad = failed.areas.find((area) => area.corner === 'LF')?.entries.find((entry) => entry.id === component.id);
  assert.ok(failedPad);
  assert.equal(failedPad.status, 'failed_inspection');
  assert.equal(failedPad.blocksReadiness, true);
  assert.equal(failedPad.latestResult?.source, 'inspection');
  assert.equal(failedPad.latestResult?.id, inspection.id);
  assert.equal(failedPad.latestResult?.result, 'fail');

  const review = reportDefect(db, admin, {
    vehicleId,
    componentId: component.id,
    categoryId: 'brake-pads',
    locationNote: 'LF pads',
    severity: 'needs_review',
    notes: 'Edge chip',
  }) as { id: string };
  const withReview = componentStatus(db, vehicleId);
  const reviewPad = withReview.areas.find((area) => area.corner === 'LF')?.entries.find((entry) => entry.id === component.id);
  assert.ok(reviewPad);
  assert.equal(
    reviewPad.defects.some(
      (defect) => defect.id === review.id && defect.text === 'Edge chip' && defect.severity === 'needs_review' && defect.reporter === admin.displayName,
    ),
    true,
  );

  const unnamed = reportDefect(db, admin, {
    vehicleId,
    componentId: null,
    categoryId: 'brake-pads',
    locationNote: 'Somewhere',
    severity: 'safety_critical',
    notes: 'Not tied to one component',
  }) as { id: string };
  const still = componentStatus(db, vehicleId);
  const stillPad = still.areas.find((area) => area.corner === 'LF')?.entries.find((entry) => entry.id === component.id);
  assert.ok(stillPad);
  assert.equal(stillPad.defects.some((defect) => defect.id === unnamed.id), false);
  assert.equal(still.readiness.blocksReady, true);

  const oil = createPart(db, admin, {
    catalogNumber: 'OIL-VIEW',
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
  approveCatalogItem(db, admin, oil.id, 'Test fixture approval. Not a real source.');
  linkPartCategory(db, admin, oil.id, { categoryId: 'engine-oil' });
  recordStockMovement(db, admin, {
    partId: oil.id,
    movementType: 'receive',
    quantityDelta: 2,
    notes: '',
    authorizedNegativeException: false,
    exceptionReason: '',
  });
  const oilRule = createRule(db, admin, {
    name: 'View oil',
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
  const before = componentStatus(db, vehicleId).areas.flatMap((area) => area.entries).length;
  commitTransaction(
    db,
    admin,
    createDraftTransaction(db, admin, {
      idempotencyKey: 'view-oil',
      vehicleId,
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
        notes: '',
      },
    }).id,
  );
  const afterTopUp = componentStatus(db, vehicleId);
  assert.equal(afterTopUp.areas.flatMap((area) => area.entries).some((entry) => entry.name === 'Engine oil'), false);
  assert.equal(afterTopUp.areas.flatMap((area) => area.entries).length, before);

  const studDb = tempDb();
  const studAdmin = actor(studDb, 'admin');
  const fixture = studFixture(studDb, 'view');
  recordSession(studDb, studAdmin, {
    vehicleId: fixture.vehicle.id,
    eventId: null,
    name: 'Studs',
    lapsCompleted: 10,
    engineHoursAdded: 1,
    meterNote: '',
    notes: '',
  });
  commitTransaction(
    studDb,
    studAdmin,
    createDraftTransaction(studDb, studAdmin, {
      idempotencyKey: 'view-studs',
      vehicleId: fixture.vehicle.id,
      ruleId: fixture.rule.id,
      kind: 'initial_installation',
      payload: studPayload(fixture.kit, studAdmin.id, { lapReading: 10, engineHoursReading: 1 }),
    }).id,
  );
  studDb.run(`UPDATE maintenance_rules SET rule_status = 'retired' WHERE name = 'Wheel studs' AND id != ?`, [fixture.rule.id]);
  const studs = componentStatus(studDb, fixture.vehicle.id);
  const leftFront = studs.areas.find((area) => area.corner === 'LF');
  assert.ok(leftFront);
  const set = leftFront.entries.find((entry) => entry.kind === 'installed_set');
  assert.ok(set);
  assert.equal(set.id, fixture.kit.id);
  assert.equal(set.corner, 'LF');
  assert.equal(set.position, null);
  assert.equal(set.kitId, fixture.kit.id);
  assert.equal(leftFront.entries.filter((entry) => entry.kind === 'component' && entry.kitId === fixture.kit.id).length, 0);
  assert.equal(studs.areas.some((area) => area.corner === 'RF'), false);
  assert.equal(set.status, 'not_due');
  assert.equal(set.blocksReadiness, false);
  assert.throws(() => componentStatus(studDb, 'missing-car'), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 404);
    return true;
  });
  studDb.close();
  db.close();
});

test('a component with no matching rule stays unknown', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  db.run(`UPDATE maintenance_rules SET rule_status = 'retired' WHERE name = 'Wheel studs'`);
  const vehicleId = (db.prepare('SELECT id FROM vehicles').get() as { id: string }).id;
  const part = createPart(db, admin, {
    catalogNumber: 'PAD-UNKNOWN',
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
  approveCatalogItem(db, admin, part.id, 'Test fixture approval. Not a real source.');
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
  const rule = createRule(db, admin, {
    name: 'Pads to retire',
    partId: part.id,
    category: 'brake-pads',
    action: 'replace',
    lapInterval: 100,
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
    safetyCritical: true,
    ruleStatus: 'active',
    illustrativeDraft: false,
  });
  commitTransaction(
    db,
    admin,
    createDraftTransaction(db, admin, {
      idempotencyKey: 'unknown-pads',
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
    }).id,
  );
  recordSession(db, admin, {
    vehicleId,
    eventId: null,
    name: 'Short',
    lapsCompleted: 1,
    engineHoursAdded: 0,
    meterNote: '',
    notes: '',
  });
  db.run(`UPDATE maintenance_rules SET rule_status = 'retired' WHERE id = ?`, [rule.id]);
  const view = componentStatus(db, vehicleId);
  const entry = view.areas.flatMap((area) => area.entries).find((item) => item.id === component.id);
  assert.ok(entry);
  assert.equal(entry.status, 'unknown');
  assert.equal(entry.blocksReadiness, true);
  db.close();
});

test('crew can read component status and the read does not write', async () => {
  await withServer(async ({ db, base }) => {
    const crewToken = await login(base, 'crew');
    const vehicleId = (db.prepare('SELECT id FROM vehicles').get() as { id: string }).id;
    const before = (db.prepare('SELECT COUNT(*) AS c FROM audit_records').get() as { c: number }).c;
    assert.equal((await api(base, null, 'GET', `/api/cars/${vehicleId}/component-status`)).status, 401);
    const response = await api(base, crewToken, 'GET', `/api/cars/${vehicleId}/component-status`);
    assert.equal(response.status, 200);
    assert.equal(response.body.vehicleId, vehicleId);
    assert.equal(response.body.certifiesSafety, false);
    assert.equal(Array.isArray(response.body.areas), true);
    assert.equal(response.body.readiness.blocksReady, true);
    const after = (db.prepare('SELECT COUNT(*) AS c FROM audit_records').get() as { c: number }).c;
    assert.equal(after, before);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM installations').get() as { c: number }).c, 0);
  });
});
