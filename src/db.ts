import fs from 'node:fs';
import { AppError } from './errors.ts';
import { openSqlite, type Store } from './data/sqlite-store.ts';

export type { Store } from './data/sqlite-store.ts';

export const SCHEMA_VERSION = '5';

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
  'components_match_kit',
  'components_require_kit_for_sealed_parts',
  'baselines_require_committed',
  'consume_requires_committed',
  'stock_no_silent_negative',
  'spec_values_no_delete',
  'spec_values_no_update',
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

export type MigrateOptions = { failAt?: 'after_drop_parts' };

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
  if (version?.value === '3' || version?.value === '4') {
    withForeignKeysOff(db, () =>
      withTransaction(db, () => {
        if (version.value === '3') upgradeFrom3(db);
        ensureRuleKind(db);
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
  if (/loose untracked components/i.test(message)) {
    throw new AppError(409, 'Sealed-set parts cannot be stored as loose components.', 'kit_required');
  }
  if (/does not match the sealed set/i.test(message)) {
    throw new AppError(409, 'That component does not belong to this sealed set.', 'kit_part_mismatch');
  }
  if (/stock would go negative/i.test(message)) {
    throw new AppError(409, 'That movement would make stock negative.', 'negative_stock');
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
