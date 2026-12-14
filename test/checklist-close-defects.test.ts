import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessVehicle } from '../src/assessment.ts';
import { componentStatus } from '../src/component-status.ts';
import {
  abandonChecklistRun,
  addChecklistItem,
  completeChecklistRun,
  createChecklistTemplate,
  recordChecklistResult,
  startChecklistRun,
} from '../src/checklists.ts';
import { createLooseComponent, linkPartCategory } from '../src/component-work.ts';
import { approveCatalogItem, createPart, recordStockMovement } from '../src/inventory.ts';
import {
  commitTransaction,
  createDraftTransaction,
  createEvent,
  createRule,
  listDefects,
  recordSession,
  resolveDefect,
} from '../src/maintenance.ts';
import { AppError } from '../src/errors.ts';
import { actor, tempDb } from './helpers.ts';

function readyCar(db: ReturnType<typeof tempDb>) {
  const admin = actor(db, 'admin');
  const crew = actor(db, 'crew');
  db.run(`UPDATE maintenance_rules SET rule_status = 'retired' WHERE name = 'Wheel studs'`);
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
  approveCatalogItem(db, admin, part.id, 'Test fixture approval. Not a real source.');
  recordStockMovement(db, admin, {
    partId: part.id,
    movementType: 'receive',
    quantityDelta: 1,
    notes: '',
    authorizedNegativeException: false,
    exceptionReason: '',
  });
  const linked = createLooseComponent(db, admin, { partId: part.id, physicalMark: 'linked', notes: '' }) as { id: string };
  const other = createLooseComponent(db, admin, { partId: part.id, physicalMark: 'other', notes: '' }) as { id: string };
  const rule = createRule(db, admin, {
    name: 'Pads',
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
      idempotencyKey: `pads-${part.id}`,
      vehicleId,
      ruleId: rule.id,
      kind: 'initial_installation',
      payload: {
        partId: part.id,
        position: 'LF-pads',
        quantity: 1,
        componentId: linked.id,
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
    lapsCompleted: 10,
    engineHoursAdded: 1,
    meterNote: '',
    notes: '',
  });
  return { admin, crew, vehicleId, linked, other };
}

function failedGrid(
  db: ReturnType<typeof tempDb>,
  admin: ReturnType<typeof actor>,
  vehicleId: string,
  componentId: string,
  label: string,
) {
  const event = createEvent(db, admin, {
    vehicleId,
    name: label,
    series: '',
    location: '',
    startsOn: null,
    endsOn: null,
    expectedLaps: null,
    expectedEngineHours: null,
    notes: '',
  }) as { id: string };
  const template = createChecklistTemplate(db, admin, { name: label, notes: '' }) as { id: string };
  const safety = addChecklistItem(db, admin, template.id, {
    prompt: 'Pedal firm',
    safetyCritical: true,
    categoryId: 'brake-pads',
    componentId,
  }) as { id: string };
  const other = addChecklistItem(db, admin, template.id, {
    prompt: 'Note the fuel',
    safetyCritical: false,
    categoryId: null,
    componentId: null,
  }) as { id: string };
  const run = startChecklistRun(db, admin, {
    eventId: event.id,
    templateId: template.id,
    clientRequestId: `${label}-run`,
  }) as { id: string; items: { id: string; template_item_id: string; component_id: string | null }[] };
  const safetyItem = run.items.find((item) => item.template_item_id === safety.id);
  const otherItem = run.items.find((item) => item.template_item_id === other.id);
  if (!safetyItem || !otherItem) throw new Error('missing checklist items');
  recordChecklistResult(db, admin, run.id, safetyItem.id, { result: 'fail', notes: 'Soft pedal' });
  recordChecklistResult(db, admin, run.id, otherItem.id, { result: 'fail', notes: 'No sample bottle' });
  return { run, safetyItem, otherItem };
}

function criticalDefects(db: ReturnType<typeof tempDb>) {
  return db.prepare(`SELECT * FROM defects WHERE severity = 'critical'`).all() as {
    id: string;
    component_id: string | null;
    checklist_run_id: string | null;
    checklist_run_item_id: string | null;
    status: string;
    idempotency_key: string | null;
  }[];
}

function proveClose(kind: 'complete' | 'abandon') {
  const db = tempDb();
  const { admin, crew, vehicleId, linked, other } = readyCar(db);
  const { run, safetyItem } = failedGrid(db, admin, vehicleId, linked.id, kind);
  const closer = kind === 'complete' ? crew : admin;
  const close = (key: string, hooks?: { afterEffects?: () => void }) =>
    kind === 'complete'
      ? completeChecklistRun(db, closer, run.id, key, hooks)
      : abandonChecklistRun(db, closer, run.id, key, hooks);
  assert.throws(() => close('close-once', { afterEffects() { throw new Error('close boom'); } }), /close boom/);
  assert.equal((db.prepare('SELECT status FROM checklist_runs WHERE id = ?').get(run.id) as { status: string }).status, 'in_progress');
  assert.equal(criticalDefects(db).length, 0);
  assert.equal(assessVehicle(db, vehicleId).readiness.reasons.some((reason) => /failed safety-critical checklist/i.test(reason)), true);

  const closed = close('close-once') as { status: string };
  assert.equal(closed.status, kind === 'complete' ? 'completed' : 'abandoned');
  const defects = criticalDefects(db);
  assert.equal(defects.length, 1);
  assert.equal(defects[0].checklist_run_id, run.id);
  assert.equal(defects[0].checklist_run_item_id, safetyItem.id);
  assert.equal(defects[0].component_id, linked.id);
  assert.equal(defects[0].status, 'open');
  const stored = db.prepare(
    `SELECT reported_by_user_id, system_generated, checklist_run_id, checklist_run_event_id FROM defects WHERE id = ?`,
  ).get(defects[0].id) as {
    reported_by_user_id: string | null;
    system_generated: number;
    checklist_run_id: string;
    checklist_run_event_id: string | null;
  };
  assert.equal(stored.reported_by_user_id, null);
  assert.equal(stored.system_generated, 1);
  assert.equal(stored.checklist_run_id, run.id);
  const closeEvent = db.prepare(
    `SELECT id, actor_user_id, system_generated FROM checklist_run_events WHERE run_id = ? AND event_type = ?`,
  ).get(run.id, kind === 'complete' ? 'completed' : 'abandoned') as { id: string; actor_user_id: string; system_generated: number };
  assert.equal(stored.checklist_run_event_id, closeEvent.id);
  assert.equal(closeEvent.actor_user_id, closer.id);
  assert.equal(closeEvent.system_generated, 0);
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS c FROM defects WHERE component_id = ?`).get(other.id) as { c: number }).c,
    0,
  );
  const auditRow = db.prepare(
    `SELECT actor_user_id, after_json FROM audit_records WHERE entity_id = ? AND action = 'defect_reported'`,
  ).get(defects[0].id) as { actor_user_id: string; after_json: string };
  const after = JSON.parse(auditRow.after_json) as { systemGenerated: boolean; severity: string; componentId: string | null };
  assert.equal(auditRow.actor_user_id, closer.id);
  assert.equal(after.systemGenerated, true);
  assert.equal(after.severity, 'critical');
  assert.equal(after.componentId, linked.id);
  const blocked = assessVehicle(db, vehicleId);
  assert.equal(blocked.readiness.blocksReady, true);
  assert.equal(blocked.readiness.reasons.some((reason) => /critical defect/i.test(reason)), true);
  assert.equal(blocked.readiness.reasons.some((reason) => /failed safety-critical checklist/i.test(reason)), false);

  close('close-once');
  assert.equal(criticalDefects(db).length, 1);
  assert.equal((db.prepare('SELECT id FROM defects WHERE severity = ?').get('critical') as { id: string }).id, defects[0].id);

  resolveDefect(db, admin, defects[0].id, 'Pad replaced and the pedal is firm');
  const cleared = assessVehicle(db, vehicleId);
  assert.equal(cleared.readiness.blocksReady, false);
  assert.equal((db.prepare('SELECT status FROM defects WHERE id = ?').get(defects[0].id) as { status: string }).status, 'resolved');

  const quiet = failedGrid(db, admin, vehicleId, linked.id, `${kind}-note`);
  recordChecklistResult(db, admin, quiet.run.id, quiet.safetyItem.id, { result: 'pass', notes: 'Firm now' });
  const before = criticalDefects(db).length;
  if (kind === 'complete') completeChecklistRun(db, crew, quiet.run.id, 'note-only');
  else abandonChecklistRun(db, admin, quiet.run.id, 'note-only');
  assert.equal(criticalDefects(db).length, before);
  assert.equal(assessVehicle(db, vehicleId).readiness.blocksReady, false);
  db.close();
}

test('completing a run opens one critical defect per safety fail and rolls back on failure', () => {
  proveClose('complete');
});

test('abandoning a run opens one critical defect per safety fail and rolls back on failure', () => {
  proveClose('abandon');
});

test('abandoning a run opens a critical defect for a safety item left pending', () => {
  const db = tempDb();
  const { admin, vehicleId, linked } = readyCar(db);
  const event = createEvent(db, admin, {
    vehicleId,
    name: 'Pending close',
    series: '',
    location: '',
    startsOn: null,
    endsOn: null,
    expectedLaps: null,
    expectedEngineHours: null,
    notes: '',
  }) as { id: string };
  const template = createChecklistTemplate(db, admin, { name: 'Pending close', notes: '' }) as { id: string };
  const safety = addChecklistItem(db, admin, template.id, {
    prompt: 'Pedal firm',
    safetyCritical: true,
    categoryId: 'brake-pads',
    componentId: linked.id,
  }) as { id: string };
  const run = startChecklistRun(db, admin, {
    eventId: event.id,
    templateId: template.id,
    clientRequestId: 'pending-close',
  }) as { id: string; items: { id: string; template_item_id: string }[] };
  const safetyItem = run.items.find((item) => item.template_item_id === safety.id);
  if (!safetyItem) throw new Error('missing safety item');
  abandonChecklistRun(db, admin, run.id, 'pending-key');
  const defect = db.prepare(
    `SELECT notes, severity, status, component_id, checklist_run_id, checklist_run_item_id FROM defects WHERE checklist_run_item_id = ?`,
  ).get(safetyItem.id) as {
    notes: string;
    severity: string;
    status: string;
    component_id: string;
    checklist_run_id: string;
    checklist_run_item_id: string;
  };
  assert.equal(defect.notes, 'safety check not completed');
  assert.equal(defect.severity, 'critical');
  assert.equal(defect.status, 'open');
  assert.equal(defect.component_id, linked.id);
  assert.equal(defect.checklist_run_id, run.id);
  const audit = db.prepare(`SELECT actor_user_id, after_json FROM audit_records WHERE entity_id = ? AND action = 'defect_reported'`).get(
    (db.prepare('SELECT id FROM defects WHERE checklist_run_item_id = ?').get(safetyItem.id) as { id: string }).id,
  ) as { actor_user_id: string; after_json: string };
  assert.equal(audit.actor_user_id, admin.id);
  assert.equal(JSON.parse(audit.after_json).notes, 'safety check not completed');
  const view = assessVehicle(db, vehicleId);
  assert.equal(view.readiness.blocksReady, true);
  assert.equal(view.readiness.reasons.some((reason) => /critical defect/i.test(reason)), true);
  const humanEvent = db.prepare(
    `SELECT id, actor_user_id, system_generated FROM checklist_run_events WHERE run_id = ? AND event_type = 'abandoned'`,
  ).get(run.id) as { id: string; actor_user_id: string; system_generated: number };
  assert.equal(humanEvent.actor_user_id, admin.id);
  assert.equal(humanEvent.system_generated, 0);
  const pendingStored = db.prepare(
    `SELECT reported_by_user_id, system_generated, checklist_run_id, checklist_run_event_id FROM defects WHERE checklist_run_item_id = ?`,
  ).get(safetyItem.id) as {
    reported_by_user_id: string | null;
    system_generated: number;
    checklist_run_id: string;
    checklist_run_event_id: string | null;
  };
  assert.equal(pendingStored.reported_by_user_id, null);
  assert.equal(pendingStored.system_generated, 1);
  assert.equal(pendingStored.checklist_run_id, run.id);
  assert.equal(pendingStored.checklist_run_event_id, humanEvent.id);
  assert.equal(JSON.parse(audit.after_json).systemGenerated, true);
  db.close();
});

test('a human close with a null user is rejected and the run stays active', () => {
  const db = tempDb();
  const { admin, vehicleId, linked } = readyCar(db);
  const { run } = failedGrid(db, admin, vehicleId, linked.id, 'null-closer');
  assert.throws(
    () => completeChecklistRun(db, { ...admin, id: null as unknown as string }, run.id),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.status, 403);
      return true;
    },
  );
  assert.equal((db.prepare('SELECT status FROM checklist_runs WHERE id = ?').get(run.id) as { status: string }).status, 'in_progress');
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS c FROM checklist_run_events WHERE run_id = ? AND event_type = 'completed'`).get(run.id) as { c: number }).c,
    0,
  );
  db.close();
});

