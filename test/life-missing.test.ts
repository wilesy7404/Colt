import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPart } from '../src/inventory.ts';
import { commitTransaction, createDraftTransaction, createRule } from '../src/maintenance.ts';
import { actor, tempDb } from './helpers.ts';

test('a sealed stud rule with no interval is refused instead of inventing one', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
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
  const rule = createRule(db, admin, {
    name: 'Empty stud life',
    partId: part.id,
    category: 'wheel-stud',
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
    ruleKind: 'sealed_stud_set',
    safetyCritical: true,
    ruleStatus: 'active',
    illustrativeDraft: false,
  });
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'no-invented-interval',
    vehicleId,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: { kitId: 'not-opened', wheel: 'LF', studs: [], performedAt: new Date().toISOString(), signoffs: ['work_completed'] },
  });
  assert.throws(() => commitTransaction(db, admin, draft.id), /Refusing to invent one/);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM stock_movements WHERE movement_type = 'consume'`) as { c: number }).c, 0);
  db.close();
});
