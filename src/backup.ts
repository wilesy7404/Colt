import type { Store } from './db.ts';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { audit } from './audit.ts';
import { assertVehicleNodeGraph } from './component-tree-migrate.ts';
import { SCHEMA_VERSION, createTriggers, dropTriggers, many, one, openDatabase, openReadOnly, readSchemaVersion, withTransaction } from './db.ts';
import { openSqlite } from './data/sqlite-store.ts';
import { AppError } from './errors.ts';

export const BACKUP_TABLES = [
  'schema_meta',
  'vehicles',
  'users',
  'auth_sessions',
  'component_categories',
  'vehicle_nodes',
  'vehicle_node_events',
  'measurement_limits',
  'measurement_thresholds',
  'measurement_readings',
  'parts',
  'events',
  'maintenance_rules',
  'maintenance_transactions',
  'kits',
  'stock_units',
  'stock_events',
  'stock_movements',
  'components',
  'installations',
  'removals',
  'sessions',
  'checklist_templates',
  'checklist_template_items',
  'checklist_runs',
  'checklist_run_events',
  'checklist_run_items',
  'top_ups',
  'inspections',
  'inspection_resolutions',
  'service_baselines',
  'defects',
  'spec_values',
  'audit_records',
] as const;

const V9_AND_V10_TABLES = [
  'vehicle_nodes',
  'vehicle_node_events',
  'measurement_limits',
  'measurement_thresholds',
  'measurement_readings',
] as const;

const MEASUREMENT_TABLES = ['measurement_limits', 'measurement_thresholds', 'measurement_readings'] as const;

const V8_BACKUP_TABLES = BACKUP_TABLES.filter(
  (name) => !(V9_AND_V10_TABLES as readonly string[]).includes(name),
);

const V9_BACKUP_TABLES = BACKUP_TABLES.filter(
  (name) => !(MEASUREMENT_TABLES as readonly string[]).includes(name),
);

const INSERT_ORDER: (typeof BACKUP_TABLES)[number][] = [
  'vehicles',
  'users',
  'component_categories',
  'vehicle_nodes',
  'vehicle_node_events',
  'spec_values',
  'parts',
  'events',
  'maintenance_rules',
  'maintenance_transactions',
  'kits',
  'stock_units',
  'stock_events',
  'auth_sessions',
  'stock_movements',
  'components',
  'sessions',
  'measurement_limits',
  'measurement_thresholds',
  'measurement_readings',
  'checklist_templates',
  'checklist_template_items',
  'checklist_runs',
  'checklist_run_events',
  'checklist_run_items',
  'top_ups',
  'installations',
  'removals',
  'inspections',
  'inspection_resolutions',
  'service_baselines',
  'defects',
  'audit_records',
  'schema_meta',
];

export type Snapshot = {
  format: 'race-team-maintenance-backup';
  schemaVersion: string;
  exportedAt: string;
  checksum: string;
  tables: Record<string, Record<string, unknown>[]>;
};

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, inner]) => [key, sortValue(inner)]);
    return Object.fromEntries(entries);
  }
  return value;
}

export function checksumTables(tables: Snapshot['tables']): string {
  return createHash('sha256').update(JSON.stringify(sortValue(tables))).digest('hex');
}

function assertTableName(name: string): void {
  if (!BACKUP_TABLES.includes(name as (typeof BACKUP_TABLES)[number])) {
    throw new AppError(500, `Unexpected table ${name}.`, 'backup');
  }
}

export function exportSnapshot(db: Store): Snapshot {
  const version = readSchemaVersion(db);
  const names = version === '8'
    ? V8_BACKUP_TABLES
    : version === '9'
      ? V9_BACKUP_TABLES
      : version === SCHEMA_VERSION
        ? BACKUP_TABLES
        : null;
  if (!names) {
    throw new AppError(
      400,
      `This file is schema version ${version ?? 'missing'}. This build can export version 8 or ${SCHEMA_VERSION} without migrating it. Nothing was changed.`,
      'backup',
    );
  }
  const tables: Snapshot['tables'] = {};
  for (const name of names) {
    if (version === SCHEMA_VERSION) assertTableName(name);
    // rowid order is stable even when reverse_unordered_selects is on.
    const sql = `SELECT * FROM ${name} ORDER BY rowid`;
    tables[name] = many<Record<string, unknown>>(db, sql);
  }
  return {
    format: 'race-team-maintenance-backup',
    schemaVersion: version,
    exportedAt: new Date().toISOString(),
    checksum: checksumTables(tables),
    tables,
  };
}