test('a lifecycle event with a null user and system_generated 0 is rejected', () => {
  const db = tempDb();
  const { admin, vehicleId, linked } = readyCar(db);
  const { run } = failedGrid(db, admin, vehicleId, linked.id, 'check-flag');
  assert.throws(
    () =>
      db.prepare(
        `INSERT INTO checklist_run_events (id, run_id, event_type, actor_user_id, system_generated, created_at, notes)
         VALUES ('evt-null', ?, 'completed', NULL, 0, ?, '')`,
      ).run(run.id, new Date().toISOString()),
    /CHECK constraint failed/,
  );
  assert.throws(
    () =>
      db.prepare(
        `INSERT INTO checklist_run_events (id, run_id, event_type, actor_user_id, system_generated, created_at, notes)
         VALUES ('evt-both', ?, 'abandoned', ?, 1, ?, 'migration: not a real close')`,
      ).run(run.id, admin.id, new Date().toISOString()),
    /CHECK constraint failed/,
  );
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS c FROM checklist_run_events WHERE id IN ('evt-null', 'evt-both')`).get() as { c: number }).c,
    0,
  );
  db.close();
});

test('a defect reporter is null only when the system flag is set, and reads show system', () => {
  const db = tempDb();
  const { admin, vehicleId, linked } = readyCar(db);
  const { run } = failedGrid(db, admin, vehicleId, linked.id, 'defect-flag');
  const now = new Date().toISOString();
  assert.throws(
    () =>
      db.prepare(
        `INSERT INTO defects (
          id, vehicle_id, location_note, severity, notes, status, reported_by_user_id, system_generated, reported_at
        ) VALUES ('def-null', ?, 'LF', 'critical', 'Missing reporter', 'open', NULL, 0, ?)`,
      ).run(vehicleId, now),
    /CHECK constraint failed/,
  );
  assert.throws(
    () =>
      db.prepare(
        `INSERT INTO defects (
          id, vehicle_id, location_note, severity, notes, status, reported_by_user_id, system_generated, reported_at
        ) VALUES ('def-both', ?, 'LF', 'critical', 'Named system', 'open', ?, 1, ?)`,
      ).run(vehicleId, admin.id, now),
    /CHECK constraint failed/,
  );
  db.prepare(
    `INSERT INTO defects (
      id, vehicle_id, component_id, location_note, severity, notes, status, reported_by_user_id, system_generated, reported_at,
      checklist_run_id
    ) VALUES ('def-system', ?, ?, 'Pedal', 'critical', 'Opened by migration', 'open', NULL, 1, ?, ?)`,
  ).run(vehicleId, linked.id, now, run.id);
  const listed = listDefects(db).find((defect) => defect.id === 'def-system');
  assert.ok(listed);
  assert.equal(listed.reported_by_user_id, null);
  assert.equal(listed.system_generated, 1);
  assert.equal(listed.reporter, 'system');
  assert.equal(JSON.stringify(listed).includes(admin.id), false);
  const status = componentStatus(db, vehicleId);
  const shown = status.areas.flatMap((area) => area.entries).flatMap((entry) => entry.defects).find((defect) => defect.id === 'def-system');
  assert.ok(shown);
  assert.equal(shown.reporter, 'system');
  db.close();
});
