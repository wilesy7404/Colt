import fs from 'node:fs';
import { insertCategoryRows } from './category-seed.ts';
import { AppError } from './errors.ts';
import { openSqlite, type Store } from './data/sqlite-store.ts';

export type { Store } from './data/sqlite-store.ts';

export const SCHEMA_VERSION = '7';

export const TRIGGER_NAMES = [
  'components_no_delete',
  'installations_no_delete',
  'removals_no_delete',
  'baselines_no_delete',
  'stock_movements_no_delete',
  'stock_movements_append_only',
  'inspections_no_delete',
  'inspection_resolutions_no_delete',
  'inspection_resolutions_no_update',
  'audit_no_delete',
  'audit_no_update',
  'transactions_committed_immutable',
  'components_kit_immutable',
  'components_reject_stud_pieces',
  'components_match_kit',
  'components_require_kit_for_sealed_parts',
  'baselines_require_committed',
  'consume_requires_committed',
  'stock_no_silent_negative',
  'stock_no_negative_exception',
  'stock_reject_sealed_return',
  'stock_reject_bad_return',
  'stock_reject_bad_correction',
  'stock_units_no_delete',
  'stock_units_identity_immutable',
  'stock_events_no_delete',
  'stock_events_no_update',
  'spec_values_no_delete',
  'spec_values_no_update',
  'sessions_no_delete',
  'sessions_append_only',
  'defects_no_delete',
  'checklist_templates_no_delete',
  'checklist_template_items_no_delete',
  'checklist_runs_no_delete',
  'checklist_run_items_no_delete',
  'parts_tracking_matches_category',
] as const;

const schemaSql = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const triggersSql = fs.readFileSync(new URL('./triggers.sql', import.meta.url), 'utf8');

export function openDatabase(dbPath: string): Store {
  const db = openSqlite(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 5000');
  }
  migrate(db);
  return db;
}

/** Opens a file without migrating. Used to build a version-2 fixture and then migrate it. */
export function openUnmigrated(dbPath: string): Store {
  return openSqlite(dbPath);
}

export type MigrateOptions = { failAt?: 'after_drop_parts' | 'after_v6_categories' | 'after_v7_drop_triggers' };

export function migrate(db: Store, options: MigrateOptions = {}): void {
  const existing = db.one<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'",
  );
  if (!existing) {
    db.exec(schemaSql);
    db.exec(triggersSql);
    db.exec(`PRAGMA user_version = ${Number(SCHEMA_VERSION)}`);
    return;
  }
  const version = one<{ value: string }>(db, "SELECT value FROM schema_meta WHERE key = 'schema_version'");
  if (version?.value === SCHEMA_VERSION) return;
  if (version?.value === '2') {
    upgradeFrom2(db, options);
    return;
  }
  if (version?.value === '3' || version?.value === '4' || version?.value === '5') {
    withForeignKeysOff(db, () =>
      withTransaction(db, () => {
        if (version.value === '3') upgradeFrom3(db);
        ensureRuleKind(db);
        upgradeFrom5(db, options);
        upgradeInventory(db, options);
        finishMigration(db);
      }),
    );
    return;
  }
  if (version?.value === '6') {
    withForeignKeysOff(db, () =>
      withTransaction(db, () => {
        upgradeInventory(db, options);
        finishMigration(db);
      }),
    );
    return;
  }
  throw new Error(
    `Database schema version is ${version?.value ?? 'missing'}; this build expects ${SCHEMA_VERSION}. Refusing to guess a migration.`,
  );
}

