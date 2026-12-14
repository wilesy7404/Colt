import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessVehicle } from '../src/assessment.ts';
import { ruleUsesSealedStudSet as fromWork } from '../src/component-work.ts';
import { AppError } from '../src/errors.ts';
import { createPart } from '../src/inventory.ts';
import { createRule, listRules, recordInspection, updateRule } from '../src/maintenance.ts';
import { WHEEL_STUD_PROCEDURE_SOURCE } from '../src/provenance.ts';
import { ruleUsesSealedStudSet as fromShared } from '../src/stud-rules.ts';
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

test('component-work uses the shared sealed-stud helper', () => {
  assert.equal(fromWork, fromShared);
});

test('the seeded wheel-stud rule cannot leave sealed_stud_set', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const rule = listRules(db).find((item) => item.procedureSource === WHEEL_STUD_PROCEDURE_SOURCE);
  if (!rule) throw new Error('missing seeded stud rule');
  assert.equal(rule.partId, null);
  assert.throws(() => updateRule(db, admin, rule.id, { ...blankLife({ lapInterval: null, lifeRequirement: 'none required' }), name: rule.name, ruleKind: 'vehicle', procedureSource: rule.procedureSource, procedureRevision: rule.procedureRevision, sourceType: rule.sourceType, policyText: rule.policyText }), (error: unknown) => {
    assert.equal((error as { status: number }).status, 409);
    return true;
  });
  const audit = db.one(
    `SELECT actor_user_id, after_json FROM audit_records WHERE entity_id = ? AND action = 'rule_kind_change_rejected'`,
    [rule.id],
  ) as { actor_user_id: string; after_json: string };
  assert.equal(audit.actor_user_id, admin.id);
  assert.equal(JSON.parse(audit.after_json).refused, true);
  assert.equal(listRules(db).find((item) => item.id === rule.id)?.ruleKind, 'sealed_stud_set');
  const other = createRule(db, admin, {
    ...blankLife({ lapInterval: null, lifeRequirement: 'none required', ruleKind: 'sealed_stud_set' }),
    name: 'Another stud rule',
    procedureSource: 'Team notes that are not the wheel-stud research file',
  });
  assert.throws(
    () => updateRule(db, admin, other.id, { ...blankLife(), name: other.name, ruleKind: 'vehicle', procedureSource: 'Team notes that are not the wheel-stud research file', procedureRevision: 'v0' }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.status, 409);
      assert.match(error.message, /sealed stud rule cannot change rule kind/);
      return true;
    },
  );
  assert.equal(listRules(db).find((item) => item.id === other.id)?.ruleKind, 'sealed_stud_set');
  db.close();
});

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
    const crewPost = await api(base, crewToken, 'POST', '/api/maintenance-rules', {
      name: 'Crew pads',
      action: 'inspect',
      procedureSource: 'Team notes',
      procedureRevision: 'v0',
      sourceType: 'team policy',
      ruleKind: 'sealed_stud_set',
    });
    assert.equal(crewPost.status, 403);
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
    assert.equal(
      denied.body.auditRecords.some((row: { action: string; afterJson?: string }) => {
        if (row.action !== 'rule_create_rejected' || !row.afterJson) return false;
        const after = JSON.parse(row.afterJson) as { status?: number; ruleKind?: string };
        return after.status === 403 && after.ruleKind === 'sealed_stud_set';
      }),
      true,
    );
    const changed = await api(base, adminToken, 'PATCH', `/api/maintenance-rules/${created.body.rule.id}`, {
      ruleKind: 'sealed_stud_set',
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.rule.ruleKind, 'sealed_stud_set');
    const studPart = await api(base, adminToken, 'POST', '/api/parts', {
      description: 'extended studs',
      unitOfMeasure: 'sealed set of 5',
      kitKind: 'sealed_stud_set',
    });
    const studRule = await api(base, adminToken, 'POST', '/api/maintenance-rules', {
      name: 'Linked studs',
      action: 'inspect',
      procedureSource: 'Team notes',
      procedureRevision: 'v0',
      sourceType: 'team policy',
      lifeRequirement: 'none required',
      ruleKind: 'sealed_stud_set',
      partId: studPart.body.part.id,
    });
    assert.equal(studRule.status, 201);
    const refusedKind = await api(base, adminToken, 'PATCH', `/api/maintenance-rules/${studRule.body.rule.id}`, {
      ruleKind: 'vehicle',
    });
    assert.equal(refusedKind.status, 409);
    const afterRefuse = await api(base, adminToken, 'GET', '/api/audit-records');
    assert.equal(
      afterRefuse.body.auditRecords.some(
        (row: { action: string; entityId: string }) =>
          row.action === 'rule_kind_change_rejected' && row.entityId === studRule.body.rule.id,
      ),
      true,
    );
    assert.equal((await api(base, adminToken, 'GET', '/api/maintenance-rules')).body.rules.find((row: { id: string }) => row.id === studRule.body.rule.id).ruleKind, 'sealed_stud_set');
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
