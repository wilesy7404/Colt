import { audit } from './audit.ts';
import type { User } from './auth.ts';
import { assertAdmin } from './auth.ts';
import type { Store } from './db.ts';
import { newId, nowIso, one, rethrowSqlite, withTransaction } from './db.ts';
import { AppError } from './errors.ts';

/** Labels an administrator may save. `unspecified` exists only on rows migrated from schema 2. */
export const SOURCE_TYPES = [
  'team policy',
  'team policy (community research)',
  'community research',
  'owner manual',
  'sanctioning body rule',
  'failure investigation',
  'Colton decision 2026-10-25 (relayed by Sarg)',
] as const;

export type SourceType = (typeof SOURCE_TYPES)[number];

export const WHEEL_STUD_RULE_NAME = 'Wheel studs';
export const WHEEL_STUD_PROCEDURE_SOURCE = 'docs/research/wheel-studs.md';
export const WHEEL_STUD_PROCEDURE_REVISION = '2026-10-25';
export const WHEEL_STUD_SOURCE_TYPE = 'Colton decision 2026-10-25 (relayed by Sarg)' as const;
export const WHEEL_STUD_POLICY_TEXT =
  'Track studs as a full sealed set of five per hub. Never mix sets. Replace the whole set if any stud is damaged. Removed studs are always scrapped. No calendar, lap, or engine-hour life. Replacement is by inspection plus failure data.';
export const WHEEL_STUD_LIFE_REQUIREMENT = 'none required' as const;

export const LUG_NUT_TORQUE_KEY = 'lug_nut_torque';
export const LUG_NUT_TORQUE_REVISION = 'v1';
export const LUG_NUT_TORQUE_VALUE = '80';
export const LUG_NUT_TORQUE_UNIT = 'ft-lb';
export const LUG_NUT_TORQUE_SOURCE_TYPE = 'owner manual' as const;
export const LUG_NUT_TORQUE_SOURCE =
  "2004 Nissan 350Z owner's manual p. 6-6 (third-party copy on carmanualsonline.info, not Nissan-hosted), 80 ft-lb (108 N·m); value approved by Colton Wiles on 2026-10-25";
export const LUG_NUT_TORQUE_APPROVED_BY = 'Colton Wiles';
export const LUG_NUT_TORQUE_APPROVED_ON = '2026-10-25';
export const LUG_NUT_TORQUE_DECISION = 'Colton decision 2026-10-25';

/** Current citation on a fresh database. The 2004 v1 row stays as history. 108 N·m is display-only. */
export const LUG_NUT_TORQUE_2003_REVISION = 'v2';
export const LUG_NUT_TORQUE_2003_SOURCE =
  "2003 Nissan 350Z Owner's Manual p. 6-5, 'Wheel nut tightening torque: 80 ft-lb (108 N·m)'; corroborated in two third-party copies (carmanualsonline.info, andysautosport.com), neither Nissan-hosted";
export const LUG_NUT_TORQUE_2003_APPROVED_ON = '2026-12-14';
export const LUG_NUT_TORQUE_2003_DECISION = 'Colton decision 2026-12-14';

/**
 * Display-only conversion. The stored spec stays in ft-lb.
 * 1 ft-lb = 1.3558179483314004 N·m, so 80 ft-lb rounds to 108 N·m.
 * 108 is not a second stored value.
 */
export const FT_LB_TO_NM = 1.3558179483314004;

export function assertWritableSourceType(value: string): asserts value is SourceType {
  if (!(SOURCE_TYPES as readonly string[]).includes(value)) {
    throw new AppError(
      400,
      'sourceType must be a known provenance label. Migrated rows may be unspecified, and that value cannot be saved again.',
      'validation',
    );
  }
}

export function derivedDisplay(valueText: string, unit: string): {
  valueText: string;
  unit: string;
  factor: number;
  note: string;
} | null {
  if (unit !== 'ft-lb') return null;
  const value = Number(valueText);
  if (!Number.isFinite(value)) return null;
  return {
    valueText: String(Math.round(value * FT_LB_TO_NM)),
    unit: 'N·m',
    factor: FT_LB_TO_NM,
    note: 'Derived from the stored ft-lb value for display. Not a second stored spec.',
  };
}

