import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessVehicle } from '../src/assessment.ts';
import { AppError } from '../src/errors.ts';
import { createPart } from '../src/inventory.ts';
import { createRule, listRules, recordInspection } from '../src/maintenance.ts';
import { actor, api, login, tempDb, withServer } from './helpers.ts';

function blankLife(extra: Record<string, unknown> = {}) {
  return {
    partId: null,
    category: '',
    action: 'inspect' as const,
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
    requiredSignoffs: [],
    procedureSource: 'Team notes',
    procedureRevision: 'v0',
    sourceType: 'team policy',
    policyText: '',
    lifeRequirement: 'not stated' as const,
    safetyCritical: true,
    ruleStatus: 'active' as const,
    illustrativeDraft: false,
    ...extra,
  };
}

test('a generic rule with a pass that names no component reads not_due', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const rule = createRule(db, admin, { ...blankLife(), name: 'Brake fluid check' });
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO maintenance_transactions (
      id, idempotency_key, vehicle_id, rule_id, kind, status, payload_json, created_by_user_id, created_at, committed_at, committed_by_user_id
    ) VALUES ('txn-1', 'txn-1', ?, ?, 'inspection_only', 'committed', '{}', ?, ?, ?, ?)`,
    [vehicleId, rule.id, admin.id, now, now, admin.id],
  );
  db.run(
    `INSERT INTO service_baselines (
      id, rule_id, vehicle_id, position, baseline_laps, baseline_engine_hours, baseline_date, established_by_transaction_id, created_at
    ) VALUES ('base-1', ?, ?, NULL, 0, NULL, ?, 'txn-1', ?)`,
    [rule.id, vehicleId, now, now],
  );
  db.run('UPDATE vehicles SET laps_total = 10 WHERE id = ?', [vehicleId]);
  recordInspection(db, admin, {
    vehicleId,
    eventId: null,
    sessionId: null,
    ruleId: rule.id,
    componentId: null,
    inspectionKind: 'component',
    result: 'pass',
    measurements: {},
    notes: 'Fluid looks clear',
    performedAt: now,
    maintenanceTransactionId: null,
  });
  const items = assessVehicle(db, vehicleId).items.filter((item) => item.ruleId === rule.id);
  assert.equal(items.length, 1);
  assert.equal(items[0].corner, null);
  assert.equal(items[0].status, 'not_due');
  db.close();
});

test('the stud rule stays unknown on every corner after a pass that names no component', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const rule = listRules(db).find((item) => item.name === 'Wheel studs');
  if (!rule) throw new Error('missing seeded stud rule');
  assert.equal(rule.ruleKind, 'sealed_stud_set');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  recordInspection(db, admin, {
    vehicleId,
    eventId: null,
    sessionId: null,
    ruleId: rule.id,
    componentId: null,
    inspectionKind: 'component',
    result: 'pass',
    measurements: {},
    notes: 'No corner',
    performedAt: new Date().toISOString(),
    maintenanceTransactionId: null,
  });
  const corners = assessVehicle(db, vehicleId).items.filter((item) => item.ruleId === rule.id);
  assert.deepEqual(corners.map((item) => item.corner), ['LF', 'RF', 'LR', 'RR']);
  assert.equal(corners.every((item) => item.status === 'unknown'), true);
  db.close();
});

test('an engine-oil rule keeps a Colton-decision source and stays one car-level item', async () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const oil = createRule(db, admin, {
    ...blankLife({ lapInterval: null }),
    name: 'Engine oil',
    sourceType: 'Colton decision 2026-10-25 (relayed by Sarg)',
    procedureSource: 'docs/research/wheel-studs.md',
    ruleKind: 'vehicle',
  });
  const items = assessVehicle(db, vehicleId).items.filter((item) => item.ruleId === oil.id);
  assert.equal(items.length, 1);
  assert.equal(items[0].corner, null);

  const part = createPart(db, admin, {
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
  const linked = createRule(db, admin, {
    ...blankLife({ lapInterval: null }),
    name: 'Linked studs',
    partId: part.id,
    ruleKind: 'sealed_stud_set',
  });
  db.run(`UPDATE maintenance_rules SET rule_kind = 'vehicle' WHERE id = ?`, [linked.id]);
  const linkedItems = assessVehicle(db, vehicleId).items.filter((item) => item.ruleId === linked.id);
  assert.deepEqual(linkedItems.map((item) => item.corner), ['LF', 'RF', 'LR', 'RR']);
  assert.equal(linkedItems.every((item) => item.status === 'unknown'), true);
  db.close();

  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const created = await api(base, adminToken, 'POST', '/api/maintenance-rules', {
      name: 'Pads',
      action: 'inspect',
      procedureSource: 'Team notes',
      procedureRevision: 'v0',
      sourceType: 'team policy',
      ruleKind: 'vehicle',
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.rule.ruleKind, 'vehicle');
    const crew = await api(base, crewToken, 'PATCH', `/api/maintenance-rules/${created.body.rule.id}`, {
      ruleKind: 'sealed_stud_set',
    });
    assert.equal(crew.status, 403);
    const denied = await api(base, adminToken, 'GET', '/api/audit-records');
    assert.equal(
      denied.body.auditRecords.some(
        (row: { action: string; entityId: string }) =>
          row.action === 'rule_update_rejected' && row.entityId === created.body.rule.id,
      ),
      true,
    );
    const changed = await api(base, adminToken, 'PATCH', `/api/maintenance-rules/${created.body.rule.id}`, {
      ruleKind: 'sealed_stud_set',
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.rule.ruleKind, 'sealed_stud_set');
  });
});

test('createRule refuses to link a stud part to a vehicle rule', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const part = createPart(db, admin, {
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
  assert.throws(() => createRule(db, admin, {
    ...blankLife({ lapInterval: null }),
    name: 'Vehicle linked to a stud bag',
    partId: part.id,
    ruleKind: 'vehicle',
  }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 409);
    return true;
  });
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM maintenance_rules WHERE name = 'Vehicle linked to a stud bag'`) as { c: number }).c, 0);
  const audit = db.one(
    `SELECT action, entity_id FROM audit_records WHERE action = 'rule_create_rejected' AND entity_id = ?`,
    [part.id],
  ) as { action: string; entity_id: string };
  assert.equal(audit.action, 'rule_create_rejected');
  assert.equal(audit.entity_id, part.id);
  db.close();
});