export function storeIsEmpty(db: Store): boolean {
  for (const name of BACKUP_TABLES) {
    if (name === 'schema_meta') continue;
    assertTableName(name);
    const row = one<{ c: number }>(db, `SELECT COUNT(*) AS c FROM ${name}`);
    if ((row?.c ?? 0) > 0) return false;
  }
  return true;
}

export function restoreSnapshot(
  db: Store,
  snapshot: Snapshot,
  actor: { actorUserId: string | null; note: string; archivePath?: string | null; failAudit?: boolean },
): { restoredCounts: Record<string, number> } {
  validateSnapshot(snapshot);
  if (actor.archivePath != null && !String(actor.archivePath).trim()) {
    throw new AppError(400, 'archive_reference is missing.', 'archive_reference');
  }
  const archiveReference = actor.archivePath?.trim() ? actor.archivePath.trim() : 'none - store was empty';
  if (snapshot.schemaVersion === '8') {
    const newer = db.one<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vehicle_nodes'");
    if (newer) {
      throw new AppError(
        400,
        'A version 8 backup restores as version 8 with npm run backup:restore. It was not loaded into this version 10 store. Nothing was written.',
        'backup',
      );
    }
  }
  if (snapshot.schemaVersion === '9') {
    const newer = db.one<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'measurement_readings'");
    if (newer) {
      throw new AppError(
        400,
        'A version 9 backup restores as version 9 with npm run backup:restore. It was not loaded into this version 10 store. Nothing was written.',
        'backup',
      );
    }
  }
  if (!storeIsEmpty(db)) {
    throw new AppError(
      409,
      'Restore into a store that already has records is refused. The command-line restore archives the current file before loading a fresh store.',
      'store_not_empty',
    );
  }
  const counts: Record<string, number> = {};
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    withTransaction(db, () => {
      dropTriggers(db);
      for (const name of [...INSERT_ORDER].reverse()) {
        assertTableName(name);
        db.exec(`DELETE FROM ${name}`);
      }
      for (const name of INSERT_ORDER) {
        const rows = snapshot.tables[name] ?? [];
        counts[name] = rows.length;
        for (const row of rows) insertRow(db, name, row);
      }
      assertVehicleNodeGraph(db);
      createTriggers(db);
      const actorPresent = actor.actorUserId
        ? one(db, 'SELECT id FROM users WHERE id = ?', [actor.actorUserId])
        : undefined;
      audit(db, {
        actorUserId: actorPresent ? actor.actorUserId : null,
        action: 'backup_restored',
        entityType: 'database',
        entityId: 'schema',
        after: {
          schemaVersion: snapshot.schemaVersion,
          note: actor.note,
          counts,
          restoringActorId: actor.actorUserId,
          archivePath: actor.archivePath ?? null,
          archive_reference: archiveReference,
        },
      });
      if (actor.failAudit) throw new AppError(500, 'Restore audit failed.', 'backup');
      assertIntegrity(db);
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
  return { restoredCounts: counts };
}

export function validateSnapshot(snapshot: Snapshot): void {
  if (!snapshot || snapshot.format !== 'race-team-maintenance-backup') {
    throw new AppError(400, 'Backup format was not recognized.', 'backup');
  }
  if (snapshot.schemaVersion !== '8' && snapshot.schemaVersion !== '9' && snapshot.schemaVersion !== SCHEMA_VERSION) {
    const numeric = Number(snapshot.schemaVersion);
    if (Number.isFinite(numeric) && numeric > Number(SCHEMA_VERSION)) {
      throw new AppError(
        400,
        `Backup schema ${snapshot.schemaVersion} is newer than this build (${SCHEMA_VERSION}). Restore was not applied.`,
        'backup',
      );
    }
    throw new AppError(
      400,
      `Backup schema ${snapshot.schemaVersion} cannot be restored by this build. Restore was not applied.`,
      'backup',
    );
  }
  if (!snapshot.tables || typeof snapshot.tables !== 'object') {
    throw new AppError(400, 'Backup is missing tables.', 'backup');
  }
  const required = snapshot.schemaVersion === '8'
    ? V8_BACKUP_TABLES
    : snapshot.schemaVersion === '9'
      ? V9_BACKUP_TABLES
      : BACKUP_TABLES;
  for (const name of required) {
    if (!Array.isArray(snapshot.tables[name])) {
      throw new AppError(400, `Backup is missing table ${name}.`, 'backup');
    }
  }
  const allowed = new Set<string>(required);
  for (const name of Object.keys(snapshot.tables)) {
    if (!allowed.has(name)) {
      throw new AppError(
        400,
        `Backup has an unexpected table ${name}. Restore was not applied. Nothing was written.`,
        'backup',
      );
    }
  }
  const actual = checksumTables(snapshot.tables);
  if (actual !== snapshot.checksum) {
    throw new AppError(400, 'Backup checksum did not match. Restore was not applied.', 'backup_checksum');
  }
  validateSnapshotContents(snapshot);
}

/** Content rules run after the checksum and before any write. */
export function validateSnapshotContents(snapshot: Snapshot): void {
  const movements = snapshot.tables.stock_movements;
  const totals = new Map<string, number>();
  for (const row of movements) {
    if (Number(row.authorized_negative_exception) === 1) {
      throw new AppError(400, 'Negative stock is not allowed.', 'negative_stock');
    }
    const partId = String(row.part_id);
    const delta = Number(row.quantity_delta);
    totals.set(partId, (totals.get(partId) ?? 0) + (Number.isFinite(delta) ? delta : 0));
  }
  for (const [, quantity] of totals) {
    if (quantity < 0) throw new AppError(400, 'Restore would leave negative stock.', 'negative_stock');
  }
  for (const part of snapshot.tables.parts) {
    const status = part.catalog_status == null ? '' : String(part.catalog_status);
    const number = part.catalog_number == null ? '' : String(part.catalog_number).trim();
    if (status === 'approved' && !number) {
      throw new AppError(400, 'An approved catalog item has no part number.', 'catalog_number');
    }
    const source = part.approval_source == null ? '' : String(part.approval_source).trim();
    if (status === 'approved' && !source) {
      throw new AppError(400, 'An approved catalog item has no approval source.', 'catalog_approval_source');
    }
  }

  const transactions = new Map(snapshot.tables.maintenance_transactions.map((row) => [String(row.id), row]));
  for (const row of movements) {
    if (row.movement_type !== 'consume') continue;
    const transaction = transactions.get(String(row.maintenance_transaction_id ?? ''));
    if (!transaction || transaction.status !== 'committed') {
      throw new AppError(400, 'A consume movement has no committed maintenance transaction.', 'consume_without_commit');
    }
  }

  const kits = new Map(snapshot.tables.kits.map((row) => [String(row.id), row]));
  const scrappedRemovals = new Set(
    snapshot.tables.removals.filter((row) => row.disposition === 'scrapped').map((row) => String(row.component_id)),
  );
  for (const component of snapshot.tables.components) {
    const kit = component.kit_id == null ? undefined : kits.get(String(component.kit_id));
    const kitStocked = !kit || kit.status === 'sealed' || kit.status === 'opened';
    if (component.status === 'scrapped' && kitStocked) {
      throw new AppError(400, 'A scrapped unit is still in stock.', 'scrapped_in_stock');
    }
    if (component.status === 'in_stock' && scrappedRemovals.has(String(component.id))) {
      throw new AppError(400, 'A scrapped unit is still in stock.', 'scrapped_in_stock');
    }
  }
  const scrapMovements = new Set(
    movements.filter((row) => row.movement_type === 'scrap' && row.stock_unit_id != null).map((row) => String(row.stock_unit_id)),
  );
  const scrapKits = new Set(
    movements.filter((row) => row.movement_type === 'scrap' && row.kit_id != null).map((row) => String(row.kit_id)),
  );
  const retiredUnits = new Set<string>();
  for (const row of snapshot.tables.audit_records) {
    if (row.action === 'stock_unit_retired' && row.entity_type === 'stock_unit' && typeof row.entity_id === 'string') {
      retiredUnits.add(row.entity_id);
    }
  }
  for (const unit of snapshot.tables.stock_units ?? []) {
    const state = String(unit.state);
    const id = String(unit.id);
    const backInStock = state === 'in_stock' || state === 'installed' || state === 'sealed' || state === 'opened';
    if (backInStock && scrapMovements.has(id)) {
      throw new AppError(400, 'A scrapped unit is still in stock.', 'scrapped_in_stock');
    }
    if ((backInStock || state === 'removed - pending disposition') && retiredUnits.has(id)) {
      throw new AppError(400, 'A retired unit is back in stock.', 'retired_in_stock');
    }
  }
  for (const [kitId, kit] of kits) {
    if (scrapKits.has(kitId) && (kit.status === 'sealed' || kit.status === 'opened')) {
      throw new AppError(400, 'A scrapped unit is still in stock.', 'scrapped_in_stock');
    }
  }

  validateReturnsAndCorrections(snapshot);

  const seenAudit = new Set<string>();
  for (const row of snapshot.tables.audit_records) {
    const id = row.id;
    if (typeof id !== 'string' || !id.trim() || seenAudit.has(id)) {
      throw new AppError(400, 'Audit history is broken or altered.', 'audit_history');
    }
    seenAudit.add(id);
    for (const key of ['action', 'entity_type', 'entity_id', 'created_at'] as const) {
      if (typeof row[key] !== 'string' || !String(row[key]).trim()) {
        throw new AppError(400, 'Audit history is broken or altered.', 'audit_history');
      }
    }
    if (!Number.isFinite(Date.parse(String(row.created_at)))) {
      throw new AppError(400, 'Audit history is broken or altered.', 'audit_history');
    }
    if (row.action === 'backup_restored') {
      let after: unknown;
      try {
        after = JSON.parse(String(row.after_json ?? ''));
      } catch {
        throw new AppError(400, 'A restore audit row is missing archive_reference.', 'archive_reference');
      }
      const reference = after && typeof after === 'object' ? (after as { archive_reference?: unknown }).archive_reference : undefined;
      if (typeof reference !== 'string' || !reference.trim()) {
        throw new AppError(400, 'A restore audit row is missing archive_reference.', 'archive_reference');
      }
    }
    for (const key of ['before_json', 'after_json'] as const) {
      const value = row[key];
      if (value === null || value === undefined) continue;
      if (typeof value !== 'string') throw new AppError(400, 'Audit history is broken or altered.', 'audit_history');
      try {
        JSON.parse(value);
      } catch {
        throw new AppError(400, 'Audit history is broken or altered.', 'audit_history');
      }
    }
  }
}

function validateReturnsAndCorrections(snapshot: Snapshot): void {
  const movements = snapshot.tables.stock_movements;
  const events = snapshot.tables.stock_events ?? [];
  const parts = new Map(snapshot.tables.parts.map((row) => [String(row.id), row]));
  const users = new Map(snapshot.tables.users.map((row) => [String(row.id), row]));
  const byId = new Map(movements.map((row) => [String(row.id), row]));
  const returnedAgainst = new Map<string, number>();
  const returnCountByConsume = new Map<string, number>();
  const returnCountByEvent = new Map<string, number>();
  const correctionsByKit = new Map<string, number>();

  for (const row of movements) {
    if (row.movement_type === 'return') {
      const relatedId = row.related_movement_id == null ? '' : String(row.related_movement_id);
      const consume = byId.get(relatedId);
      const part = parts.get(String(row.part_id));
      if (!consume || consume.movement_type !== 'consume' || !relatedId) {
        throw new AppError(400, 'A return has no consume reference.', 'return_reference');
      }
      if (row.kit_id != null || part?.kit_kind === 'sealed_stud_set' || consume.kit_id != null) {
        throw new AppError(400, 'A return of a sealed kit is invalid.', 'sealed_kit_return');
      }
      const quantity = Number(row.quantity_delta);
      if (!Number.isFinite(quantity) || quantity <= 0) {
        throw new AppError(400, 'A return quantity must be positive.', 'over_return');
      }
      const serialized = row.stock_unit_id != null || consume.stock_unit_id != null;
      if (serialized) {
        if (String(row.stock_unit_id ?? '') !== String(consume.stock_unit_id ?? '')) {
          throw new AppError(400, 'A serialized return is outside its cycle.', 'cycle_mismatch');
        }
        const eventId = row.related_stock_event_id == null ? '' : String(row.related_stock_event_id);
        const removal = events.find((event) => String(event.id) === eventId);
        if (!removal || removal.event_kind !== 'removal' || String(removal.stock_unit_id ?? '') !== String(row.stock_unit_id)) {
          throw new AppError(400, 'A serialized return is outside its cycle.', 'cycle_mismatch');
        }
        if (String(removal.related_movement_id ?? '') !== relatedId) {
          throw new AppError(400, 'A serialized return is outside its cycle.', 'cycle_mismatch');
        }
        returnCountByConsume.set(relatedId, (returnCountByConsume.get(relatedId) ?? 0) + 1);
        returnCountByEvent.set(eventId, (returnCountByEvent.get(eventId) ?? 0) + 1);
        if (returnCountByConsume.get(relatedId)! > 1 || returnCountByEvent.get(eventId)! > 1) {
          throw new AppError(400, 'A serialized cycle was returned more than once.', 'double_return');
        }
      }
      returnedAgainst.set(relatedId, (returnedAgainst.get(relatedId) ?? 0) + quantity);
      const taken = -Number(consume.quantity_delta);
      if (returnedAgainst.get(relatedId)! > taken) {
        throw new AppError(400, 'A return is greater than the consume it reverses.', 'over_return');
      }
    }
    if (row.reason_code === 'consume_correction') {
      const part = parts.get(String(row.part_id));
      const actor = users.get(String(row.actor_user_id));
      const relatedId = row.related_movement_id == null ? '' : String(row.related_movement_id);
      const consume = byId.get(relatedId);
      const kitId = row.kit_id == null ? '' : String(row.kit_id);
      const reason = typeof row.reason_text === 'string' ? row.reason_text.trim() : '';
      const quantity = Number(row.quantity_delta);
      const install = events.some((event) => String(event.kit_id ?? '') === kitId && event.event_kind === 'installation');
      const componentInstall = snapshot.tables.installations.some((installation) => {
        const component = snapshot.tables.components.find((item) => String(item.id) === String(installation.component_id));
        return component != null && String(component.kit_id ?? '') === kitId;
      });
      if (
        row.movement_type !== 'adjust'
        || !relatedId
        || !consume
        || consume.movement_type !== 'consume'
        || String(consume.kit_id ?? '') !== kitId
        || !kitId
        || !reason
        || actor?.role !== 'administrator'
        || part?.kit_kind !== 'sealed_stud_set'
        || row.related_stock_event_id != null
        || !Number.isFinite(quantity)
        || quantity !== -Number(consume.quantity_delta)
        || install
        || componentInstall
      ) {
        throw new AppError(400, 'A consume correction is invalid.', 'consume_correction');
      }
      correctionsByKit.set(kitId, (correctionsByKit.get(kitId) ?? 0) + 1);
      if (correctionsByKit.get(kitId)! > 1) {
        throw new AppError(400, 'A kit has more than one consume correction.', 'consume_correction');
      }
    }
  }
}

function insertRow(db: Store, table: string, row: Record<string, unknown>): void {
  assertTableName(table);
  const keys = Object.keys(row);
  if (keys.length === 0) return;
  const columns = keys.map((key) => `"${key.replaceAll('"', '')}"`).join(', ');
  const placeholders = keys.map(() => '?').join(', ');
  db.run(`INSERT INTO ${table} (${columns}) VALUES (${placeholders})`, [...keys.map((key) => row[key])]);
}

export function assertIntegrity(db: Store): void {
  const foreignKeys = db.many('PRAGMA foreign_key_check');
  if (foreignKeys.length > 0) {
    throw new AppError(400, 'Restore failed foreign-key checks and was rolled back.', 'backup_integrity');
  }
  const negative = many<{ part_id: string }>(
    db,
    `SELECT part_id
     FROM stock_movements
     GROUP BY part_id
     HAVING SUM(quantity_delta) < 0`,
  );
  if (negative.length > 0) {
    throw new AppError(400, 'Restore would leave negative stock and was rolled back.', 'backup_integrity');
  }
  const badConsume = one(
    db,
    `SELECT m.id AS id
     FROM stock_movements m
     LEFT JOIN maintenance_transactions t ON t.id = m.maintenance_transaction_id
     WHERE m.movement_type = 'consume' AND (t.id IS NULL OR t.status != 'committed')`,
  );
  if (badConsume) {
    throw new AppError(400, 'Restore contains a stock consumption without a committed transaction.', 'backup_integrity');
  }
  const badBaseline = one(
    db,
    `SELECT b.id AS id
     FROM service_baselines b
     LEFT JOIN maintenance_transactions t ON t.id = b.established_by_transaction_id
     WHERE t.id IS NULL OR t.status != 'committed'`,
  );
  if (badBaseline) {
    throw new AppError(400, 'Restore contains a service baseline without a committed transaction.', 'backup_integrity');
  }
  const mixed = one(
    db,
    `SELECT c.id AS id
     FROM components c
     JOIN kits k ON k.id = c.kit_id
     WHERE c.part_id != k.part_id`,
  );
  if (mixed) throw new AppError(400, 'Restore mixes a component into the wrong sealed set.', 'backup_integrity');
  const overfull = one(
    db,
    `SELECT k.id AS id
     FROM kits k
     JOIN parts p ON p.id = k.part_id
     JOIN components c ON c.kit_id = k.id
     WHERE p.sealed_set_size IS NOT NULL
     GROUP BY k.id
     HAVING COUNT(c.id) > p.sealed_set_size`,
  );
  if (overfull) throw new AppError(400, 'Restore overfills a sealed set.', 'backup_integrity');
  const studPiece = one(
    db,
    `SELECT c.id AS id
     FROM components c
     JOIN parts p ON p.id = c.part_id
     WHERE p.kit_kind = 'sealed_stud_set'`,
  );
  if (studPiece) throw new AppError(400, 'Restore contains a per-stud row for a sealed bag.', 'backup_integrity');
  const consumed = one(
    db,
    `SELECT k.id AS id
     FROM kits k
     LEFT JOIN maintenance_transactions t ON t.id = k.consumed_by_transaction_id
     WHERE k.status = 'consumed' AND (t.id IS NULL OR t.status != 'committed')`,
  );
  if (consumed) {
    throw new AppError(400, 'Restore marks a kit consumed without a committed transaction.', 'backup_integrity');
  }
  const activeIllustrative = one(
    db,
    `SELECT id FROM maintenance_rules WHERE illustrative_draft = 1 AND rule_status != 'draft'`,
  );
  if (activeIllustrative) {
    throw new AppError(400, 'Restore contains an illustrative draft marked as an active rule.', 'backup_integrity');
  }
}

function v8SchemaFiles(): { schema: string; triggers: string } {
  return {
    schema: fs.readFileSync(new URL('./schema-v8.sql', import.meta.url), 'utf8'),
    triggers: fs.readFileSync(new URL('./triggers-v8.sql', import.meta.url), 'utf8'),
  };
}

function createEmptyV8(dbPath: string): Store {
  const db = openSqlite(dbPath);
  const files = v8SchemaFiles();
  db.exec(files.schema);
  db.exec(files.triggers);
  db.exec('PRAGMA user_version = 8');
  return db;
}

const V8_INSERT_ORDER = INSERT_ORDER.filter((name) => !(V9_AND_V10_TABLES as readonly string[]).includes(name));
const V9_INSERT_ORDER = INSERT_ORDER.filter((name) => !(MEASUREMENT_TABLES as readonly string[]).includes(name));

function createEmptyV9(dbPath: string): Store {
  const db = openSqlite(dbPath);
  db.exec(fs.readFileSync(new URL('./schema-v9.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('./triggers.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('./triggers-v9.sql', import.meta.url), 'utf8'));
  db.exec('PRAGMA user_version = 9');
  return db;
}

function restoreV9Snapshot(
  db: Store,
  snapshot: Snapshot,
  actor: { actorUserId: string | null; note: string; archivePath?: string | null; failAudit?: boolean },
): void {
  const archiveReference = actor.archivePath?.trim() ? actor.archivePath.trim() : 'none - store was empty';
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    withTransaction(db, () => {
      dropTriggers(db);
      for (const name of [...V9_INSERT_ORDER].reverse()) db.exec(`DELETE FROM ${name}`);
      for (const name of V9_INSERT_ORDER) {
        for (const row of snapshot.tables[name] ?? []) insertRow(db, name, row);
      }
      db.exec(fs.readFileSync(new URL('./triggers.sql', import.meta.url), 'utf8'));
      db.exec(fs.readFileSync(new URL('./triggers-v9.sql', import.meta.url), 'utf8'));
      db.exec('PRAGMA user_version = 9');
      const actorPresent = actor.actorUserId ? one(db, 'SELECT id FROM users WHERE id = ?', [actor.actorUserId]) : undefined;
      audit(db, {
        actorUserId: actorPresent ? actor.actorUserId : null,
        action: 'backup_restored',
        entityType: 'database',
        entityId: 'schema',
        after: {
          schemaVersion: snapshot.schemaVersion,
          note: actor.note,
          restoringActorId: actor.actorUserId,
          archivePath: actor.archivePath ?? null,
          archive_reference: archiveReference,
        },
      });
      if (actor.failAudit) throw new AppError(500, 'Restore audit failed.', 'backup');
      assertIntegrity(db);
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

function restoreV8Snapshot(
  db: Store,
  snapshot: Snapshot,
  actor: { actorUserId: string | null; note: string; archivePath?: string | null; failAudit?: boolean },
): void {
  const archiveReference = actor.archivePath?.trim() ? actor.archivePath.trim() : 'none - store was empty';
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    withTransaction(db, () => {
      dropTriggers(db);
      for (const name of [...V8_INSERT_ORDER].reverse()) db.exec(`DELETE FROM ${name}`);
      for (const name of V8_INSERT_ORDER) {
        for (const row of snapshot.tables[name] ?? []) insertRow(db, name, row);
      }
      db.exec(v8SchemaFiles().triggers);
      db.exec('PRAGMA user_version = 8');
      const actorPresent = actor.actorUserId ? one(db, 'SELECT id FROM users WHERE id = ?', [actor.actorUserId]) : undefined;
      audit(db, {
        actorUserId: actorPresent ? actor.actorUserId : null,
        action: 'backup_restored',
        entityType: 'database',
        entityId: 'schema',
        after: {
          schemaVersion: snapshot.schemaVersion,
          note: actor.note,
          restoringActorId: actor.actorUserId,
          archivePath: actor.archivePath ?? null,
          archive_reference: archiveReference,
        },
      });
      if (actor.failAudit) throw new AppError(500, 'Restore audit failed.', 'backup');
      assertIntegrity(db);
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

export type DisasterFailAt = 'pre_snapshot' | 'archive' | 'fresh_store' | 'restore' | 'audit';

/**
 * Command-line disaster recovery. The API never calls this.
 * A failure at any step puts the original database file back at dbPath.
 * A successful restore leaves the archived file in place.
 */
export function disasterRestore(
  dbPath: string,
  snapshot: Snapshot,
  options: { failAt?: DisasterFailAt } = {},
): { archivePath: string; preRestorePath: string } {
  if (dbPath === ':memory:') {
    throw new AppError(400, 'Disaster recovery needs a database file so the current file can be archived.', 'backup');
  }
  validateSnapshot(snapshot);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const directory = path.dirname(dbPath);
  const preDir = path.join(directory, 'pre-restore');
  const archiveDir = path.join(directory, 'archive');
  const preRestorePath = path.join(preDir, `${stamp}.json`);
  const archivePath = path.join(archiveDir, `${stamp}.sqlite`);

  if (options.failAt === 'pre_snapshot') {
    throw new AppError(500, 'Pre-restore snapshot was not written.', 'backup');
  }
  fs.mkdirSync(preDir, { recursive: true });
  const live = fs.existsSync(dbPath) ? openReadOnly(dbPath) : openDatabase(dbPath);
  let exported: Snapshot;
  try {
    exported = exportSnapshot(live);
  } finally {
    live.close();
  }
  fs.writeFileSync(preRestorePath, `${JSON.stringify(exported, null, 2)}\n`);

  if (options.failAt === 'archive') {
    throw new AppError(500, 'The current database was not archived.', 'backup');
  }
  fs.mkdirSync(archiveDir, { recursive: true });
  moveSqliteFamily(dbPath, archivePath);

  try {
    if (options.failAt === 'fresh_store') {
      throw new AppError(500, 'A fresh store was not opened.', 'backup');
    }
    if (snapshot.schemaVersion === '8' || snapshot.schemaVersion === '9') {
      const fresh = snapshot.schemaVersion === '8' ? createEmptyV8(dbPath) : createEmptyV9(dbPath);
      const restoreOlder = snapshot.schemaVersion === '8' ? restoreV8Snapshot : restoreV9Snapshot;
      try {
        if (options.failAt === 'restore') {
          throw new AppError(500, 'Restore into the fresh store failed.', 'backup');
        }
        restoreOlder(fresh, snapshot, {
          actorUserId: null,
          note: 'CLI disaster restore',
          archivePath,
          failAudit: options.failAt === 'audit',
        });
      } finally {
        fresh.close();
      }
    } else {
      const fresh = openDatabase(dbPath);
      try {
        if (options.failAt === 'restore') {
          throw new AppError(500, 'Restore into the fresh store failed.', 'backup');
        }
        restoreSnapshot(fresh, snapshot, {
          actorUserId: null,
          note: 'CLI disaster restore',
          archivePath,
          failAudit: options.failAt === 'audit',
        });
      } finally {
        fresh.close();
      }
    }
  } catch (error) {
    putSqliteFamilyBack(archivePath, dbPath);
    throw error;
  }
  return { archivePath, preRestorePath };
}

function moveSqliteFamily(from: string, to: string): void {
  if (!fs.existsSync(from)) throw new AppError(500, 'The current database file is missing.', 'backup');
  fs.renameSync(from, to);
  for (const suffix of ['-wal', '-shm']) {
    const side = `${from}${suffix}`;
    if (fs.existsSync(side)) fs.renameSync(side, `${to}${suffix}`);
  }
}

function putSqliteFamilyBack(archivePath: string, dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    const fresh = `${dbPath}${suffix}`;
    if (fs.existsSync(fresh)) fs.rmSync(fresh, { force: true });
  }
  if (!fs.existsSync(archivePath)) {
    throw new AppError(500, 'The archived database is missing, so the original file could not be put back.', 'backup');
  }
  fs.renameSync(archivePath, dbPath);
  for (const suffix of ['-wal', '-shm']) {
    const side = `${archivePath}${suffix}`;
    if (fs.existsSync(side)) fs.renameSync(side, `${dbPath}${suffix}`);
  }
}
