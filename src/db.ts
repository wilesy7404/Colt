import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.ts';

export const SCHEMA_VERSION = '4';

export const TRIGGER_NAMES = [
  'components_no_delete',
  'installations_no_delete',
  'removals_no_delete',
  'baselines_no_delete',
  'stock_movements_no_delete',
  'stock_movements_append_only',
  'inspections_no_delete',
  'audit_no_delete',
  'transactions_committed_immutable',
  'components_kit_immutable',
  'components_match_kit',
  'components_require_kit_for_sealed_parts',
  'baselines_require_committed',
  'consume_requires_committed',
  'stock_no_silent_negative',
  'sessions_no_delete',
  'sessions_append_only',
  'defects_no_delete',
  'checklist_templates_no_delete',
  'checklist_template_items_no_delete',
  'checklist_runs_no_delete',
  'checklist_run_items_no_delete',
  'checklist_run_events_no_delete',
  'checklist_run_events_append_only',
  'top_ups_no_delete',
  'top_ups_append_only',
  'parts_tracking_matches_category',
] as const;

const schemaSql = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const triggersSql = fs.readFileSync(new URL('./triggers.sql', import.meta.url), 'utf8');

export function openDatabase(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 5000');
  }
  migrate(db);
  return db;
}

export function migrate(db: DatabaseSync): void {
  const existing = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'")
    .get();
  if (!existing) {
    db.exec(schemaSql);
    db.exec(triggersSql);
    return;
  }
  const version = one<{ value: string }>(db, "SELECT value FROM schema_meta WHERE key = 'schema_version'");
  if (version?.value === SCHEMA_VERSION) return;
  if (version?.value === '3') {
    migrateV3ToV4(db);
    return;
  }
  throw new Error(
    `Database schema version is ${version?.value ?? 'missing'}; this build expects ${SCHEMA_VERSION}. There is no v2-to-v3 migration. Refusing to guess a migration.`,
  );
}

let schemaMigrationTestHook: (() => void) | null = null;

export function setSchemaMigrationTestHook(hook: (() => void) | null): void {
  schemaMigrationTestHook = hook;
}

