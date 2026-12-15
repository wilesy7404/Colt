import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { assessVehicle } from '../src/assessment.ts';
import { createApp } from '../src/app.ts';
import { seedUsersAndVehicle } from '../src/auth.ts';
import { exportSnapshot, restoreSnapshot } from '../src/backup.ts';
import { prepareDatabase } from '../src/bootstrap.ts';
import { SCHEMA_VERSION, createTriggers, dropTriggers, migrate, newId, openDatabase, openUnmigrated, type Store } from '../src/db.ts';
import { createPart, setPartCatalogNumber } from '../src/inventory.ts';
import { createDraftTransaction, createRule, listRules, recordInspection, commitTransaction } from '../src/maintenance.ts';
import {
  currentSpec,
  derivedDisplay,
  listCurrentSpecs,
  reviseSpec,
  seedProvenance,
  WHEEL_STUD_POLICY_TEXT,
  WHEEL_STUD_PROCEDURE_REVISION,
  WHEEL_STUD_PROCEDURE_SOURCE,
  WHEEL_STUD_SOURCE_TYPE,
} from '../src/provenance.ts';
import { actor, api, login, studFixture, studPayload, tempDb, withServer } from './helpers.ts';

const V1_SOURCE =
  "2004 Nissan 350Z owner's manual p. 6-6 (third-party copy on carmanualsonline.info, not Nissan-hosted), 80 ft-lb (108 N·m); value approved by Colton Wiles on 2026-10-25";
const V2_SOURCE =
  "2003 Nissan 350Z Owner's Manual p. 6-5, 'Wheel nut tightening torque: 80 ft-lb (108 N·m)'; corroborated in two third-party copies (carmanualsonline.info, andysautosport.com), neither Nissan-hosted";

/** Exact body for POST /api/spec-values/lug_nut_torque/revisions. Field names match the route. */
const LUG_TORQUE_2003_REVISION_PAYLOAD = {
  revision: 'v2',
  valueText: '80',
  unit: 'ft-lb',
  sourceType: 'owner manual',
  source: V2_SOURCE,
  approvedBy: 'Colton Wiles',
  approvedOn: '2026-12-14',
  decisionLabel: 'Colton decision 2026-12-14',
};

type LugRow = {
  id: string;
  revision: string;
  value_text: string;
  unit: string;
  source_type: string;
  source: string;
  approved_by: string;
  approved_on: string;
  decision_label: string;
  supersedes_id: string | null;
  created_by_user_id: string;
  created_at: string;
};

function insertSampleSpec(
  db: Store,
  input: {
    id: string;
    valueKey: string;
    revision: string;
    createdAt: string;
    supersedesId?: string | null;
    decisionLabel?: string;
  },
): void {
  const admin = actor(db, 'admin');
  db.run(
    `INSERT INTO spec_values (
      id, value_key, revision, value_text, unit, source_type, source, approved_by, approved_on,
      decision_label, supersedes_id, created_by_user_id, created_at
    ) VALUES (?, ?, ?, '1', 'count', 'team policy', ?, 'SAMPLE', '2026-12-14', ?, ?, ?, ?)`,
    [
      input.id,
      input.valueKey,
      input.revision,
      `SAMPLE ${input.revision}. Not a team citation.`,
      input.decisionLabel ?? 'SAMPLE',
      input.supersedesId ?? null,
      admin.id,
      input.createdAt,
    ],
  );
}

function lugRows(db: Store): LugRow[] {
  return db.many<LugRow>(
    `SELECT id, revision, value_text, unit, source_type, source, approved_by, approved_on,
            decision_label, supersedes_id, created_by_user_id, created_at
     FROM spec_values WHERE value_key = 'lug_nut_torque' ORDER BY revision`,
  );
}

function assertFreshLugLiterals(v1: LugRow, v2: LugRow): void {
  assert.equal(v1.revision, 'v1');
  assert.equal(v1.source, V1_SOURCE);
  assert.equal(v1.source.includes('2004'), true);
  assert.equal(v1.source.includes('p. 6-6'), true);
  assert.equal(v1.source.includes('2003'), false);
  assert.equal(v1.approved_by, 'Colton Wiles');
  assert.equal(v1.approved_on, '2026-10-25');
  assert.equal(v1.decision_label, 'Colton decision 2026-10-25');
  assert.equal(v1.value_text, '80');
  assert.equal(v1.unit, 'ft-lb');
  assert.equal(v1.source_type, 'owner manual');
  assert.equal(v1.supersedes_id, null);
  const v1Display = derivedDisplay(v1.value_text, v1.unit);
  assert.equal(v1Display?.valueText, '108');
  assert.equal(v1Display?.unit, 'N·m');

  assert.equal(v2.revision, 'v2');
  assert.equal(v2.source, V2_SOURCE);
  assert.equal(v2.source.includes('2003'), true);
  assert.equal(v2.source.includes('p. 6-5'), true);
  assert.equal(v2.source.includes('2004'), false);
  assert.equal(v2.approved_by, 'Colton Wiles');
  assert.equal(v2.approved_on, '2026-12-14');
  assert.equal(v2.decision_label, 'Colton decision 2026-12-14');
  assert.equal(v2.value_text, '80');
  assert.equal(v2.unit, 'ft-lb');
  assert.equal(v2.source_type, 'owner manual');
  assert.equal(v2.supersedes_id, v1.id);
  assert.equal(v2.created_at > v1.created_at, true);
  const v2Display = derivedDisplay(v2.value_text, v2.unit);
  assert.equal(v2Display?.valueText, '108');
  assert.equal(v2Display?.unit, 'N·m');
}

function insertHistoricalV1(db: Store): void {
  const admin = actor(db, 'admin');
  const createdAt = '2026-10-25T00:00:00.000Z';
  db.run(
    `INSERT INTO maintenance_rules (
      id, name, part_id, category, action, lap_interval, engine_hour_interval, calendar_interval_days,
      warning_threshold_laps, warning_threshold_hours, warning_threshold_days,
      critical_threshold_laps, critical_threshold_hours, critical_threshold_days,
      required_measurements_json, required_signoffs_json, procedure_source, procedure_revision,
      source_type, policy_text, life_requirement, rule_kind, safety_critical, rule_status, illustrative_draft,
      created_by_user_id, created_at, updated_at
    ) VALUES (?, 'Wheel studs', NULL, 'wheel-stud', 'inspect_and_replace', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '[]', '[]', ?, ?, ?, 'SAMPLE historical rule row for a v1-only database.', 'none required', 'sealed_stud_set', 1, 'active', 0, ?, ?, ?)`,
    [newId(), WHEEL_STUD_PROCEDURE_SOURCE, WHEEL_STUD_PROCEDURE_REVISION, WHEEL_STUD_SOURCE_TYPE, admin.id, createdAt, createdAt],
  );
  db.run(
    `INSERT INTO spec_values (
      id, value_key, revision, value_text, unit, source_type, source, approved_by, approved_on,
      decision_label, supersedes_id, created_by_user_id, created_at
    ) VALUES (?, 'lug_nut_torque', 'v1', '80', 'ft-lb', 'owner manual', ?, 'Colton Wiles', '2026-10-25', 'Colton decision 2026-10-25', NULL, ?, ?)`,
    [newId(), V1_SOURCE, admin.id, createdAt],
  );
}