function withForeignKeysOff(db: Store, fn: () => void): void {
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    fn();
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

function upgradeFrom2(db: Store, options: MigrateOptions = {}): void {
  withForeignKeysOff(db, () => {
    withTransaction(db, () => {
      db.exec(`ALTER TABLE maintenance_rules ADD COLUMN source_type TEXT NOT NULL DEFAULT 'unspecified'`);
      db.exec(`ALTER TABLE maintenance_rules ADD COLUMN policy_text TEXT NOT NULL DEFAULT ''`);
      db.exec(`
        CREATE TABLE IF NOT EXISTS spec_values (
          id TEXT PRIMARY KEY,
          value_key TEXT NOT NULL,
          revision TEXT NOT NULL,
          value_text TEXT NOT NULL,
          unit TEXT NOT NULL,
          source_type TEXT NOT NULL,
          source TEXT NOT NULL,
          approved_by TEXT NOT NULL,
          approved_on TEXT NOT NULL,
          supersedes_id TEXT REFERENCES spec_values(id),
          created_by_user_id TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL,
          UNIQUE (value_key, revision)
        )
      `);
      db.exec(`DROP TRIGGER IF EXISTS components_match_kit`);
      db.exec(`DROP TRIGGER IF EXISTS components_require_kit_for_sealed_parts`);
      db.exec(`DROP TRIGGER IF EXISTS stock_no_silent_negative`);
      db.exec(`
        CREATE TABLE parts_v3 (
          id TEXT PRIMARY KEY,
          catalog_number TEXT UNIQUE,
          description TEXT NOT NULL,
          unit_of_measure TEXT NOT NULL,
          category TEXT NOT NULL DEFAULT '',
          reorder_threshold REAL,
          minimum_quantity REAL,
          desired_quantity REAL,
          supplier_name TEXT NOT NULL DEFAULT '',
          purchasing_notes TEXT NOT NULL DEFAULT '',
          kit_kind TEXT NOT NULL DEFAULT 'none' CHECK (kit_kind IN ('none', 'sealed_stud_set')),
          sealed_set_size INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK (
            kit_kind = 'sealed_stud_set'
            OR (catalog_number IS NOT NULL AND length(trim(catalog_number)) > 0)
          ),
          CHECK (
            (kit_kind = 'none' AND sealed_set_size IS NULL)
            OR (kit_kind = 'sealed_stud_set' AND sealed_set_size = 5)
          )
        )
      `);
      db.exec(`
        INSERT INTO parts_v3 (
          id, catalog_number, description, unit_of_measure, category, reorder_threshold, minimum_quantity,
          desired_quantity, supplier_name, purchasing_notes, kit_kind, sealed_set_size, created_at, updated_at
        )
        SELECT
          id, catalog_number, description, unit_of_measure, category, reorder_threshold, minimum_quantity,
          desired_quantity, supplier_name, purchasing_notes, kit_kind, sealed_set_size, created_at, updated_at
        FROM parts
      `);
      db.exec('DROP TABLE parts');
      if (options.failAt === 'after_drop_parts') {
        throw new Error('forced upgrade failure');
      }
      db.exec('ALTER TABLE parts_v3 RENAME TO parts');
      db.exec(PARTS_TRIGGERS_SQL);
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS spec_values_no_delete
        BEFORE DELETE ON spec_values
        BEGIN
          SELECT RAISE(ABORT, 'spec value history cannot be deleted');
        END
      `);
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS spec_values_no_update
        BEFORE UPDATE ON spec_values
        BEGIN
          SELECT RAISE(ABORT, 'spec value revisions are immutable');
        END
      `);
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS audit_no_update
        BEFORE UPDATE ON audit_records
        BEGIN
          SELECT RAISE(ABORT, 'audit history cannot be altered');
        END
      `);
      upgradeFrom3(db);
      ensureRuleKind(db);
      upgradeFrom5(db, options);
      upgradeInventory(db, options);
      finishMigration(db);
    });
  });
}

function ensureRuleKind(db: Store): void {
  const columns = db.many<{ name: string }>('PRAGMA table_info(maintenance_rules)');
  if (!columns.some((column) => column.name === 'rule_kind')) {
    db.exec(`ALTER TABLE maintenance_rules ADD COLUMN rule_kind TEXT NOT NULL DEFAULT 'vehicle'`);
  }
}

function upgradeFrom5(db: Store, options: MigrateOptions = {}): void {
  const categories = db.one<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'component_categories'",
  );
  if (!categories) {
    db.exec(`
      CREATE TABLE component_categories (
        id TEXT PRIMARY KEY,
        group_key TEXT NOT NULL,
        name TEXT NOT NULL,
        spec_category TEXT NOT NULL CHECK (
          spec_category IN (
            'brake_pad', 'brake_rotor', 'filter', 'spare', 'brake_fluid', 'engine_oil', 'other_fluid', 'tire', 'other'
          )
        ),
        tracking_class TEXT CHECK (
          tracking_class IS NULL OR tracking_class IN ('sealed_kit', 'counted', 'bulk', 'serialized')
        ),
        description TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        CHECK (
          (spec_category = 'other' AND tracking_class IS NULL)
          OR (spec_category = 'brake_pad' AND tracking_class = 'counted')
          OR (spec_category = 'brake_rotor' AND tracking_class = 'counted')
          OR (spec_category = 'filter' AND tracking_class = 'counted')
          OR (spec_category = 'spare' AND tracking_class = 'counted')
          OR (spec_category = 'brake_fluid' AND tracking_class = 'bulk')
          OR (spec_category = 'engine_oil' AND tracking_class = 'bulk')
          OR (spec_category = 'other_fluid' AND tracking_class = 'bulk')
          OR (spec_category = 'tire' AND tracking_class = 'serialized')
        )
      )
    `);
  }
  insertCategoryRows(db, nowIso());
  if (options.failAt === 'after_v6_categories') {
    throw new Error('forced upgrade failure');
  }
  const partColumns = db.many<{ name: string }>('PRAGMA table_info(parts)');
  if (!partColumns.some((column) => column.name === 'category_id')) {
    db.exec('ALTER TABLE parts ADD COLUMN category_id TEXT REFERENCES component_categories(id)');
  }
  if (!partColumns.some((column) => column.name === 'tracking_class')) {
    db.exec(`ALTER TABLE parts ADD COLUMN tracking_class TEXT CHECK (
      tracking_class IS NULL OR tracking_class IN ('counted', 'bulk', 'serialized')
    )`);
  }
  const stockColumns = db.many<{ name: string }>('PRAGMA table_info(stock_movements)');
  if (!stockColumns.some((column) => column.name === 'catalog_number_snapshot')) {
    db.exec('ALTER TABLE stock_movements ADD COLUMN catalog_number_snapshot TEXT');
  }
  rebuildRulesForProposed(db);
  rebuildSessionsForUsageLog(db);
  rebuildDefectsForCategory(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS checklist_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_by_user_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS checklist_template_items (
      id TEXT PRIMARY KEY,
      template_id TEXT NOT NULL REFERENCES checklist_templates(id),
      sort_order INTEGER NOT NULL,
      prompt TEXT NOT NULL,
      safety_critical INTEGER NOT NULL CHECK (safety_critical IN (0, 1)),
      category_id TEXT REFERENCES component_categories(id),
      created_at TEXT NOT NULL
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS checklist_runs (
      id TEXT PRIMARY KEY,
      template_id TEXT NOT NULL REFERENCES checklist_templates(id),
      event_id TEXT NOT NULL REFERENCES events(id),
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
      status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed')),
      client_request_id TEXT NOT NULL UNIQUE,
      created_by_user_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      completed_at TEXT
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS checklist_run_items (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES checklist_runs(id),
      template_item_id TEXT NOT NULL REFERENCES checklist_template_items(id),
      result TEXT NOT NULL CHECK (result IN ('pending', 'pass', 'fail', 'not_checked')),
      notes TEXT NOT NULL DEFAULT '',
      signed_by_user_id TEXT REFERENCES users(id),
      signed_at TEXT,
      UNIQUE (run_id, template_item_id)
    )
  `);
  db.exec(V6_TRIGGERS_SQL);
}

function rebuildRulesForProposed(db: Store): void {
  const columns = db.many<{ name: string }>('PRAGMA table_info(maintenance_rules)');
  if (columns.length === 0) return;
  db.exec('DROP TABLE IF EXISTS maintenance_rules_v6');
  db.exec(`
    CREATE TABLE maintenance_rules_v6 (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      part_id TEXT REFERENCES parts(id),
      category TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL CHECK (action IN ('inspect', 'replace', 'inspect_and_replace')),
      lap_interval REAL CHECK (lap_interval IS NULL OR lap_interval >= 0),
      engine_hour_interval REAL CHECK (engine_hour_interval IS NULL OR engine_hour_interval >= 0),
      calendar_interval_days INTEGER CHECK (calendar_interval_days IS NULL OR calendar_interval_days >= 0),
      warning_threshold_laps REAL CHECK (warning_threshold_laps IS NULL OR warning_threshold_laps >= 0),
      warning_threshold_hours REAL CHECK (warning_threshold_hours IS NULL OR warning_threshold_hours >= 0),
      warning_threshold_days INTEGER CHECK (warning_threshold_days IS NULL OR warning_threshold_days >= 0),
      critical_threshold_laps REAL CHECK (critical_threshold_laps IS NULL OR critical_threshold_laps >= 0),
      critical_threshold_hours REAL CHECK (critical_threshold_hours IS NULL OR critical_threshold_hours >= 0),
      critical_threshold_days INTEGER CHECK (critical_threshold_days IS NULL OR critical_threshold_days >= 0),
      required_measurements_json TEXT NOT NULL DEFAULT '[]',
      required_signoffs_json TEXT NOT NULL DEFAULT '[]',
      procedure_source TEXT NOT NULL CHECK (length(trim(procedure_source)) > 0),
      procedure_revision TEXT NOT NULL CHECK (length(trim(procedure_revision)) > 0),
      source_type TEXT NOT NULL CHECK (source_type IN (
        'team policy',
        'team policy (community research)',
        'community research',
        'owner manual',
        'sanctioning body rule',
        'failure investigation',
        'Colton decision 2026-10-25 (relayed by Sarg)',
        'unspecified'
      )),
      policy_text TEXT NOT NULL DEFAULT '',
      life_requirement TEXT NOT NULL DEFAULT 'not stated' CHECK (life_requirement IN ('not stated', 'none required')),
      rule_kind TEXT NOT NULL DEFAULT 'vehicle' CHECK (rule_kind IN ('vehicle', 'sealed_stud_set')),
      safety_critical INTEGER NOT NULL DEFAULT 0 CHECK (safety_critical IN (0, 1)),
      rule_status TEXT NOT NULL DEFAULT 'draft' CHECK (rule_status IN ('draft', 'proposed', 'active', 'retired')),
      illustrative_draft INTEGER NOT NULL DEFAULT 0 CHECK (illustrative_draft IN (0, 1)),
      created_by_user_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (illustrative_draft = 0 OR rule_status = 'draft')
    )
  `);
  db.exec(`
    INSERT INTO maintenance_rules_v6 (
      id, name, part_id, category, action, lap_interval, engine_hour_interval, calendar_interval_days,
      warning_threshold_laps, warning_threshold_hours, warning_threshold_days,
      critical_threshold_laps, critical_threshold_hours, critical_threshold_days,
      required_measurements_json, required_signoffs_json, procedure_source, procedure_revision,
      source_type, policy_text, life_requirement, rule_kind, safety_critical, rule_status, illustrative_draft,
      created_by_user_id, created_at, updated_at
    )
    SELECT
      id, name, part_id, category, action, lap_interval, engine_hour_interval, calendar_interval_days,
      warning_threshold_laps, warning_threshold_hours, warning_threshold_days,
      critical_threshold_laps, critical_threshold_hours, critical_threshold_days,
      required_measurements_json, required_signoffs_json, procedure_source, procedure_revision,
      source_type, policy_text, life_requirement, rule_kind, safety_critical, rule_status, illustrative_draft,
      created_by_user_id, created_at, updated_at
    FROM maintenance_rules
  `);
  db.exec('DROP TABLE maintenance_rules');
  db.exec('ALTER TABLE maintenance_rules_v6 RENAME TO maintenance_rules');
}

function rebuildSessionsForUsageLog(db: Store): void {
  const columns = db.many<{ name: string }>('PRAGMA table_info(sessions)');
  if (columns.some((column) => column.name === 'client_request_id')) return;
  db.exec(`
    CREATE TABLE sessions_v6 (
      id TEXT PRIMARY KEY,
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
      event_id TEXT REFERENCES events(id),
      name TEXT NOT NULL,
      laps_completed REAL NOT NULL,
      engine_hours_added REAL NOT NULL,
      laps_total_after REAL,
      engine_hours_total_after REAL,
      totals_before_were_unknown INTEGER NOT NULL CHECK (totals_before_were_unknown IN (0, 1)),
      meter_note TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      client_request_id TEXT NOT NULL UNIQUE,
      corrects_session_id TEXT,
      replacement_laps REAL,
      replacement_engine_hours REAL,
      recorded_by_user_id TEXT NOT NULL REFERENCES users(id),
      recorded_at TEXT NOT NULL,
      CHECK (
        corrects_session_id IS NOT NULL
        OR (laps_completed >= 0 AND engine_hours_added >= 0)
      )
    )
  `);
  db.exec(`
    INSERT INTO sessions_v6 (
      id, vehicle_id, event_id, name, laps_completed, engine_hours_added, laps_total_after, engine_hours_total_after,
      totals_before_were_unknown, meter_note, notes, client_request_id, recorded_by_user_id, recorded_at
    )
    SELECT
      id, vehicle_id, event_id, name, laps_completed, engine_hours_added, laps_total_after, engine_hours_total_after,
      totals_before_were_unknown, meter_note, notes, id, recorded_by_user_id, recorded_at
    FROM sessions
  `);
  db.exec('DROP TABLE sessions');
  db.exec('ALTER TABLE sessions_v6 RENAME TO sessions');
}

function rebuildDefectsForCategory(db: Store): void {
  const columns = db.many<{ name: string }>('PRAGMA table_info(defects)');
  if (columns.some((column) => column.name === 'category_id')) return;
  db.exec(`
    CREATE TABLE defects_v6 (
      id TEXT PRIMARY KEY,
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
      component_id TEXT REFERENCES components(id),
      category_id TEXT REFERENCES component_categories(id),
      location_note TEXT NOT NULL,
      severity TEXT NOT NULL CHECK (severity IN ('needs_review', 'critical', 'safety_critical')),
      notes TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open', 'resolved')) DEFAULT 'open',
      reported_by_user_id TEXT NOT NULL REFERENCES users(id),
      reported_at TEXT NOT NULL,
      resolved_at TEXT,
      resolution_notes TEXT NOT NULL DEFAULT ''
    )
  `);
  db.exec(`
    INSERT INTO defects_v6 (
      id, vehicle_id, component_id, location_note, severity, notes, status, reported_by_user_id, reported_at, resolved_at, resolution_notes
    )
    SELECT
      id, vehicle_id, component_id, location_note, severity, notes, status, reported_by_user_id, reported_at, resolved_at, resolution_notes
    FROM defects
  `);
  db.exec('DROP TABLE defects');
  db.exec('ALTER TABLE defects_v6 RENAME TO defects');
}

const V6_TRIGGERS_SQL = `
CREATE TRIGGER IF NOT EXISTS sessions_no_delete
BEFORE DELETE ON sessions
BEGIN
  SELECT RAISE(ABORT, 'usage history cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS sessions_append_only
BEFORE UPDATE ON sessions
BEGIN
  SELECT RAISE(ABORT, 'usage history cannot be changed');
END;

CREATE TRIGGER IF NOT EXISTS defects_no_delete
BEFORE DELETE ON defects
BEGIN
  SELECT RAISE(ABORT, 'defect history cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS checklist_templates_no_delete
BEFORE DELETE ON checklist_templates
BEGIN
  SELECT RAISE(ABORT, 'checklist templates cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS checklist_template_items_no_delete
BEFORE DELETE ON checklist_template_items
BEGIN
  SELECT RAISE(ABORT, 'checklist template items cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS checklist_runs_no_delete
BEFORE DELETE ON checklist_runs
BEGIN
  SELECT RAISE(ABORT, 'checklist runs cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS checklist_run_items_no_delete
BEFORE DELETE ON checklist_run_items
BEGIN
  SELECT RAISE(ABORT, 'checklist results cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS parts_tracking_matches_category
BEFORE UPDATE OF category_id, tracking_class ON parts
FOR EACH ROW
WHEN NEW.category_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'sealed stud sets keep the existing kit rules')
  WHERE OLD.kit_kind = 'sealed_stud_set';

  SELECT RAISE(ABORT, 'part tracking class does not match its category')
  WHERE NEW.tracking_class IS NULL
    OR NEW.tracking_class NOT IN ('counted', 'bulk', 'serialized')
    OR (
      (SELECT tracking_class FROM component_categories WHERE id = NEW.category_id) IS NOT NULL
      AND NEW.tracking_class != (SELECT tracking_class FROM component_categories WHERE id = NEW.category_id)
    );
END;
`;

function finishMigration(db: Store): void {
  db.run(`UPDATE schema_meta SET value = ? WHERE key = 'schema_version'`, [SCHEMA_VERSION]);
  db.exec(`PRAGMA user_version = ${Number(SCHEMA_VERSION)}`);
}

const PARTS_TRIGGERS_SQL = `
CREATE TRIGGER components_match_kit
BEFORE INSERT ON components
FOR EACH ROW
WHEN NEW.kit_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'component part does not match the sealed set part')
  WHERE NEW.part_id IS NOT (SELECT part_id FROM kits WHERE id = NEW.kit_id);

  SELECT RAISE(ABORT, 'sealed set is full; refusing to add or mix studs into this set')
  WHERE (
    SELECT COUNT(*) FROM components WHERE kit_id = NEW.kit_id
  ) >= COALESCE((
    SELECT p.sealed_set_size
    FROM kits k
    JOIN parts p ON p.id = k.part_id
    WHERE k.id = NEW.kit_id
  ), 0);
END;

CREATE TRIGGER components_require_kit_for_sealed_parts
BEFORE INSERT ON components
FOR EACH ROW
WHEN NEW.kit_id IS NULL
  AND (SELECT sealed_set_size FROM parts WHERE id = NEW.part_id) IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'sealed-set parts cannot be stored as loose untracked components');
END;

CREATE TRIGGER stock_no_silent_negative
BEFORE INSERT ON stock_movements
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'stock would go negative')
  WHERE COALESCE((SELECT SUM(quantity_delta) FROM stock_movements WHERE part_id = NEW.part_id), 0) + NEW.quantity_delta < 0;
END;
`;

function upgradeFrom3(db: Store): void {
  const ruleColumns = db.many<{ name: string }>("PRAGMA table_info(maintenance_rules)");
  if (!ruleColumns.some((column) => column.name === 'life_requirement')) {
    db.exec(`ALTER TABLE maintenance_rules ADD COLUMN life_requirement TEXT NOT NULL DEFAULT 'not stated'`);
  }
  const specColumns = db.many<{ name: string }>("PRAGMA table_info(spec_values)");
  if (!specColumns.some((column) => column.name === 'decision_label')) {
    db.exec(`ALTER TABLE spec_values ADD COLUMN decision_label TEXT NOT NULL DEFAULT ''`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS inspection_resolutions (
      id TEXT PRIMARY KEY,
      inspection_id TEXT NOT NULL UNIQUE REFERENCES inspections(id),
      evidence_json TEXT NOT NULL,
      resolved_by_user_id TEXT NOT NULL REFERENCES users(id),
      resolved_at TEXT NOT NULL
    )
  `);
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS inspection_resolutions_no_delete
    BEFORE DELETE ON inspection_resolutions
    BEGIN
      SELECT RAISE(ABORT, 'inspection resolutions cannot be deleted');
    END
  `);
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS inspection_resolutions_no_update
    BEFORE UPDATE ON inspection_resolutions
    BEGIN
      SELECT RAISE(ABORT, 'inspection resolutions are immutable');
    END
  `);
}

/** Schema 7. Version 6 is the rest-of-car catalog. Inventory tables come after it. */
function upgradeInventory(db: Store, options: MigrateOptions = {}): void {
  dropTriggers(db);
  if (options.failAt === 'after_v7_drop_triggers') {
    throw new Error('forced upgrade failure');
  }
  db.exec(`
    CREATE TABLE kits_v5 (
      id TEXT PRIMARY KEY,
      human_label TEXT NOT NULL UNIQUE,
      part_id TEXT NOT NULL REFERENCES parts(id),
      status TEXT NOT NULL CHECK (status IN ('sealed', 'opened', 'consumed', 'scrapped')),
      location TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      opened_at TEXT,
      opened_by_user_id TEXT REFERENCES users(id),
      consumed_at TEXT,
      consumed_by_transaction_id TEXT REFERENCES maintenance_transactions(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  db.exec(`
    INSERT INTO kits_v5 (
      id, human_label, part_id, status, location, notes, opened_at, opened_by_user_id,
      consumed_at, consumed_by_transaction_id, created_at, updated_at
    )
    SELECT
      id, human_label, part_id, status, location, notes, opened_at, opened_by_user_id,
      consumed_at, consumed_by_transaction_id, created_at, updated_at
    FROM kits
  `);
  db.exec('DROP TABLE kits');
  db.exec('ALTER TABLE kits_v5 RENAME TO kits');
  db.exec(`
    CREATE TABLE IF NOT EXISTS stock_units (
      id TEXT PRIMARY KEY,
      part_id TEXT NOT NULL REFERENCES parts(id),
      tracking_class TEXT NOT NULL CHECK (tracking_class IN ('serialized', 'bulk')),
      state TEXT NOT NULL CHECK (state IN (
        'in_stock', 'installed', 'removed - pending disposition', 'scrapped', 'retired',
        'sealed', 'opened', 'empty'
      )),
      group_id TEXT,
      quantity_remaining REAL CHECK (quantity_remaining IS NULL OR quantity_remaining >= 0),
      capacity REAL,
      unit_code TEXT,
      usage_count INTEGER,
      usage_label TEXT,
      condition TEXT CHECK (condition IS NULL OR condition IN ('new', 'used')),
      location_note TEXT NOT NULL DEFAULT '',
      received_at TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (tracking_class != 'serialized' OR condition IN ('new', 'used'))
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS stock_events (
      id TEXT PRIMARY KEY,
      maintenance_transaction_id TEXT NOT NULL REFERENCES maintenance_transactions(id),
      stock_unit_id TEXT REFERENCES stock_units(id),
      kit_id TEXT REFERENCES kits(id),
      related_movement_id TEXT,
      history_unknown INTEGER NOT NULL DEFAULT 0 CHECK (history_unknown IN (0, 1)),
      part_id TEXT REFERENCES parts(id),
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
      event_kind TEXT NOT NULL CHECK (event_kind IN ('installation', 'removal')),
      wheel_corner TEXT CHECK (wheel_corner IS NULL OR wheel_corner IN ('LF', 'RF', 'LR', 'RR')),
      position_note TEXT,
      removal_reason_code TEXT CHECK (removal_reason_code IS NULL OR removal_reason_code IN ('failure', 'other')),
      removal_reason_detail TEXT,
      disposition TEXT,
      occurred_at TEXT NOT NULL,
      performed_at TEXT,
      committed_by_user_id TEXT NOT NULL REFERENCES users(id),
      technician_user_id TEXT NOT NULL REFERENCES users(id),
      CHECK (event_kind != 'removal' OR (
        removal_reason_code IS NOT NULL AND length(trim(COALESCE(removal_reason_detail, ''))) > 0
      ))
    )
  `);
  db.exec(`
    CREATE TABLE stock_movements_v5 (
      id TEXT PRIMARY KEY,
      part_id TEXT NOT NULL REFERENCES parts(id),
      kit_id TEXT REFERENCES kits(id),
      stock_unit_id TEXT REFERENCES stock_units(id),
      movement_type TEXT NOT NULL CHECK (
        movement_type IN (
          'receive', 'reserve', 'release_reservation', 'consume', 'adjust', 'open_kit', 'return', 'scrap'
        )
      ),
      quantity_delta REAL NOT NULL,
      authorized_negative_exception INTEGER NOT NULL DEFAULT 0 CHECK (authorized_negative_exception = 0),
      exception_reason TEXT,
      maintenance_transaction_id TEXT REFERENCES maintenance_transactions(id),
      reason_code TEXT,
      reason_text TEXT,
      related_movement_id TEXT REFERENCES stock_movements_v5(id),
      related_stock_event_id TEXT REFERENCES stock_events(id),
      idempotency_key TEXT UNIQUE,
      request_hash TEXT,
      notes TEXT NOT NULL DEFAULT '',
      catalog_number_snapshot TEXT,
      actor_user_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      CHECK (movement_type != 'consume' OR maintenance_transaction_id IS NOT NULL),
      CHECK (movement_type != 'return' OR related_movement_id IS NOT NULL),
      CHECK (movement_type != 'return' OR length(trim(COALESCE(reason_text, ''))) > 0),
      CHECK (
        reason_code IS NULL
        OR reason_code != 'consume_correction'
        OR (
          movement_type = 'adjust'
          AND related_movement_id IS NOT NULL
          AND length(trim(COALESCE(reason_text, ''))) > 0
        )
      )
    )
  `);
  db.exec(`
    INSERT INTO stock_movements_v5 (
      id, part_id, kit_id, stock_unit_id, movement_type, quantity_delta, authorized_negative_exception,
      exception_reason, maintenance_transaction_id, reason_code, reason_text, related_movement_id,
      related_stock_event_id, idempotency_key, request_hash, notes, catalog_number_snapshot, actor_user_id, created_at
    )
    SELECT
      id, part_id, kit_id, NULL, movement_type, quantity_delta, authorized_negative_exception,
      exception_reason, maintenance_transaction_id, NULL, NULL, NULL,
      NULL, NULL, NULL, notes, catalog_number_snapshot, actor_user_id, created_at
    FROM stock_movements
  `);
  db.exec('DROP TABLE stock_movements');
  db.exec('ALTER TABLE stock_movements_v5 RENAME TO stock_movements');
  db.exec('CREATE INDEX IF NOT EXISTS idx_stock_part ON stock_movements(part_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_stock_unit ON stock_movements(stock_unit_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_stock_events_unit ON stock_events(stock_unit_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_stock_events_kit ON stock_events(kit_id)');
  const partColumns = db.many<{ name: string }>('PRAGMA table_info(parts)');
  if (!partColumns.some((column) => column.name === 'catalog_status')) {
    db.exec(`ALTER TABLE parts ADD COLUMN catalog_status TEXT NOT NULL DEFAULT 'draft' CHECK (catalog_status IN ('draft', 'approved', 'retired'))`);
  }
  if (!partColumns.some((column) => column.name === 'approval_source')) {
    db.exec('ALTER TABLE parts ADD COLUMN approval_source TEXT');
  }
  const inspectionColumns = db.many<{ name: string }>('PRAGMA table_info(inspections)');
  if (!inspectionColumns.some((column) => column.name === 'kit_id')) {
    db.exec('ALTER TABLE inspections ADD COLUMN kit_id TEXT REFERENCES kits(id)');
  }
  db.exec(`
    CREATE TABLE installations_v6 (
      id TEXT PRIMARY KEY,
      component_id TEXT REFERENCES components(id),
      kit_id TEXT REFERENCES kits(id),
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
      position TEXT NOT NULL,
      installed_at TEXT NOT NULL,
      installed_by_user_id TEXT NOT NULL REFERENCES users(id),
      lap_reading REAL,
      engine_hours_reading REAL,
      measurements_json TEXT NOT NULL DEFAULT '{}',
      procedure_source TEXT NOT NULL DEFAULT '',
      procedure_revision TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('active', 'superseded')),
      maintenance_transaction_id TEXT NOT NULL REFERENCES maintenance_transactions(id),
      created_at TEXT NOT NULL,
      CHECK (component_id IS NOT NULL OR kit_id IS NOT NULL)
    )
  `);
  db.exec(`
    INSERT INTO installations_v6 (
      id, component_id, kit_id, vehicle_id, position, installed_at, installed_by_user_id, lap_reading,
      engine_hours_reading, measurements_json, procedure_source, procedure_revision, notes, status,
      maintenance_transaction_id, created_at
    )
    SELECT
      id, component_id, NULL, vehicle_id, position, installed_at, installed_by_user_id, lap_reading,
      engine_hours_reading, measurements_json, procedure_source, procedure_revision, notes, status,
      maintenance_transaction_id, created_at
    FROM installations
  `);
  db.exec('DROP TABLE installations');
  db.exec('ALTER TABLE installations_v6 RENAME TO installations');
  db.exec(`
    CREATE UNIQUE INDEX idx_installations_one_active_per_position
    ON installations(vehicle_id, position)
    WHERE status = 'active'
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_installations_component ON installations(component_id)');
  db.exec(`
    CREATE TABLE removals_v6 (
      id TEXT PRIMARY KEY,
      installation_id TEXT NOT NULL REFERENCES installations(id),
      component_id TEXT REFERENCES components(id),
      kit_id TEXT REFERENCES kits(id),
      removed_at TEXT NOT NULL,
      removed_by_user_id TEXT NOT NULL REFERENCES users(id),
      lap_reading REAL,
      engine_hours_reading REAL,
      reason TEXT NOT NULL,
      disposition TEXT NOT NULL CHECK (
        disposition IN ('reused', 'failed', 'scrapped', 'inspected', 'retained_as_evidence', 'unknown')
      ),
      failure_evidence_notes TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      maintenance_transaction_id TEXT NOT NULL REFERENCES maintenance_transactions(id),
      created_at TEXT NOT NULL,
      CHECK (component_id IS NOT NULL OR kit_id IS NOT NULL)
    )
  `);
  db.exec(`
    INSERT INTO removals_v6 (
      id, installation_id, component_id, kit_id, removed_at, removed_by_user_id, lap_reading, engine_hours_reading,
      reason, disposition, failure_evidence_notes, notes, maintenance_transaction_id, created_at
    )
    SELECT
      id, installation_id, component_id, NULL, removed_at, removed_by_user_id, lap_reading, engine_hours_reading,
      reason, disposition, failure_evidence_notes, notes, maintenance_transaction_id, created_at
    FROM removals
  `);
  db.exec('DROP TABLE removals');
  db.exec('ALTER TABLE removals_v6 RENAME TO removals');
  convertPerStudInstallations(db);
  dropTriggers(db);
  db.exec(triggersSql);
}

type PerStudInstallation = {
  id: string;
  component_id: string | null;
  vehicle_id: string;
  position: string;
  installed_at: string;
  installed_by_user_id: string;
  lap_reading: number | null;
  engine_hours_reading: number | null;
  measurements_json: string;
  procedure_source: string;
  procedure_revision: string;
  notes: string;
  status: string;
  maintenance_transaction_id: string;
  created_at: string;
  component_kit_id: string | null;
};

type PerStudRemoval = {
  id: string;
  installation_id: string;
  removed_at: string;
  removed_by_user_id: string;
  lap_reading: number | null;
  engine_hours_reading: number | null;
  reason: string;
  disposition: string;
  failure_evidence_notes: string;
  notes: string;
  maintenance_transaction_id: string;
  created_at: string;
};

/**
 * Old installs stored five rows, LF-1 through LF-5. A set-level row is written only when those
 * five already name one kit through their components and agree on the install facts. The original
 * rows stay, with that known kit id. Anything else rolls the upgrade back.
 */
function convertPerStudInstallations(db: Store): void {
  const slotRows = db.many<PerStudInstallation>(
    `SELECT i.id, i.component_id, i.vehicle_id, i.position, i.installed_at, i.installed_by_user_id,
            i.lap_reading, i.engine_hours_reading, i.measurements_json, i.procedure_source,
            i.procedure_revision, i.notes, i.status, i.maintenance_transaction_id, i.created_at,
            c.kit_id AS component_kit_id
     FROM installations i
     LEFT JOIN components c ON c.id = i.component_id
     WHERE i.position GLOB 'L[FR]-[1-5]' OR i.position GLOB 'R[FR]-[1-5]'`,
  );
  if (slotRows.length === 0) return;
  const groups = new Map<string, PerStudInstallation[]>();
  for (const row of slotRows) {
    const corner = row.position.slice(0, 2);
    const key = `${row.vehicle_id}|${corner}|${row.maintenance_transaction_id}|${row.status}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  for (const rows of groups.values()) {
    const corner = rows[0].position.slice(0, 2);
    const indexes = rows.map((row) => row.position.slice(3)).sort().join(',');
    const kitIds = new Set(rows.map((row) => row.component_kit_id));
    const shared = (pick: (row: PerStudInstallation) => unknown) => rows.every((row) => pick(row) === pick(rows[0]));
    const kitId = rows[0].component_kit_id;
    if (
      rows.length !== 5
      || indexes !== '1,2,3,4,5'
      || kitIds.size !== 1
      || !kitId
      || !shared((row) => row.installed_at)
      || !shared((row) => row.installed_by_user_id)
      || !shared((row) => row.lap_reading)
      || !shared((row) => row.engine_hours_reading)
      || !shared((row) => row.measurements_json)
      || !shared((row) => row.procedure_source)
      || !shared((row) => row.procedure_revision)
      || !shared((row) => row.notes)
    ) {
      throw new Error(
        `Refusing to migrate per-stud rows at ${corner}. Those rows do not share one known kit and the same install facts, so a set-level record would be a guess. The upgrade is rolled back and the rows are unchanged.`,
      );
    }
    const ids = rows.map((row) => row.id);
    const removals = db.many<PerStudRemoval>(
      `SELECT id, installation_id, removed_at, removed_by_user_id, lap_reading, engine_hours_reading,
              reason, disposition, failure_evidence_notes, notes, maintenance_transaction_id, created_at
       FROM removals WHERE installation_id IN (${ids.map(() => '?').join(',')})`,
      ids,
    );
    if (rows[0].status === 'active' && removals.length > 0) {
      throw new Error(
        `Refusing to migrate per-stud rows at ${corner}. Active stud rows already have removals, so a set-level record would drop or invent history. The upgrade is rolled back and the rows are unchanged.`,
      );
    }
    if (rows[0].status !== 'active' && removals.length !== 5) {
      throw new Error(
        `Refusing to migrate per-stud rows at ${corner}. The five stud rows are not all still installed and do not all have a removal. The upgrade is rolled back and the rows are unchanged.`,
      );
    }
    const removalShared = (pick: (row: PerStudRemoval) => unknown) =>
      removals.every((row) => pick(row) === pick(removals[0]));
    if (
      removals.length === 5
      && (
        !removalShared((row) => row.removed_at)
        || !removalShared((row) => row.removed_by_user_id)
        || !removalShared((row) => row.lap_reading)
        || !removalShared((row) => row.engine_hours_reading)
        || !removalShared((row) => row.reason)
        || !removalShared((row) => row.disposition)
        || !removalShared((row) => row.failure_evidence_notes)
        || !removalShared((row) => row.notes)
        || !removalShared((row) => row.maintenance_transaction_id)
      )
    ) {
      throw new Error(
        `Refusing to migrate per-stud rows at ${corner}. The five removals do not agree, so one set-level removal would be a guess. The upgrade is rolled back and the rows are unchanged.`,
      );
    }
    const already = db.one<{ id: string }>(
      `SELECT id FROM installations WHERE vehicle_id = ? AND position = ? AND status = 'active'`,
      [rows[0].vehicle_id, corner],
    );
    if (rows[0].status === 'active' && already) {
      throw new Error(
        `Refusing to migrate per-stud rows at ${corner}. That corner already has an active set-level installation. The upgrade is rolled back and the rows are unchanged.`,
      );
    }
    const setId = newId();
    const createdAt = [...rows.map((row) => row.created_at)].sort()[0];
    for (const row of rows) {
      db.run(`UPDATE installations SET kit_id = ?, status = ? WHERE id = ?`, [
        kitId,
        row.status === 'active' ? 'superseded' : row.status,
        row.id,
      ]);
    }
    db.run(
      `INSERT INTO installations (
        id, component_id, kit_id, vehicle_id, position, installed_at, installed_by_user_id, lap_reading,
        engine_hours_reading, measurements_json, procedure_source, procedure_revision, notes, status,
        maintenance_transaction_id, created_at
      ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        setId,
        kitId,
        rows[0].vehicle_id,
        corner,
        rows[0].installed_at,
        rows[0].installed_by_user_id,
        rows[0].lap_reading,
        rows[0].engine_hours_reading,
        rows[0].measurements_json,
        rows[0].procedure_source,
        rows[0].procedure_revision,
        rows[0].notes,
        rows[0].status === 'active' ? 'active' : rows[0].status,
        rows[0].maintenance_transaction_id,
        createdAt,
      ],
    );
    if (removals.length === 5) {
      for (const removal of removals) {
        db.run(`UPDATE removals SET kit_id = ? WHERE id = ?`, [kitId, removal.id]);
      }
      db.run(
        `INSERT INTO removals (
          id, installation_id, component_id, kit_id, removed_at, removed_by_user_id, lap_reading,
          engine_hours_reading, reason, disposition, failure_evidence_notes, notes,
          maintenance_transaction_id, created_at
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId(),
          setId,
          kitId,
          removals[0].removed_at,
          removals[0].removed_by_user_id,
          removals[0].lap_reading,
          removals[0].engine_hours_reading,
          removals[0].reason,
          removals[0].disposition,
          removals[0].failure_evidence_notes,
          removals[0].notes,
          removals[0].maintenance_transaction_id,
          [...removals.map((row) => row.created_at)].sort()[0],
        ],
      );
    }
    db.run(
      `INSERT INTO audit_records (id, actor_user_id, action, entity_type, entity_id, before_json, after_json, created_at)
       VALUES (?, ?, 'per_stud_rows_converted', 'installation', ?, ?, ?, ?)`,
      [
        newId(),
        rows[0].installed_by_user_id,
        setId,
        JSON.stringify(rows.map((row) => ({
          id: row.id,
          position: row.position,
          componentId: row.component_id,
          notes: row.notes,
          measurementsJson: row.measurements_json,
          status: row.status,
        }))),
        JSON.stringify({ id: setId, position: corner, kitId, componentId: null }),
        nowIso(),
      ],
    );
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(): string {
  return crypto.randomUUID();
}

export function one<T extends object>(db: Store, sql: string, params: unknown[] = []): T | undefined {
  return db.one<T>(sql, params);
}

export function many<T extends object>(db: Store, sql: string, params: unknown[] = []): T[] {
  return db.many<T>(sql, params);
}

export function withTransaction<T>(db: Store, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The statement may already have ended the transaction.
    }
    throw error;
  }
}

export function dropTriggers(db: Store): void {
  for (const name of TRIGGER_NAMES) {
    db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  }
}

export function createTriggers(db: Store): void {
  db.exec(triggersSql);
}

export function rethrowSqlite(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (/component kit identity is immutable/i.test(message)) {
    throw new AppError(409, 'Studs cannot move between sealed sets.', 'kit_immutable');
  }
  if (/sealed set is full/i.test(message)) {
    throw new AppError(409, 'That sealed set is already full. Studs from another set cannot be mixed in.', 'kit_full');
  }
  if (/no per-stud rows/i.test(message)) {
    throw new AppError(409, 'A sealed stud bag has no per-stud rows.', 'no_stud_rows');
  }
  if (/loose untracked components/i.test(message)) {
    throw new AppError(409, 'Sealed-set parts cannot be stored as loose components.', 'kit_required');
  }
  if (/does not match the sealed set/i.test(message)) {
    throw new AppError(409, 'That component does not belong to this sealed set.', 'kit_part_mismatch');
  }
  if (/part tracking class does not match/i.test(message)) {
    throw new AppError(409, 'That tracking class does not match the category.', 'tracking_class');
  }
  if (/sealed stud sets keep the existing kit rules/i.test(message)) {
    throw new AppError(409, 'Wheel-stud sets keep the existing sealed-set rules.', 'stud_rules_unchanged');
  }
  if (/stock would go negative/i.test(message) || /negative stock exception is not allowed/i.test(message)) {
    throw new AppError(409, 'That movement would make stock negative.', 'negative_stock');
  }
  if (/sealed kit cannot be returned/i.test(message)) {
    throw new AppError(409, 'A sealed kit cannot be returned.', 'sealed_kit_return');
  }
  if (/over return/i.test(message)) {
    throw new AppError(409, 'That return is more than the consume still has out.', 'over_return');
  }
  if (/double return/i.test(message)) {
    throw new AppError(409, 'That consume or removal was already returned.', 'double_return');
  }
  if (/return reference is missing/i.test(message)) {
    throw new AppError(400, 'A return must name the consume it reverses.', 'return_reference');
  }
  if (/consume correction is not allowed/i.test(message)) {
    throw new AppError(409, 'That consume correction is not allowed.', 'consume_correction');
  }
  if (/stock consume requires a committed/i.test(message) || /service baseline requires a committed/i.test(message)) {
    throw new AppError(409, 'Stock and service baselines change only when a maintenance transaction commits.', 'incomplete_transaction');
  }
  if (/cannot be deleted|append-only|are immutable|revisions are immutable|cannot be altered/i.test(message)) {
    throw new AppError(409, message, 'append_only');
  }
  if (/idx_installations_one_active_per_position/i.test(message)) {
    throw new AppError(409, 'This corner already has an active stud set.', 'conflict');
  }
  if (/UNIQUE constraint failed/i.test(message)) {
    throw new AppError(409, 'A record with that identity already exists.', 'conflict');
  }
  if (/CHECK constraint failed/i.test(message)) {
    throw new AppError(400, 'The record violates a database constraint.', 'check_constraint');
  }
  throw error;
}