function migrateV3ToV4(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    withTransaction(db, () => {
      rebuildChecklistRuns(db);
      createChecklistRunEvents(db);
      rebuildMaintenanceTransactions(db);
      db.exec(RECREATE_DROPPED_V3_TRIGGERS);
      db.exec(TOP_UPS_SQL);
      db.exec(V4_TRIGGER_SQL);
      schemaMigrationTestHook?.();
      db.prepare(
        `INSERT INTO audit_records (id, actor_user_id, action, entity_type, entity_id, before_json, after_json, created_at)
         VALUES (?, NULL, 'schema_migrated', 'database', 'schema', ?, ?, ?)`,
      ).run(newId(), JSON.stringify({ schemaVersion: '3' }), JSON.stringify({ schemaVersion: '4' }), nowIso());
      db.prepare("UPDATE schema_meta SET value = '4' WHERE key = 'schema_version'").run();
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

function rebuildChecklistRuns(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE checklist_runs_v4 (
      id TEXT PRIMARY KEY,
      template_id TEXT NOT NULL REFERENCES checklist_templates(id),
      event_id TEXT NOT NULL REFERENCES events(id),
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
      status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'abandoned')),
      client_request_id TEXT NOT NULL UNIQUE,
      created_by_user_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      completed_at TEXT,
      completed_by_user_id TEXT REFERENCES users(id),
      abandoned_at TEXT,
      abandoned_by_user_id TEXT REFERENCES users(id),
      close_idempotency_key TEXT
    );
    INSERT INTO checklist_runs_v4 (
      id, template_id, event_id, vehicle_id, status, client_request_id, created_by_user_id, created_at, completed_at,
      completed_by_user_id, abandoned_at, abandoned_by_user_id, close_idempotency_key
    )
    SELECT
      id, template_id, event_id, vehicle_id, status, client_request_id, created_by_user_id, created_at, completed_at,
      NULL, NULL, NULL, NULL
    FROM checklist_runs;
    DROP TABLE checklist_runs;
    ALTER TABLE checklist_runs_v4 RENAME TO checklist_runs;
    CREATE UNIQUE INDEX idx_checklist_one_active_per_template_vehicle
    ON checklist_runs(template_id, vehicle_id)
    WHERE status = 'in_progress';
    CREATE UNIQUE INDEX idx_checklist_close_idempotency
    ON checklist_runs(close_idempotency_key)
    WHERE close_idempotency_key IS NOT NULL;
  `);
  db.exec(`
    ALTER TABLE checklist_template_items ADD COLUMN component_id TEXT REFERENCES components(id);
    ALTER TABLE checklist_run_items ADD COLUMN component_id TEXT REFERENCES components(id);
    ALTER TABLE defects ADD COLUMN checklist_run_id TEXT REFERENCES checklist_runs(id);
    ALTER TABLE defects ADD COLUMN checklist_run_item_id TEXT REFERENCES checklist_run_items(id);
    ALTER TABLE defects ADD COLUMN idempotency_key TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_defects_idempotency_key
    ON defects(idempotency_key)
    WHERE idempotency_key IS NOT NULL;
  `);
}

function createChecklistRunEvents(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE checklist_run_events (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES checklist_runs(id),
      event_type TEXT NOT NULL CHECK (event_type IN ('started', 'completed', 'abandoned')),
      actor_user_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX idx_checklist_run_events_run ON checklist_run_events(run_id);
  `);
  const runs = many<{ id: string; created_by_user_id: string; created_at: string }>(
    db,
    'SELECT id, created_by_user_id, created_at FROM checklist_runs',
  );
  const insert = db.prepare(
    `INSERT INTO checklist_run_events (id, run_id, event_type, actor_user_id, created_at, notes)
     VALUES (?, ?, 'started', ?, ?, '')`,
  );
  for (const run of runs) insert.run(newId(), run.id, run.created_by_user_id, run.created_at);
}

function rebuildMaintenanceTransactions(db: DatabaseSync): void {
  db.exec(`
    DROP TRIGGER IF EXISTS baselines_require_committed;
    DROP TRIGGER IF EXISTS consume_requires_committed;
    DROP TRIGGER IF EXISTS transactions_committed_immutable;
    CREATE TABLE maintenance_transactions_v4 (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
      rule_id TEXT REFERENCES maintenance_rules(id),
      kind TEXT NOT NULL CHECK (kind IN ('initial_installation', 'replacement', 'inspection_only', 'top_up')),
      status TEXT NOT NULL CHECK (status IN ('draft', 'committed', 'aborted')),
      payload_json TEXT NOT NULL,
      recorded_signoffs_json TEXT NOT NULL DEFAULT '[]',
      validation_error TEXT,
      created_by_user_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      committed_at TEXT,
      committed_by_user_id TEXT REFERENCES users(id)
    );
    INSERT INTO maintenance_transactions_v4 (
      id, idempotency_key, vehicle_id, rule_id, kind, status, payload_json, recorded_signoffs_json, validation_error,
      created_by_user_id, created_at, committed_at, committed_by_user_id
    )
    SELECT
      id, idempotency_key, vehicle_id, rule_id, kind, status, payload_json, recorded_signoffs_json, validation_error,
      created_by_user_id, created_at, committed_at, committed_by_user_id
    FROM maintenance_transactions;
    DROP TABLE maintenance_transactions;
    ALTER TABLE maintenance_transactions_v4 RENAME TO maintenance_transactions;
  `);
}

