import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { assessVehicle } from '../src/assessment.ts';
import { prepareDatabase } from '../src/bootstrap.ts';
import { SCHEMA_VERSION, migrate, openDatabase, openUnmigrated } from '../src/db.ts';
import { createPart, setPartCatalogNumber } from '../src/inventory.ts';
import { createDraftTransaction, createRule, listRules, recordInspection, commitTransaction } from '../src/maintenance.ts';
import {
  appendLugNutTorqueSourceRevision,
  derivedDisplay,
  LUG_NUT_TORQUE_SOURCE,
  LUG_NUT_TORQUE_SOURCE_PRIOR,
  LUG_NUT_TORQUE_SOURCE_REVISION,
  WHEEL_STUD_POLICY_TEXT,
  WHEEL_STUD_PROCEDURE_SOURCE,
} from '../src/provenance.ts';
import { actor, api, login, studFixture, studPayload, tempDb, withServer } from './helpers.ts';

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
    const current = await api(base, adminToken, 'GET', '/api/spec-values/lug_nut_torque');
    assert.equal(current.status, 200);
    assert.equal(current.body.specValue.valueText, '80');
    assert.equal(current.body.specValue.unit, 'ft-lb');
    assert.equal(current.body.specValue.revision, LUG_NUT_TORQUE_SOURCE_REVISION);
    assert.equal(current.body.specValue.sourceType, 'owner manual');
    assert.equal(current.body.specValue.source, LUG_NUT_TORQUE_SOURCE);
    assert.equal(current.body.specValue.systemGenerated, true);
    assert.equal(current.body.specValue.createdByUserId, null);
    assert.equal(current.body.specValue.approvedBy, 'Colton Wiles');
    assert.equal(current.body.specValue.approvedOn, '2026-10-25');
    assert.equal(current.body.specValue.decisionLabel, 'Colton decision 2026-10-25');
    assert.equal(current.body.specValue.derived.valueText, '108');
    assert.equal(current.body.specValue.derived.unit, 'N·m');
    assert.equal(current.body.specValue.derived.factor, 1.3558179483314004);

    const crewEdit = await api(base, crewToken, 'POST', '/api/spec-values/lug_nut_torque/revisions', {
      revision: 'v2',
      valueText: '80',
      unit: 'ft-lb',
      sourceType: 'owner manual',
      source: LUG_NUT_TORQUE_SOURCE,
      approvedBy: 'Colton Wiles',
      approvedOn: '2026-10-25',
    });
    assert.equal(crewEdit.status, 403);

    const revised = await api(base, adminToken, 'POST', '/api/spec-values/lug_nut_torque/revisions', {
      revision: 'v2',
      valueText: '80',
      unit: 'ft-lb',
      sourceType: 'owner manual',
      source: LUG_NUT_TORQUE_SOURCE,
      approvedBy: 'Colton Wiles',
      approvedOn: '2026-10-26',
    });
    assert.equal(revised.status, 201);
    assert.equal(revised.body.specValue.revision, 'v2');
    assert.equal(revised.body.specValue.approvedOn, '2026-10-26');
    const rows = db.many(
      `SELECT id, revision, supersedes_id FROM spec_values WHERE value_key = 'lug_nut_torque'`,
    ) as { id: string; revision: string; supersedes_id: string | null }[];
    const byRevision = new Map(rows.map((row) => [row.revision, row]));
    assert.equal(byRevision.get('v1')?.supersedes_id, null);
    assert.equal(byRevision.get(LUG_NUT_TORQUE_SOURCE_REVISION)?.supersedes_id, byRevision.get('v1')?.id);
    assert.equal(byRevision.get('v2')?.supersedes_id, byRevision.get(LUG_NUT_TORQUE_SOURCE_REVISION)?.id);
    const audit = db.one(
      `SELECT actor_user_id FROM audit_records WHERE action = 'spec_value_revised' AND after_json LIKE '%"revision":"v2"%'`,
    ) as { actor_user_id: string };
    assert.equal(typeof audit.actor_user_id, 'string');
    assert.throws(() => db.run(`UPDATE spec_values SET value_text = '90' WHERE revision = 'v1'`), /immutable/);
  });
});