function wheelStudRuleIds(db: Store): string[] {
  return (db.many(`SELECT id FROM maintenance_rules WHERE procedure_source = ? ORDER BY id`, [WHEEL_STUD_PROCEDURE_SOURCE]) as { id: string }[]).map(
    (row) => row.id,
  );
}

function auditSnapshot(db: Store): { id: string; action: string; entity_type: string; entity_id: string; after_json: string | null }[] {
  return db.many(
    `SELECT id, action, entity_type, entity_id, after_json FROM audit_records ORDER BY id`,
  );
}

async function withStoreServer(db: Store, fn: (ctx: { db: Store; base: string }) => Promise<void>): Promise<void> {
  const server: Server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  try {
    await fn({ db, base: `http://127.0.0.1:${address.port}` });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
}

test('the seeded wheel-stud rule is a sealed-stud rule and a null pass leaves it unknown', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const rules = listRules(db);
  assert.equal(rules.length, 1);
  const rule = rules[0];
  assert.equal(rule.name, 'Wheel studs');
  assert.equal(rule.partId, null);
  assert.equal(rule.sourceType, 'Colton decision 2026-10-25 (relayed by Sarg)');
  assert.equal(rule.procedureRevision, '2026-10-25');
  assert.equal(rule.procedureSource, WHEEL_STUD_PROCEDURE_SOURCE);
  assert.equal(rule.policyText, WHEEL_STUD_POLICY_TEXT);
  assert.equal(rule.lifeRequirement, 'none required');
  assert.equal(rule.lapInterval, null);
  assert.equal(rule.engineHourInterval, null);
  assert.equal(rule.calendarIntervalDays, null);
  assert.equal(rule.numericLifeConfigured, false);
  assert.equal(rule.verifiedInterval, false);
  assert.equal(rule.label, 'No life interval is required. Status comes from inspections and failures.');
  assert.equal(/impact gun|torque wrench/i.test(rule.policyText), false);

  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const corners = () =>
    assessVehicle(db, vehicleId).items.filter((entry) => entry.ruleId === rule.id);
  assert.deepEqual(corners().map((item) => item.corner), ['LF', 'RF', 'LR', 'RR']);
  assert.equal(corners().every((item) => item.status === 'unknown'), true);
  recordInspection(db, admin, {
    vehicleId,
    eventId: null,
    sessionId: null,
    ruleId: rule.id,
    componentId: null,
    inspectionKind: 'component',
    result: 'pass',
    measurements: {},
    notes: 'Clean',
    performedAt: new Date().toISOString(),
    maintenanceTransactionId: null,
  });
  assert.equal(corners().every((item) => item.status === 'unknown'), true);
  assert.equal(corners().some((item) => item.status === 'not_due'), false);
  const { kit } = studFixture(db, 'none-required-commit');
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'none-required-commit',
    vehicleId,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, admin.id),
  });
  assert.throws(() => commitTransaction(db, admin, draft.id), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(/Refusing to invent one/.test(error.message), false);
    return true;
  });
  db.close();
});

test('torque carries its own provenance and an admin edit is a new revision', async () => {
  await withServer(async ({ db, base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const admin = actor(db, 'admin');
    const current = await api(base, adminToken, 'GET', '/api/spec-values/lug_nut_torque');
    assert.equal(current.status, 200);
    assert.equal(current.body.specValue.valueText, '80');
    assert.equal(current.body.specValue.unit, 'ft-lb');
    assert.equal(current.body.specValue.revision, 'v2');
    assert.equal(current.body.specValue.sourceType, 'owner manual');
    assert.equal(current.body.specValue.source.includes('2003'), true);
    assert.equal(current.body.specValue.source.includes('p. 6-5'), true);
    assert.equal(current.body.specValue.source.includes('2004'), false);
    assert.equal(current.body.specValue.source, V2_SOURCE);
    assert.equal(current.body.specValue.createdByUserId, admin.id);
    assert.notEqual(current.body.specValue.createdByUserId, 'Colton Wiles');
    assert.equal(current.body.specValue.approvedBy, 'Colton Wiles');
    assert.equal(current.body.specValue.approvedOn, '2026-12-14');
    assert.equal(current.body.specValue.decisionLabel, 'Colton decision 2026-12-14');
    assert.equal(current.body.specValue.derived.valueText, '108');
    assert.equal(current.body.specValue.derived.unit, 'N·m');
    assert.equal(current.body.specValue.derived.factor, 1.3558179483314004);

    const sampleEdit = {
      revision: 'v3',
      valueText: '80',
      unit: 'ft-lb',
      sourceType: 'owner manual',
      source: 'SAMPLE further revision for the admin-edit test. Not a team citation.',
      approvedBy: 'SAMPLE',
      approvedOn: '2026-10-26',
    };
    const crewEdit = await api(base, crewToken, 'POST', '/api/spec-values/lug_nut_torque/revisions', sampleEdit);
    assert.equal(crewEdit.status, 403);

    const revised = await api(base, adminToken, 'POST', '/api/spec-values/lug_nut_torque/revisions', sampleEdit);
    assert.equal(revised.status, 201);
    assert.equal(revised.body.specValue.revision, 'v3');
    assert.equal(revised.body.specValue.approvedOn, '2026-10-26');
    assert.equal(revised.body.specValue.decisionLabel, 'Colton decision 2026-12-14');
    assert.equal(revised.body.specValue.source, 'SAMPLE further revision for the admin-edit test. Not a team citation.');
    const rows = db.many(
      `SELECT id, revision, supersedes_id FROM spec_values WHERE value_key = 'lug_nut_torque'`,
    ) as { id: string; revision: string; supersedes_id: string | null }[];
    const byRevision = new Map(rows.map((row) => [row.revision, row]));
    assert.equal(byRevision.get('v1')?.supersedes_id, null);
    assert.equal(byRevision.get('v2')?.supersedes_id, byRevision.get('v1')?.id);
    assert.equal(byRevision.get('v3')?.supersedes_id, byRevision.get('v2')?.id);
    const audit = db.one(
      `SELECT actor_user_id FROM audit_records WHERE action = 'spec_value_revised' AND entity_id = ?`,
      [byRevision.get('v3')?.id],
    ) as { actor_user_id: string };
    assert.equal(audit.actor_user_id, admin.id);
    assert.throws(() => db.run(`UPDATE spec_values SET value_text = '90' WHERE revision = 'v1'`), /immutable/);
  });
});

test('a fresh database stores the 2004 lug citation as history and the approved 2003 revision as current', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  assert.equal(SCHEMA_VERSION, '10');
  assert.equal((db.one(`SELECT value FROM schema_meta WHERE key = 'schema_version'`) as { value: string }).value, '10');
  const rows = lugRows(db);
  assert.equal(rows.length, 2);
  const v1 = rows.find((row) => row.revision === 'v1');
  const v2 = rows.find((row) => row.revision === 'v2');
  assert.ok(v1);
  assert.ok(v2);
  assertFreshLugLiterals(v1, v2);
  assert.equal(v1.created_by_user_id, admin.id);
  assert.equal(v2.created_by_user_id, admin.id);
  assert.notEqual(v2.created_by_user_id, null);
  assert.notEqual(v2.created_by_user_id, 'Colton Wiles');
  const current = currentSpec(db, 'lug_nut_torque');
  assert.equal(current.revision, 'v2');
  assert.equal(current.id, v2.id);
  assert.equal(current.source, V2_SOURCE);
  assert.equal(current.approvedOn, '2026-12-14');
  assert.equal(current.derived?.valueText, '108');
  assert.equal(current.derived?.unit, 'N·m');
  const seedAudit = db.one(
    `SELECT actor_user_id FROM audit_records WHERE action = 'spec_value_revised' AND entity_id = ?`,
    [v2.id],
  ) as { actor_user_id: string | null };
  assert.equal(seedAudit.actor_user_id, admin.id);
  assert.notEqual(seedAudit.actor_user_id, null);
  assert.notEqual(seedAudit.actor_user_id, 'Colton Wiles');
  db.close();
});