const RECREATE_DROPPED_V3_TRIGGERS = `
CREATE TRIGGER checklist_runs_no_delete
BEFORE DELETE ON checklist_runs
BEGIN
  SELECT RAISE(ABORT, 'checklist runs cannot be deleted');
END;

CREATE TRIGGER transactions_committed_immutable
BEFORE UPDATE OF status ON maintenance_transactions
FOR EACH ROW
WHEN OLD.status = 'committed' AND NEW.status != 'committed'
BEGIN
  SELECT RAISE(ABORT, 'committed maintenance transactions are immutable');
END;

CREATE TRIGGER baselines_require_committed
BEFORE INSERT ON service_baselines
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'service baseline requires a committed maintenance transaction')
  WHERE (SELECT status FROM maintenance_transactions WHERE id = NEW.established_by_transaction_id) IS NOT 'committed';
END;

CREATE TRIGGER consume_requires_committed
BEFORE INSERT ON stock_movements
FOR EACH ROW
WHEN NEW.movement_type = 'consume'
BEGIN
  SELECT RAISE(ABORT, 'stock consume requires a committed maintenance transaction')
  WHERE NEW.maintenance_transaction_id IS NULL
    OR (SELECT status FROM maintenance_transactions WHERE id = NEW.maintenance_transaction_id) IS NOT 'committed';
END;
`;

const TOP_UPS_SQL = `
CREATE TABLE top_ups (
  id TEXT PRIMARY KEY,
  maintenance_transaction_id TEXT NOT NULL UNIQUE REFERENCES maintenance_transactions(id),
  part_id TEXT NOT NULL REFERENCES parts(id),
  vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
  position TEXT NOT NULL,
  quantity REAL NOT NULL CHECK (quantity > 0),
  unit TEXT NOT NULL CHECK (length(trim(unit)) > 0),
  notes TEXT NOT NULL DEFAULT '',
  recorded_by_user_id TEXT NOT NULL REFERENCES users(id),
  performed_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_top_ups_part ON top_ups(part_id);
`;

const V4_TRIGGER_SQL = `
CREATE TRIGGER checklist_run_events_no_delete
BEFORE DELETE ON checklist_run_events
BEGIN
  SELECT RAISE(ABORT, 'checklist run history cannot be deleted');
END;

CREATE TRIGGER checklist_run_events_append_only
BEFORE UPDATE ON checklist_run_events
BEGIN
  SELECT RAISE(ABORT, 'checklist run history is append-only');
END;

CREATE TRIGGER top_ups_no_delete
BEFORE DELETE ON top_ups
BEGIN
  SELECT RAISE(ABORT, 'top-up history cannot be deleted');
END;

CREATE TRIGGER top_ups_append_only
BEFORE UPDATE ON top_ups
BEGIN
  SELECT RAISE(ABORT, 'top-up history is append-only');
END;
`;

export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(): string {
  return crypto.randomUUID();
}

export function one<T extends object>(db: DatabaseSync, sql: string, params: unknown[] = []): T | undefined {
  const row = db.prepare(sql).get(...params);
  if (!row) return undefined;
  return { ...(row as object) } as T;
}

export function many<T extends object>(db: DatabaseSync, sql: string, params: unknown[] = []): T[] {
  return db.prepare(sql).all(...params).map((row) => ({ ...(row as object) }) as T);
}

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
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

export function dropTriggers(db: DatabaseSync): void {
  for (const name of TRIGGER_NAMES) {
    db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  }
}

export function createTriggers(db: DatabaseSync): void {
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
  if (/part tracking class does not match/i.test(message)) {
    throw new AppError(409, 'That tracking class does not match the category.', 'tracking_class');
  }
  if (/sealed stud sets keep the existing kit rules/i.test(message)) {
    throw new AppError(409, 'Wheel-stud sets keep the existing sealed-set rules.', 'stud_rules_unchanged');
  }
  if (/stock would go negative/i.test(message)) {
    throw new AppError(409, 'That movement would make stock negative.', 'negative_stock');
  }
  if (/stock consume requires a committed/i.test(message) || /service baseline requires a committed/i.test(message)) {
    throw new AppError(409, 'Stock and service baselines change only when a maintenance transaction commits.', 'incomplete_transaction');
  }
  if (/cannot be deleted|append-only|are immutable/i.test(message)) {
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