test('the 2003 lug source is shown and the 2004 label stays in history at 80 ft-lb', () => {
  const db = tempDb();
  const rows = db.many(
    `SELECT id, revision, source, value_text, unit, system_generated, created_by_user_id, supersedes_id
     FROM spec_values WHERE value_key = 'lug_nut_torque'`,
  ) as {
    id: string;
    revision: string;
    source: string;
    value_text: string;
    unit: string;
    system_generated: number;
    created_by_user_id: string | null;
    supersedes_id: string | null;
  }[];
  assert.equal(rows.length, 2);
  const prior = rows.find((row) => row.revision === 'v1');
  const current = rows.find((row) => row.revision === LUG_NUT_TORQUE_SOURCE_REVISION);
  assert.ok(prior);
  assert.ok(current);
  assert.equal(prior.source, LUG_NUT_TORQUE_SOURCE_PRIOR);
  assert.equal(prior.value_text, '80');
  assert.equal(prior.unit, 'ft-lb');
  assert.equal(prior.system_generated, 0);
  assert.equal(typeof prior.created_by_user_id, 'string');
  assert.equal(current.source, LUG_NUT_TORQUE_SOURCE);
  assert.equal(current.value_text, '80');
  assert.equal(current.unit, 'ft-lb');
  assert.equal(current.system_generated, 1);
  assert.equal(current.created_by_user_id, null);
  assert.equal(current.supersedes_id, prior.id);
  const derived = derivedDisplay(current.value_text, current.unit);
  assert.equal(derived?.valueText, '108');
  assert.equal(derived?.unit, 'N·m');
  const audit = db.one(
    `SELECT actor_user_id FROM audit_records WHERE action = 'spec_value_revised' AND entity_id = ?`,
    [current.id],
  ) as { actor_user_id: string | null };
  assert.equal(audit.actor_user_id, null);
  appendLugNutTorqueSourceRevision(db);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM spec_values WHERE value_key = 'lug_nut_torque'`) as { c: number }).c, 2);
  db.close();
});

test('a lug torque value other than 80 ft-lb does not receive the 2003 source revision', () => {
  const db = openDatabase(':memory:');
  const now = '2026-01-01T00:00:00.000Z';
  db.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES ('user-guard', 'admin', 'Admin', 'administrator', 'hash', 1, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO spec_values (
      id, value_key, revision, value_text, unit, source_type, source, approved_by, approved_on,
      decision_label, supersedes_id, created_by_user_id, system_generated, created_at
    ) VALUES ('spec-guard', 'lug_nut_torque', 'v1', '90', 'ft-lb', 'owner manual', ?, 'Colton Wiles', '2026-10-25', 'Colton decision 2026-10-25', NULL, 'user-guard', 0, ?)`,
    [LUG_NUT_TORQUE_SOURCE_PRIOR, now],
  );
  appendLugNutTorqueSourceRevision(db);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM spec_values`) as { c: number }).c, 1);
  assert.equal((db.one(`SELECT value_text, source FROM spec_values`) as { value_text: string; source: string }).value_text, '90');
  assert.equal((db.one(`SELECT source FROM spec_values`) as { source: string }).source, LUG_NUT_TORQUE_SOURCE_PRIOR);
  db.close();
});

test('an existing database keeps its vehicle year and records the 2003 source with no user', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-v8-torque-'));
  const dbPath = path.join(directory, 'v8.sqlite');
  const db = openUnmigrated(dbPath);
  const schema = fs
    .readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8')
    .replace(
      `  created_by_user_id TEXT REFERENCES users(id),
  system_generated INTEGER NOT NULL DEFAULT 0 CHECK (system_generated IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (value_key, revision),
  CHECK (created_by_user_id IS NOT NULL OR system_generated = 1),
  CHECK (system_generated = 0 OR created_by_user_id IS NULL)`,
      `  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (value_key, revision)`,
    )
    .replace("('schema_version', '9')", "('schema_version', '8')");
  db.exec(schema);
  db.exec(fs.readFileSync(new URL('../src/triggers.sql', import.meta.url), 'utf8'));
  const now = '2026-01-01T00:00:00.000Z';
  db.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES ('user-8', 'admin', 'Admin', 'administrator', 'hash', 1, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO vehicles (
      id, name, year, make, model, notes, laps_total, engine_hours_total, usage_tracking_started_at, created_at, updated_at
    ) VALUES ('veh-8', '350Z', 2004, 'Nissan', '350Z', 'already seeded', NULL, NULL, NULL, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO spec_values (
      id, value_key, revision, value_text, unit, source_type, source, approved_by, approved_on,
      decision_label, supersedes_id, created_by_user_id, created_at
    ) VALUES ('spec-8', 'lug_nut_torque', 'v1', '80', 'ft-lb', 'owner manual', ?, 'Colton Wiles', '2026-10-25', 'Colton decision 2026-10-25', NULL, 'user-8', ?)`,
    [LUG_NUT_TORQUE_SOURCE_PRIOR, now],
  );
  db.close();

  const opened = prepareDatabase(dbPath).db;
  assert.equal((opened.one(`SELECT year FROM vehicles WHERE id = 'veh-8'`) as { year: number }).year, 2004);
  const rows = opened.many(
    `SELECT id, revision, source, value_text, system_generated, created_by_user_id, supersedes_id
     FROM spec_values WHERE value_key = 'lug_nut_torque'`,
  ) as {
    id: string;
    revision: string;
    source: string;
    value_text: string;
    system_generated: number;
    created_by_user_id: string | null;
    supersedes_id: string | null;
  }[];
  const prior = rows.find((row) => row.revision === 'v1');
  const current = rows.find((row) => row.revision === LUG_NUT_TORQUE_SOURCE_REVISION);
  assert.ok(prior);
  assert.ok(current);
  assert.equal(prior.source, LUG_NUT_TORQUE_SOURCE_PRIOR);
  assert.equal(prior.value_text, '80');
  assert.equal(prior.system_generated, 0);
  assert.equal(prior.created_by_user_id, 'user-8');
  assert.equal(current.source, LUG_NUT_TORQUE_SOURCE);
  assert.equal(current.value_text, '80');
  assert.equal(current.system_generated, 1);
  assert.equal(current.created_by_user_id, null);
  assert.equal(current.supersedes_id, prior.id);
  const audit = opened.one(
    `SELECT actor_user_id FROM audit_records WHERE entity_type = 'spec_value' AND entity_id = (
       SELECT id FROM spec_values WHERE revision = ?
     )`,
    [LUG_NUT_TORQUE_SOURCE_REVISION],
  ) as { actor_user_id: string | null };
  assert.equal(audit.actor_user_id, null);
  opened.close();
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
