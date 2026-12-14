import assert from 'node:assert/strict';
import { test } from 'node:test';
import { linkPartCategory } from '../src/component-work.ts';
import { AppError } from '../src/errors.ts';
import { approveCatalogItem, createPart, setPartCatalogNumber } from '../src/inventory.ts';
import { createRule, getRule, updateRule } from '../src/maintenance.ts';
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