test('re-init does not duplicate or alter lug torque rows', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-lug-'));
  const freshPath = path.join(directory, 'fresh.sqlite');
  const first = prepareDatabase(freshPath);
  const before = lugRows(first.db);
  assert.equal(before.length, 2);
  const v1 = before.find((row) => row.revision === 'v1');
  const v2 = before.find((row) => row.revision === 'v2');
  assert.ok(v1);
  assert.ok(v2);
  assertFreshLugLiterals(v1, v2);
  first.db.close();
  const second = prepareDatabase(freshPath);
  assert.deepEqual(lugRows(second.db), before);
  seedProvenance(second.db);
  assert.deepEqual(lugRows(second.db), before);
  second.db.close();

  const oldPath = path.join(directory, 'v1-only.sqlite');
  const old = openDatabase(oldPath);
  seedUsersAndVehicle(old);
  insertHistoricalV1(old);
  const historical = lugRows(old);
  assert.equal(historical.length, 1);
  assert.equal(historical[0].revision, 'v1');
  assert.equal(historical[0].source, V1_SOURCE);
  assert.equal(historical[0].source.includes('2004'), true);
  assert.equal(historical[0].source.includes('p. 6-6'), true);
  assert.equal(historical[0].source.includes('2003'), false);
  assert.equal(historical[0].approved_by, 'Colton Wiles');
  assert.equal(historical[0].approved_on, '2026-10-25');
  old.close();
  const reopened = prepareDatabase(oldPath);
  assert.deepEqual(lugRows(reopened.db), historical);
  seedProvenance(reopened.db);
  assert.deepEqual(lugRows(reopened.db), historical);
  assert.equal(lugRows(reopened.db).some((row) => row.revision === 'v2'), false);
  reopened.db.close();
});

test('posting the 2003 lug revision on a v1-only database records the signed-in admin, and crew gets 403', async () => {
  const db = openDatabase(':memory:');
  seedUsersAndVehicle(db);
  insertHistoricalV1(db);
  const admin = actor(db, 'admin');
  const crew = actor(db, 'crew');
  await withStoreServer(db, async ({ base }) => {
    const crewToken = await login(base, 'crew');
    const adminToken = await login(base, 'admin');
    const denied = await api(
      base,
      crewToken,
      'POST',
      '/api/spec-values/lug_nut_torque/revisions',
      LUG_TORQUE_2003_REVISION_PAYLOAD,
    );
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, 'forbidden');
    assert.equal(denied.body.message, 'Race-day users cannot edit spec values.');
    const refused = db.many(
      `SELECT actor_user_id, entity_id, after_json FROM audit_records WHERE action = 'spec_revision_rejected'`,
    ) as { actor_user_id: string | null; entity_id: string; after_json: string }[];
    assert.equal(refused.length, 1);
    assert.equal(refused[0].actor_user_id, crew.id);
    assert.notEqual(refused[0].actor_user_id, null);
    assert.notEqual(refused[0].actor_user_id, 'Colton Wiles');
    assert.equal(refused[0].entity_id, 'lug_nut_torque');
    assert.match(refused[0].after_json, /403/);
    assert.equal(lugRows(db).length, 1);

    const revised = await api(
      base,
      adminToken,
      'POST',
      '/api/spec-values/lug_nut_torque/revisions',
      LUG_TORQUE_2003_REVISION_PAYLOAD,
    );
    assert.equal(revised.status, 201);
    assert.equal(revised.body.specValue.revision, 'v2');
    assert.equal(revised.body.specValue.valueText, '80');
    assert.equal(revised.body.specValue.unit, 'ft-lb');
    assert.equal(revised.body.specValue.sourceType, 'owner manual');
    assert.equal(revised.body.specValue.source, V2_SOURCE);
    assert.equal(revised.body.specValue.source.includes('2003'), true);
    assert.equal(revised.body.specValue.source.includes('p. 6-5'), true);
    assert.equal(revised.body.specValue.source.includes('2004'), false);
    assert.equal(revised.body.specValue.approvedBy, 'Colton Wiles');
    assert.equal(revised.body.specValue.approvedOn, '2026-12-14');
    assert.equal(revised.body.specValue.createdByUserId, admin.id);
    assert.notEqual(revised.body.specValue.createdByUserId, null);
    assert.notEqual(revised.body.specValue.createdByUserId, 'Colton Wiles');
    assert.equal(revised.body.specValue.decisionLabel, 'Colton decision 2026-12-14');
    assert.equal(revised.body.specValue.derived.valueText, '108');
    assert.equal(revised.body.specValue.derived.unit, 'N·m');
    const rows = lugRows(db);
    assert.equal(rows.length, 2);
    const v1 = rows.find((row) => row.revision === 'v1');
    const v2 = rows.find((row) => row.revision === 'v2');
    assert.ok(v1);
    assert.ok(v2);
    assert.equal(v1.source, V1_SOURCE);
    assert.equal(v1.approved_on, '2026-10-25');
    assert.equal(v1.decision_label, 'Colton decision 2026-10-25');
    assert.equal(v1.supersedes_id, null);
    assert.equal(v2.supersedes_id, v1.id);
    assert.equal(v2.decision_label, 'Colton decision 2026-12-14');
    assert.equal(v2.created_by_user_id, admin.id);
    const audit = db.one(
      `SELECT actor_user_id, after_json FROM audit_records WHERE action = 'spec_value_revised' AND entity_id = ?`,
      [v2.id],
    ) as { actor_user_id: string | null; after_json: string };
    assert.equal(audit.actor_user_id, admin.id);
    assert.match(audit.after_json, /Colton decision 2026-12-14/);
    assert.notEqual(audit.actor_user_id, null);
    assert.notEqual(audit.actor_user_id, 'Colton Wiles');
    assert.notEqual(audit.actor_user_id, v2.approved_by);
  });
});