type SpecRow = {
  id: string;
  value_key: string;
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

export function mapSpec(row: SpecRow) {
  return {
    id: row.id,
    valueKey: row.value_key,
    revision: row.revision,
    valueText: row.value_text,
    unit: row.unit,
    derived: derivedDisplay(row.value_text, row.unit),
    sourceType: row.source_type,
    source: row.source,
    approvedBy: row.approved_by,
    approvedOn: row.approved_on,
    decisionLabel: row.decision_label,
    supersedesId: row.supersedes_id,
    createdByUserId: row.created_by_user_id,
    createdAt: row.created_at,
  };
}

/**
 * The current row is the one nothing supersedes. created_at, then rowid, only break ties.
 * Before v9 a spec fork is only resolved by this tiebreak and is not prevented by the database.
 * From v9, idx_spec_values_one_root and idx_spec_values_supersedes keep each key a single chain.
 * The tiebreak remains as a fallback.
 */
const CURRENT_SPEC_ORDER = 's.created_at DESC, s.rowid DESC';

const CURRENT_SPEC_SQL = `SELECT * FROM spec_values s
     WHERE s.value_key = ?
       AND NOT EXISTS (SELECT 1 FROM spec_values newer WHERE newer.supersedes_id = s.id)
     ORDER BY ${CURRENT_SPEC_ORDER}
     LIMIT 1`;

/** One row per value_key. A fork still resolves with the same order as currentSpec. */
const LIST_CURRENT_SPECS_SQL = `SELECT * FROM spec_values picked
     WHERE picked.rowid = (
       SELECT s.rowid
       FROM spec_values s
       WHERE s.value_key = picked.value_key
         AND NOT EXISTS (SELECT 1 FROM spec_values newer WHERE newer.supersedes_id = s.id)
       ORDER BY ${CURRENT_SPEC_ORDER}
       LIMIT 1
     )
     ORDER BY picked.value_key`;

export function listCurrentSpecs(db: Store) {
  return db.many<SpecRow>(LIST_CURRENT_SPECS_SQL).map(mapSpec);
}

export function currentSpec(db: Store, valueKey: string) {
  const row = one<SpecRow>(db, CURRENT_SPEC_SQL, [valueKey]);
  if (!row) throw new AppError(404, 'Spec value was not found.', 'not_found');
  return mapSpec(row);
}

export function reviseSpec(
  db: Store,
  actor: User,
  valueKey: string,
  input: {
    revision: string;
    valueText: string;
    unit: string;
    sourceType: string;
    source: string;
    approvedBy: string;
    approvedOn: string;
    decisionLabel?: string;
  },
) {
  assertAdmin(actor, 'Race-day users cannot edit spec values.');
  if (!valueKey.trim()) throw new AppError(400, 'valueKey is required.', 'validation');
  if (!input.revision.trim()) throw new AppError(400, 'revision is required.', 'validation');
  if (!input.valueText.trim()) throw new AppError(400, 'valueText is required.', 'validation');
  if (!input.unit.trim()) throw new AppError(400, 'unit is required.', 'validation');
  assertWritableSourceType(input.sourceType);
  if (!input.source.trim() || !input.approvedBy.trim() || !input.approvedOn.trim()) {
    throw new AppError(400, 'source, approvedBy, and approvedOn are required.', 'validation');
  }
  // Same string rule as the other revision text: trim, and reject an empty result.
  // There is no shorter character cap than those fields.
  let providedDecisionLabel: string | undefined;
  if (input.decisionLabel !== undefined) {
    providedDecisionLabel = input.decisionLabel.trim();
    if (!providedDecisionLabel) throw new AppError(400, 'decisionLabel must not be empty.', 'validation');
  }
  const id = newId();
  const createdAt = nowIso();
  try {
    withTransaction(db, () => {
      // Read inside BEGIN IMMEDIATE so the superseded row is the one current at the write lock.
      const previous = one<SpecRow>(db, CURRENT_SPEC_SQL, [valueKey]);
      db.run(
        `INSERT INTO spec_values (
          id, value_key, revision, value_text, unit, source_type, source, approved_by, approved_on,
          decision_label, supersedes_id, created_by_user_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          valueKey,
          input.revision.trim(),
          input.valueText.trim(),
          input.unit.trim(),
          input.sourceType,
          input.source.trim(),
          input.approvedBy.trim(),
          input.approvedOn.trim(),
          providedDecisionLabel ?? (previous?.decision_label ?? '').trim(),
          previous?.id ?? null,
          actor.id,
          createdAt,
        ],
      );
      audit(db, {
        actorUserId: actor.id,
        action: 'spec_value_revised',
        entityType: 'spec_value',
        entityId: id,
        before: previous ? mapSpec(previous) : null,
        after: mapSpec(one<SpecRow>(db, 'SELECT * FROM spec_values WHERE id = ?', [id]) as SpecRow),
      });
    });
  } catch (error) {
    rethrowSqlite(error);
  }
  return currentSpec(db, valueKey);
}

export function seedProvenance(db: Store): void {
  const admin = one<{ id: string }>(
    db,
    `SELECT id FROM users WHERE role = 'administrator' AND active = 1 ORDER BY created_at LIMIT 1`,
  );
  if (!admin) return;
  const existingRule = one<{ id: string }>(db, 'SELECT id FROM maintenance_rules WHERE procedure_source = ?', [
    WHEEL_STUD_PROCEDURE_SOURCE,
  ]);
  // A database that already has this key keeps its rows. Re-init must not append the 2003 revision.
  const existingSpec = one<{ id: string }>(db, 'SELECT id FROM spec_values WHERE value_key = ?', [LUG_NUT_TORQUE_KEY]);
  if (existingRule && existingSpec) return;
  const createdAt = nowIso();
  withTransaction(db, () => {
    if (!existingRule) {
      const id = newId();
      db.run(
        `INSERT INTO maintenance_rules (
          id, name, part_id, category, action, lap_interval, engine_hour_interval, calendar_interval_days,
          warning_threshold_laps, warning_threshold_hours, warning_threshold_days,
          critical_threshold_laps, critical_threshold_hours, critical_threshold_days,
          required_measurements_json, required_signoffs_json, procedure_source, procedure_revision,
          source_type, policy_text, life_requirement, rule_kind, safety_critical, rule_status, illustrative_draft,
          created_by_user_id, created_at, updated_at
        ) VALUES (?, ?, NULL, 'wheel-stud', 'inspect_and_replace', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '[]', '[]', ?, ?, ?, ?, ?, 'sealed_stud_set', 1, 'active', 0, ?, ?, ?)`,
        [
          id,
          WHEEL_STUD_RULE_NAME,
          WHEEL_STUD_PROCEDURE_SOURCE,
          WHEEL_STUD_PROCEDURE_REVISION,
          WHEEL_STUD_SOURCE_TYPE,
          WHEEL_STUD_POLICY_TEXT,
          WHEEL_STUD_LIFE_REQUIREMENT,
          admin.id,
          createdAt,
          createdAt,
        ],
      );
      audit(db, {
        actorUserId: admin.id,
        action: 'rule_created',
        entityType: 'maintenance_rule',
        entityId: id,
        after: { name: WHEEL_STUD_RULE_NAME, sourceType: WHEEL_STUD_SOURCE_TYPE, seeded: true },
      });
    }
    if (!existingSpec) {
      const id = newId();
      db.run(
        `INSERT INTO spec_values (
          id, value_key, revision, value_text, unit, source_type, source, approved_by, approved_on,
          decision_label, supersedes_id, created_by_user_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        [
          id,
          LUG_NUT_TORQUE_KEY,
          LUG_NUT_TORQUE_REVISION,
          LUG_NUT_TORQUE_VALUE,
          LUG_NUT_TORQUE_UNIT,
          LUG_NUT_TORQUE_SOURCE_TYPE,
          LUG_NUT_TORQUE_SOURCE,
          LUG_NUT_TORQUE_APPROVED_BY,
          LUG_NUT_TORQUE_APPROVED_ON,
          LUG_NUT_TORQUE_DECISION,
          admin.id,
          createdAt,
        ],
      );
      audit(db, {
        actorUserId: admin.id,
        action: 'spec_value_revised',
        entityType: 'spec_value',
        entityId: id,
        after: { valueKey: LUG_NUT_TORQUE_KEY, revision: LUG_NUT_TORQUE_REVISION, seeded: true },
      });
      // Same columns as POST /api/spec-values/:key/revisions (reviseSpec). Only when this key is absent.
      const revisionId = newId();
      db.run(
        `INSERT INTO spec_values (
          id, value_key, revision, value_text, unit, source_type, source, approved_by, approved_on,
          decision_label, supersedes_id, created_by_user_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          revisionId,
          LUG_NUT_TORQUE_KEY,
          LUG_NUT_TORQUE_2003_REVISION,
          LUG_NUT_TORQUE_VALUE,
          LUG_NUT_TORQUE_UNIT,
          LUG_NUT_TORQUE_SOURCE_TYPE,
          LUG_NUT_TORQUE_2003_SOURCE,
          LUG_NUT_TORQUE_APPROVED_BY,
          LUG_NUT_TORQUE_2003_APPROVED_ON,
          LUG_NUT_TORQUE_2003_DECISION,
          id,
          admin.id,
          new Date(Date.parse(createdAt) + 1).toISOString(),
        ],
      );
      audit(db, {
        actorUserId: admin.id,
        action: 'spec_value_revised',
        entityType: 'spec_value',
        entityId: revisionId,
        after: { valueKey: LUG_NUT_TORQUE_KEY, revision: LUG_NUT_TORQUE_2003_REVISION, seeded: true },
      });
    }
  });
}