test('an omitted decisionLabel copies the previous one, and a non-string is a 400 after the admin check', async () => {
  const db = openDatabase(':memory:');
  seedUsersAndVehicle(db);
  insertHistoricalV1(db);
  const crew = actor(db, 'crew');
  await withStoreServer(db, async ({ base }) => {
    const crewToken = await login(base, 'crew');
    const adminToken = await login(base, 'admin');
    const sample = {
      revision: 'sample-copy',
      valueText: '80',
      unit: 'ft-lb',
      sourceType: 'owner manual',
      source: 'SAMPLE decision-label check. Not a team citation.',
      approvedBy: 'SAMPLE',
      approvedOn: '2026-12-14',
    };
    const crewBad = await api(base, crewToken, 'POST', '/api/spec-values/lug_nut_torque/revisions', {
      ...sample,
      decisionLabel: 20261214,
    });
    assert.equal(crewBad.status, 403);
    assert.equal(crewBad.body.error, 'forbidden');
    const refused = db.many(
      `SELECT actor_user_id FROM audit_records WHERE action = 'spec_revision_rejected'`,
    ) as { actor_user_id: string | null }[];
    assert.equal(refused.length, 1);
    assert.equal(refused[0].actor_user_id, crew.id);
    assert.notEqual(refused[0].actor_user_id, null);
    assert.equal(lugRows(db).length, 1);

    const auditsAfterCrew = (db.one(`SELECT COUNT(*) AS c FROM audit_records`) as { c: number }).c;
    const adminBad = await api(base, adminToken, 'POST', '/api/spec-values/lug_nut_torque/revisions', {
      ...sample,
      decisionLabel: 20261214,
    });
    assert.equal(adminBad.status, 400);
    assert.equal(adminBad.body.error, 'validation');
    assert.equal(lugRows(db).length, 1);
    assert.equal((db.one(`SELECT COUNT(*) AS c FROM audit_records`) as { c: number }).c, auditsAfterCrew);
    assert.equal(
      (db.one(`SELECT COUNT(*) AS c FROM audit_records WHERE action = 'spec_value_revised'`) as { c: number }).c,
      0,
    );

    const emptyLabel = await api(base, adminToken, 'POST', '/api/spec-values/lug_nut_torque/revisions', {
      ...sample,
      decisionLabel: '   ',
    });
    assert.equal(emptyLabel.status, 400);
    assert.equal(emptyLabel.body.error, 'validation');
    assert.equal(lugRows(db).length, 1);
    assert.equal((db.one(`SELECT COUNT(*) AS c FROM audit_records`) as { c: number }).c, auditsAfterCrew);

    const copied = await api(base, adminToken, 'POST', '/api/spec-values/lug_nut_torque/revisions', sample);
    assert.equal(copied.status, 201);
    assert.equal(copied.body.specValue.revision, 'sample-copy');
    assert.equal(copied.body.specValue.decisionLabel, 'Colton decision 2026-10-25');
    const copiedRow = lugRows(db).find((row) => row.revision === 'sample-copy');
    assert.equal(copiedRow?.decision_label, 'Colton decision 2026-10-25');
    assert.equal(copiedRow?.supersedes_id, lugRows(db).find((row) => row.revision === 'v1')?.id);
  });
});

test('seeding fills only the missing wheel-stud rule or the missing lug revisions, then stays put', () => {
  const specOnly = tempDb();
  const specBefore = lugRows(specOnly);
  assert.equal(specBefore.length, 2);
  specOnly.run(`DELETE FROM maintenance_rules WHERE procedure_source = ?`, [WHEEL_STUD_PROCEDURE_SOURCE]);
  assert.equal(wheelStudRuleIds(specOnly).length, 0);
  seedProvenance(specOnly);
  assert.equal(wheelStudRuleIds(specOnly).length, 1);
  assert.deepEqual(lugRows(specOnly), specBefore);
  const rulesAfterSpec = wheelStudRuleIds(specOnly);
  seedProvenance(specOnly);
  assert.deepEqual(lugRows(specOnly), specBefore);
  assert.deepEqual(wheelStudRuleIds(specOnly), rulesAfterSpec);
  specOnly.close();

  const ruleOnly = tempDb();
  const ruleBefore = wheelStudRuleIds(ruleOnly);
  assert.equal(ruleBefore.length, 1);
  const specIds = lugRows(ruleOnly).map((row) => row.id);
  dropTriggers(ruleOnly);
  ruleOnly.run(`DELETE FROM spec_values WHERE value_key = 'lug_nut_torque'`);
  ruleOnly.run(`DELETE FROM audit_records WHERE entity_id IN (${specIds.map(() => '?').join(', ')})`, specIds);
  createTriggers(ruleOnly);
  assert.equal(lugRows(ruleOnly).length, 0);
  seedProvenance(ruleOnly);
  const seeded = lugRows(ruleOnly);
  assert.equal(seeded.length, 2);
  const seededV1 = seeded.find((row) => row.revision === 'v1');
  const seededV2 = seeded.find((row) => row.revision === 'v2');
  assert.ok(seededV1);
  assert.ok(seededV2);
  assertFreshLugLiterals(seededV1, seededV2);
  assert.deepEqual(wheelStudRuleIds(ruleOnly), ruleBefore);
  const frozenSpecs = lugRows(ruleOnly);
  const frozenRules = wheelStudRuleIds(ruleOnly);
  const frozenAudits = auditSnapshot(ruleOnly);
  seedProvenance(ruleOnly);
  assert.deepEqual(lugRows(ruleOnly), frozenSpecs);
  assert.deepEqual(wheelStudRuleIds(ruleOnly), frozenRules);
  assert.deepEqual(auditSnapshot(ruleOnly), frozenAudits);
  ruleOnly.close();
});

test('decisionLabel null, array, object, and boolean are refused without a revision or audit', async () => {
  await withServer(async ({ db, base }) => {
    const adminToken = await login(base, 'admin');
    const beforeRows = lugRows(db);
    const beforeAudits = (db.one(`SELECT COUNT(*) AS c FROM audit_records WHERE action = 'spec_value_revised'`) as { c: number }).c;
    for (const decisionLabel of [null, [], {}, true]) {
      const response = await api(base, adminToken, 'POST', '/api/spec-values/lug_nut_torque/revisions', {
        revision: 'sample-bad-label',
        valueText: '80',
        unit: 'ft-lb',
        sourceType: 'owner manual',
        source: 'SAMPLE rejected decision label. Not a team citation.',
        approvedBy: 'SAMPLE',
        approvedOn: '2026-12-14',
        decisionLabel,
      });
      assert.equal(response.status, 400, `decisionLabel ${JSON.stringify(decisionLabel)}`);
      assert.equal(response.body.error, 'validation');
      assert.deepEqual(lugRows(db), beforeRows);
      assert.equal(
        (db.one(`SELECT COUNT(*) AS c FROM audit_records WHERE action = 'spec_value_revised'`) as { c: number }).c,
        beforeAudits,
      );
    }
  });
});

test('startup leaves the ac00880 lug-torque row as the only current revision', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-ac00880-'));
  const dbPath = path.join(directory, 'v1.sqlite');
  const db = openDatabase(dbPath);
  seedUsersAndVehicle(db);
  const admin = actor(db, 'admin');
  const createdAt = '2026-10-25T00:00:00.000Z';
  db.run(
    `INSERT INTO maintenance_rules (
      id, name, part_id, category, action, lap_interval, engine_hour_interval, calendar_interval_days,
      warning_threshold_laps, warning_threshold_hours, warning_threshold_days,
      critical_threshold_laps, critical_threshold_hours, critical_threshold_days,
      required_measurements_json, required_signoffs_json, procedure_source, procedure_revision,
      source_type, policy_text, life_requirement, rule_kind, safety_critical, rule_status, illustrative_draft,
      created_by_user_id, created_at, updated_at
    ) VALUES (?, 'Wheel studs', NULL, 'wheel-stud', 'inspect_and_replace', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '[]', '[]', ?, ?, ?, ?, 'none required', 'sealed_stud_set', 1, 'active', 0, ?, ?, ?)`,
    [newId(), WHEEL_STUD_PROCEDURE_SOURCE, WHEEL_STUD_PROCEDURE_REVISION, WHEEL_STUD_SOURCE_TYPE, WHEEL_STUD_POLICY_TEXT, admin.id, createdAt, createdAt],
  );
  assert.equal((db.one(`SELECT value FROM schema_meta WHERE key = 'schema_version'`) as { value: string }).value, '10');
  db.exec(fs.readFileSync(new URL('./fixtures/seed-ac00880.sql', import.meta.url), 'utf8'));
  const loaded = lugRows(db);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].revision, 'v1');
  assert.equal(loaded[0].source, V1_SOURCE);
  assert.equal(loaded[0].decision_label, 'Colton decision 2026-10-25');
  assert.equal(loaded[0].created_by_user_id, admin.id);
  const specId = loaded[0].id;
  db.run(
    `INSERT INTO audit_records (id, actor_user_id, action, entity_type, entity_id, before_json, after_json, created_at)
     VALUES (?, ?, 'spec_value_revised', 'spec_value', ?, NULL, ?, ?)`,
    [newId(), admin.id, specId, JSON.stringify({ valueKey: 'lug_nut_torque', revision: 'v1', seeded: true }), createdAt],
  );
  const before = lugRows(db);
  const beforeAudits = auditSnapshot(db);
  db.close();

  const current = prepareDatabase(dbPath);
  migrate(current.db);
  assert.equal((current.db.one(`SELECT value FROM schema_meta WHERE key = 'schema_version'`) as { value: string }).value, '10');
  const rows = lugRows(current.db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].revision, 'v1');
  assert.equal(rows[0].value_text, '80');
  assert.equal(rows[0].unit, 'ft-lb');
  assert.equal(rows[0].source_type, 'owner manual');
  assert.equal(rows[0].source.includes('2004'), true);
  assert.equal(rows[0].source.includes('p. 6-6'), true);
  assert.equal(rows[0].source.includes('2003'), false);
  assert.equal(rows[0].source, V1_SOURCE);
  assert.equal(rows[0].approved_by, 'Colton Wiles');
  assert.equal(rows[0].approved_on, '2026-10-25');
  assert.equal(rows[0].decision_label, 'Colton decision 2026-10-25');
  assert.equal(rows[0].supersedes_id, null);
  const shown = currentSpec(current.db, 'lug_nut_torque');
  assert.equal(shown.revision, 'v1');
  assert.equal(shown.id, rows[0].id);
  assert.equal(rows.some((row) => row.revision === 'v2'), false);
  assert.deepEqual(rows, before);
  const withoutTree = (rows: ReturnType<typeof auditSnapshot>) => rows.filter((row) => row.action !== 'vehicle_node_created');
  assert.deepEqual(withoutTree(auditSnapshot(current.db)), withoutTree(beforeAudits));
  seedProvenance(current.db);
  assert.deepEqual(lugRows(current.db), before);
  assert.equal(lugRows(current.db).some((row) => row.revision === 'v2'), false);
  assert.deepEqual(withoutTree(auditSnapshot(current.db)), withoutTree(beforeAudits));
  current.db.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test('equal created_at still resolves the current lug revision through the supersedes link', () => {
  const db = openDatabase(':memory:');
  seedUsersAndVehicle(db);
  const admin = actor(db, 'admin');
  const table = db.one(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'spec_values'`) as { sql: string };
  assert.equal(/without\s+rowid/i.test(table.sql), false);
  const createdAt = '2026-12-14T00:00:00.000Z';
  const v1Id = newId();
  const v2Id = newId();
  db.run(
    `INSERT INTO spec_values (
      id, value_key, revision, value_text, unit, source_type, source, approved_by, approved_on,
      decision_label, supersedes_id, created_by_user_id, created_at
    ) VALUES (?, 'lug_nut_torque', 'v1', '80', 'ft-lb', 'owner manual', ?, 'Colton Wiles', '2026-10-25', 'Colton decision 2026-10-25', NULL, ?, ?)`,
    [v1Id, V1_SOURCE, admin.id, createdAt],
  );
  db.run(
    `INSERT INTO spec_values (
      id, value_key, revision, value_text, unit, source_type, source, approved_by, approved_on,
      decision_label, supersedes_id, created_by_user_id, created_at
    ) VALUES (?, 'lug_nut_torque', 'v2', '80', 'ft-lb', 'owner manual', ?, 'Colton Wiles', '2026-12-14', 'Colton decision 2026-12-14', ?, ?, ?)`,
    [v2Id, V2_SOURCE, v1Id, admin.id, createdAt],
  );
  const rowids = db.many(`SELECT id, revision, rowid FROM spec_values WHERE value_key = 'lug_nut_torque' ORDER BY rowid`) as {
    id: string;
    revision: string;
    rowid: number;
  }[];
  assert.equal(rowids[0].revision, 'v1');
  assert.equal(rowids[1].revision, 'v2');
  assert.equal(rowids[1].rowid > rowids[0].rowid, true);
  const rows = lugRows(db);
  assert.equal(rows.length, 2);
  assert.equal(rows.find((row) => row.revision === 'v1')?.created_at, createdAt);
  assert.equal(rows.find((row) => row.revision === 'v2')?.created_at, createdAt);
  const current = currentSpec(db, 'lug_nut_torque');
  assert.equal(current.revision, 'v2');
  assert.equal(current.id, v2Id);
  assert.equal(current.createdAt, createdAt);
  assert.equal(current.supersedesId, v1Id);

  const earlierId = newId();
  const laterId = newId();
  // Two roots are a pre-v9 fork. The indexes forbid it; drop them to exercise the tiebreak fallback.
  db.exec('DROP INDEX IF EXISTS idx_spec_values_one_root');
  db.exec('DROP INDEX IF EXISTS idx_spec_values_supersedes');
  db.run(
    `INSERT INTO spec_values (
      id, value_key, revision, value_text, unit, source_type, source, approved_by, approved_on,
      decision_label, supersedes_id, created_by_user_id, created_at
    ) VALUES (?, 'SAMPLE_tiebreak', 'a', '1', 'ft-lb', 'owner manual', 'SAMPLE earlier rowid. Not a team citation.', 'SAMPLE', '2026-12-14', 'SAMPLE', NULL, ?, ?)`,
    [earlierId, admin.id, createdAt],
  );
  db.run(
    `INSERT INTO spec_values (
      id, value_key, revision, value_text, unit, source_type, source, approved_by, approved_on,
      decision_label, supersedes_id, created_by_user_id, created_at
    ) VALUES (?, 'SAMPLE_tiebreak', 'b', '1', 'ft-lb', 'owner manual', 'SAMPLE later rowid. Not a team citation.', 'SAMPLE', '2026-12-14', 'SAMPLE', NULL, ?, ?)`,
    [laterId, admin.id, createdAt],
  );
  const tie = db.many(`SELECT id, rowid FROM spec_values WHERE value_key = 'SAMPLE_tiebreak' ORDER BY rowid`) as {
    id: string;
    rowid: number;
  }[];
  assert.equal(tie[1].rowid > tie[0].rowid, true);
  assert.equal(currentSpec(db, 'SAMPLE_tiebreak').id, tie[1].id);
  const listedTie = listCurrentSpecs(db).filter((row) => row.valueKey === 'SAMPLE_tiebreak');
  assert.equal(listedTie.length, 1);
  assert.equal(listedTie[0].id, tie[1].id);
  db.close();
});

test('two revisions posted back to back chain onto each other', async () => {
  const db = openDatabase(':memory:');
  seedUsersAndVehicle(db);
  const originalId = newId();
  insertSampleSpec(db, {
    id: originalId,
    valueKey: 'SAMPLE_chain',
    revision: 'sample-original',
    createdAt: '2026-12-14T00:00:00.000Z',
    decisionLabel: 'SAMPLE-ORIGINAL',
  });
  await withStoreServer(db, async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const sample = {
      valueText: '1',
      unit: 'count',
      sourceType: 'team policy',
      approvedBy: 'SAMPLE',
      approvedOn: '2026-12-14',
      decisionLabel: 'SAMPLE',
    };
    const first = await api(base, adminToken, 'POST', '/api/spec-values/SAMPLE_chain/revisions', {
      ...sample,
      revision: 'sample-chain-1',
      source: 'SAMPLE first chained revision. Not a team citation.',
    });
    assert.equal(first.status, 201);
    assert.equal(first.body.specValue.supersedesId, originalId);
    const second = await api(base, adminToken, 'POST', '/api/spec-values/SAMPLE_chain/revisions', {
      ...sample,
      revision: 'sample-chain-2',
      source: 'SAMPLE second chained revision. Not a team citation.',
    });
    assert.equal(second.status, 201);
    assert.equal(second.body.specValue.supersedesId, first.body.specValue.id);
    assert.notEqual(second.body.specValue.supersedesId, originalId);
    const stored = db.one(`SELECT supersedes_id FROM spec_values WHERE revision = 'sample-chain-2'`) as {
      supersedes_id: string;
    };
    assert.equal(stored.supersedes_id, first.body.specValue.id);
    const current = currentSpec(db, 'SAMPLE_chain');
    assert.equal(current.revision, 'sample-chain-2');
    assert.equal(current.supersedesId, first.body.specValue.id);
  });
});

test('reviseSpec reads the current row inside BEGIN IMMEDIATE', () => {
  const db = openDatabase(':memory:');
  seedUsersAndVehicle(db);
  const admin = actor(db, 'admin');
  const originalId = newId();
  const firstId = newId();
  insertSampleSpec(db, {
    id: originalId,
    valueKey: 'SAMPLE_race',
    revision: 'sample-original',
    createdAt: '2026-12-14T00:00:00.000Z',
    decisionLabel: 'SAMPLE-ORIGINAL',
  });
  const exec = db.exec.bind(db);
  let pending = true;
  db.exec = (sql: string) => {
    if (pending && sql === 'BEGIN IMMEDIATE') {
      pending = false;
      insertSampleSpec(db, {
        id: firstId,
        valueKey: 'SAMPLE_race',
        revision: 'sample-chain-1',
        createdAt: '2026-12-14T00:00:01.000Z',
        supersedesId: originalId,
        decisionLabel: 'SAMPLE-FIRST',
      });
    }
    exec(sql);
  };
  try {
    const posted = reviseSpec(db, admin, 'SAMPLE_race', {
      revision: 'sample-chain-2',
      valueText: '1',
      unit: 'count',
      sourceType: 'team policy',
      source: 'SAMPLE second revision landed after BEGIN IMMEDIATE. Not a team citation.',
      approvedBy: 'SAMPLE',
      approvedOn: '2026-12-14',
    });
    assert.equal(posted.supersedesId, firstId);
    assert.notEqual(posted.supersedesId, originalId);
    assert.equal(posted.decisionLabel, 'SAMPLE-FIRST');
    const stored = db.one(`SELECT supersedes_id FROM spec_values WHERE revision = 'sample-chain-2'`) as {
      supersedes_id: string;
    };
    assert.equal(stored.supersedes_id, firstId);
  } finally {
    db.exec = exec;
    db.close();
  }
});

test('a forked spec keeps the newer created_at row as the only current row', () => {
  const db = openDatabase(':memory:');
  seedUsersAndVehicle(db);
  const newerId = newId();
  const olderId = newId();
  const otherId = newId();
  // Two roots are a pre-v9 fork. The indexes forbid it; drop them to exercise the tiebreak fallback.
  db.exec('DROP INDEX IF EXISTS idx_spec_values_one_root');
  db.exec('DROP INDEX IF EXISTS idx_spec_values_supersedes');
  const newerAt = '2026-12-14T00:00:02.000Z';
  const olderAt = '2026-12-14T00:00:01.000Z';
  // Insert the other key first, then the newer fork row, then the older one.
  // The newer timestamp has the lower rowid, so created_at ASC and rowid-only both pick the wrong row.
  insertSampleSpec(db, {
    id: otherId,
    valueKey: 'SAMPLE_other',
    revision: 'only',
    createdAt: newerAt,
  });
  insertSampleSpec(db, {
    id: newerId,
    valueKey: 'SAMPLE_fork',
    revision: 'newer',
    createdAt: newerAt,
  });
  insertSampleSpec(db, {
    id: olderId,
    valueKey: 'SAMPLE_fork',
    revision: 'older',
    createdAt: olderAt,
  });
  const fork = db.many(
    `SELECT id, created_at, supersedes_id, rowid FROM spec_values WHERE value_key = 'SAMPLE_fork' ORDER BY rowid`,
  ) as { id: string; created_at: string; supersedes_id: string | null; rowid: number }[];
  assert.equal(fork.length, 2);
  assert.equal(fork[0].id, newerId);
  assert.equal(fork[1].id, olderId);
  assert.equal(fork[0].supersedes_id, null);
  assert.equal(fork[1].supersedes_id, null);
  assert.equal(fork[0].created_at > fork[1].created_at, true);
  assert.equal(fork[1].rowid > fork[0].rowid, true);
  const current = currentSpec(db, 'SAMPLE_fork');
  assert.equal(current.id, newerId);
  assert.equal(current.revision, 'newer');
  const listed = listCurrentSpecs(db);
  assert.deepEqual(listed.map((row) => row.valueKey), ['SAMPLE_fork', 'SAMPLE_other']);
  assert.equal(listed.filter((row) => row.valueKey === 'SAMPLE_fork').length, 1);
  assert.equal(listed[0].id, newerId);
  assert.equal(listed.find((row) => row.valueKey === 'SAMPLE_other')?.id, otherId);
  db.close();
});

test('spec value backup restores rowid order and the same current revision', () => {
  const db = openDatabase(':memory:');
  seedUsersAndVehicle(db);
  const createdAt = '2026-12-14T00:00:00.000Z';
  const firstId = newId();
  const secondId = newId();
  const olderId = newId();
  // Two roots are a pre-v9 fork. The indexes forbid it; drop them to exercise the tiebreak fallback.
  db.exec('DROP INDEX IF EXISTS idx_spec_values_one_root');
  db.exec('DROP INDEX IF EXISTS idx_spec_values_supersedes');
  insertSampleSpec(db, {
    id: firstId,
    valueKey: 'SAMPLE_equal',
    revision: 'first',
    createdAt,
  });
  insertSampleSpec(db, {
    id: secondId,
    valueKey: 'SAMPLE_equal',
    revision: 'second',
    createdAt,
  });
  insertSampleSpec(db, {
    id: olderId,
    valueKey: 'SAMPLE_older',
    revision: 'only',
    createdAt: '2026-12-13T00:00:00.000Z',
  });
  const beforeIds = (db.many(`SELECT id FROM spec_values ORDER BY rowid`) as { id: string }[]).map((row) => row.id);
  const byCreated = (db.many(`SELECT id FROM spec_values ORDER BY created_at ASC, rowid ASC`) as { id: string }[]).map(
    (row) => row.id,
  );
  assert.notDeepEqual(beforeIds, byCreated);
  assert.equal(currentSpec(db, 'SAMPLE_equal').id, secondId);
  assert.equal(currentSpec(db, 'SAMPLE_equal').revision, 'second');
  const snapshot = exportSnapshot(db);
  assert.deepEqual(snapshot.tables.spec_values.map((row) => row.id), beforeIds);
  const empty = openDatabase(':memory:');
  empty.exec('DROP INDEX IF EXISTS idx_spec_values_one_root');
  empty.exec('DROP INDEX IF EXISTS idx_spec_values_supersedes');
  restoreSnapshot(empty, snapshot, { actorUserId: null, note: 'SAMPLE spec row order' });
  const afterIds = (empty.many(`SELECT id FROM spec_values ORDER BY rowid`) as { id: string }[]).map((row) => row.id);
  assert.deepEqual(afterIds, beforeIds);
  const tie = empty.many(
    `SELECT id, revision, created_at, rowid FROM spec_values WHERE value_key = 'SAMPLE_equal' ORDER BY rowid`,
  ) as { id: string; revision: string; created_at: string; rowid: number }[];
  assert.equal(tie.length, 2);
  assert.equal(tie[0].created_at, tie[1].created_at);
  assert.equal(tie[0].created_at, createdAt);
  assert.equal(tie[1].rowid > tie[0].rowid, true);
  assert.equal(tie[1].id, secondId);
  const restored = currentSpec(empty, 'SAMPLE_equal');
  assert.equal(restored.id, secondId);
  assert.equal(restored.revision, 'second');
  const listed = listCurrentSpecs(empty).filter((row) => row.valueKey === 'SAMPLE_equal');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, secondId);
  assert.equal(currentSpec(empty, 'SAMPLE_older').id, olderId);
  empty.close();
  db.close();
});

test('an older superseding revision stays current for reads and for the next revision', async () => {
  const db = openDatabase(':memory:');
  seedUsersAndVehicle(db);
  const admin = actor(db, 'admin');
  const v1Id = newId();
  const v2Id = newId();
  const v1CreatedAt = '2026-12-14T00:00:02.000Z';
  const v2CreatedAt = '2026-12-14T00:00:01.000Z';
  db.run(
    `INSERT INTO spec_values (
      id, value_key, revision, value_text, unit, source_type, source, approved_by, approved_on,
      decision_label, supersedes_id, created_by_user_id, created_at
    ) VALUES (?, 'lug_nut_torque', 'v1', '80', 'ft-lb', 'owner manual', ?, 'Colton Wiles', '2026-10-25', 'Colton decision 2026-10-25', NULL, ?, ?)`,
    [v1Id, V1_SOURCE, admin.id, v1CreatedAt],
  );
  db.run(
    `INSERT INTO spec_values (
      id, value_key, revision, value_text, unit, source_type, source, approved_by, approved_on,
      decision_label, supersedes_id, created_by_user_id, created_at
    ) VALUES (?, 'lug_nut_torque', 'v2', '80', 'ft-lb', 'owner manual', ?, 'Colton Wiles', '2026-12-14', 'Colton decision 2026-12-14', ?, ?, ?)`,
    [v2Id, V2_SOURCE, v1Id, admin.id, v2CreatedAt],
  );
  assert.equal(v2CreatedAt < v1CreatedAt, true);
  const current = currentSpec(db, 'lug_nut_torque');
  assert.equal(current.revision, 'v2');
  assert.equal(current.id, v2Id);
  assert.equal(current.createdAt, v2CreatedAt);
  const listed = listCurrentSpecs(db).filter((row) => row.valueKey === 'lug_nut_torque');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].revision, 'v2');
  assert.equal(listed[0].id, v2Id);
  await withStoreServer(db, async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const posted = await api(base, adminToken, 'POST', '/api/spec-values/lug_nut_torque/revisions', {
      revision: 'sample-after-older-v2',
      valueText: '80',
      unit: 'ft-lb',
      sourceType: 'owner manual',
      source: 'SAMPLE revision to read previous. Not a team citation.',
      approvedBy: 'SAMPLE',
      approvedOn: '2026-12-14',
      decisionLabel: 'SAMPLE',
    });
    assert.equal(posted.status, 201);
    assert.equal(posted.body.specValue.supersedesId, v2Id);
    const stored = db.one(`SELECT supersedes_id FROM spec_values WHERE revision = 'sample-after-older-v2'`) as {
      supersedes_id: string;
    };
    assert.equal(stored.supersedes_id, v2Id);
  });
});

test('a new rule must name a source type, and unspecified cannot be saved again', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  assert.throws(
    () =>
      createRule(db, admin, {
        name: 'Unsourced',
        partId: null,
        category: '',
        action: 'inspect',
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
        procedureSource: 'notes',
        procedureRevision: 'v0',
        sourceType: 'unspecified',
        policyText: '',
        safetyCritical: false,
        ruleStatus: 'draft',
        illustrativeDraft: false,
      }),
    /sourceType/,
  );
  db.close();
});

test('a not-stated life stays unknown, and none required is an audited admin action', async () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const blank = createRule(db, admin, {
    name: 'Not stated life',
    partId: null,
    category: '',
    action: 'inspect',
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
    lifeRequirement: 'not stated',
    safetyCritical: true,
    ruleStatus: 'active',
    illustrativeDraft: false,
  });
  recordInspection(db, admin, {
    vehicleId,
    eventId: null,
    sessionId: null,
    ruleId: blank.id,
    componentId: null,
    inspectionKind: 'component',
    result: 'pass',
    measurements: {},
    notes: '',
    performedAt: new Date().toISOString(),
    maintenanceTransactionId: null,
  });
  const blankItem = assessVehicle(db, vehicleId).items.find((item) => item.ruleId === blank.id);
  assert.equal(blankItem?.status, 'unknown');

  const stated = createRule(db, admin, {
    name: 'None required life',
    partId: null,
    category: '',
    action: 'inspect',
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
    procedureSource: 'docs/research/wheel-studs.md',
    procedureRevision: '2026-10-25',
    sourceType: 'Colton decision 2026-10-25 (relayed by Sarg)',
    policyText: 'Life is none required.',
    lifeRequirement: 'none required',
    safetyCritical: false,
    ruleStatus: 'active',
    illustrativeDraft: false,
  });
  const audit = db.one(`SELECT after_json FROM audit_records WHERE action = 'rule_created' AND entity_id = ?`, [stated.id]) as {
    after_json: string;
  };
  assert.match(audit.after_json, /none required/);
  assert.match(audit.after_json, /Colton decision 2026-10-25/);
  db.close();

  await withServer(async ({ base }) => {
    const crewToken = await login(base, 'crew');
    const rejected = await api(base, crewToken, 'POST', '/api/maintenance-rules', {
      name: 'Crew life',
      action: 'inspect',
      procedureSource: 'notes',
      procedureRevision: 'v0',
      sourceType: 'team policy',
      lifeRequirement: 'none required',
    });
    assert.equal(rejected.status, 403);
  });
});

test('schema version 2 gains provenance columns and a nullable stud part number', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-v2-'));
  const dbPath = path.join(directory, 'v2.sqlite');
  const db = openUnmigrated(dbPath);
  db.exec(fs.readFileSync(new URL('./fixtures/schema-v2.sql', import.meta.url), 'utf8'));
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES ('user-1', 'admin', 'Admin', 'administrator', 'hash', 1, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO maintenance_rules (
      id, name, category, action, procedure_source, procedure_revision, safety_critical, rule_status,
      illustrative_draft, created_by_user_id, created_at, updated_at
    ) VALUES ('rule-1', 'Old rule', '', 'inspect', 'old notes', 'v0', 0, 'draft', 0, 'user-1', ?, ?)`,
    [now, now],
  );
  migrate(db);
  const migrated = db.one(`SELECT source_type, policy_text FROM maintenance_rules WHERE id = 'rule-1'`) as {
    source_type: string;
    policy_text: string;
  };
  assert.equal(migrated.source_type, 'unspecified');
  assert.equal(migrated.policy_text, '');
  assert.equal((db.one(`SELECT value FROM schema_meta WHERE key = 'schema_version'`) as { value: string }).value, SCHEMA_VERSION);
  assert.equal((db.one(`SELECT rule_kind FROM maintenance_rules WHERE id = 'rule-1'`) as { rule_kind: string }).rule_kind, 'vehicle');
  db.run(
    `INSERT INTO parts (
      id, catalog_number, description, unit_of_measure, category, kit_kind, sealed_set_size, created_at, updated_at
    ) VALUES ('stud-1', NULL, 'extended studs', 'sealed set of 5', 'wheel-stud', 'sealed_stud_set', 5, ?, ?)`,
    [now, now],
  );
  assert.equal((db.one(`SELECT catalog_number FROM parts WHERE id = 'stud-1'`) as { catalog_number: string | null }).catalog_number, null);
  db.close();

  const fresh = tempDb();
  const admin = actor(fresh, 'admin');
  const part = createPart(fresh, admin, {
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
  assert.equal(part.catalogNumber, null);
  const filled = setPartCatalogNumber(fresh, admin, part.id, 'filled-later');
  assert.equal(filled.catalogNumber, 'filled-later');
  fresh.close();
});
