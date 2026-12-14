import type { Store } from './db.ts';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { audit } from './audit.ts';
import { SCHEMA_VERSION, createTriggers, dropTriggers, many, one, openDatabase, withTransaction } from './db.ts';
import { AppError } from './errors.ts';

export const BACKUP_TABLES = [
  'schema_meta',
  'vehicles',
  'users',
  'auth_sessions',
  'component_categories',
  'parts',
  'events',
  'maintenance_rules',
  'maintenance_transactions',
  'kits',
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

const INSERT_ORDER: (typeof BACKUP_TABLES)[number][] = [
  'vehicles',
  'users',
  'component_categories',
  'spec_values',
  'parts',
  'events',
  'maintenance_rules',
  'maintenance_transactions',
  'kits',
  'auth_sessions',
  'stock_movements',
  'components',
  'sessions',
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
  const tables: Snapshot['tables'] = {};
  for (const name of BACKUP_TABLES) {
    assertTableName(name);
    tables[name] = many<Record<string, unknown>>(db, `SELECT * FROM ${name}`);
  }
  return {
    format: 'race-team-maintenance-backup',
    schemaVersion: SCHEMA_VERSION,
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
  if (snapshot.schemaVersion !== SCHEMA_VERSION) {
    throw new AppError(400, `Backup schema ${snapshot.schemaVersion} does not match schema ${SCHEMA_VERSION}.`, 'backup');
  }
  if (!snapshot.tables || typeof snapshot.tables !== 'object') {
    throw new AppError(400, 'Backup is missing tables.', 'backup');
  }
  for (const name of BACKUP_TABLES) {
    if (!Array.isArray(snapshot.tables[name])) {
      throw new AppError(400, `Backup is missing table ${name}.`, 'backup');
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
    const scrapped = component.status === 'scrapped';
    const stillStocked = component.status === 'in_stock' || !kit || kit.status !== 'consumed';
    if (scrapped && stillStocked) {
      throw new AppError(400, 'A scrapped unit is still in stock.', 'scrapped_in_stock');
    }
    if (component.status === 'in_stock' && scrappedRemovals.has(String(component.id))) {
      throw new AppError(400, 'A scrapped unit is still in stock.', 'scrapped_in_stock');
    }
  }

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
  const loose = one(
    db,
    `SELECT c.id AS id
     FROM components c
     JOIN parts p ON p.id = c.part_id
     WHERE p.sealed_set_size IS NOT NULL AND c.kit_id IS NULL`,
  );
  if (loose) throw new AppError(400, 'Restore contains a loose component for a sealed-set part.', 'backup_integrity');
  const openedCount = one(
    db,
    `SELECT k.id AS id
     FROM kits k
     JOIN parts p ON p.id = k.part_id
     LEFT JOIN components c ON c.kit_id = k.id
     WHERE p.kit_kind = 'sealed_stud_set' AND k.status != 'sealed'
     GROUP BY k.id
     HAVING COUNT(c.id) != 5`,
  );
  if (openedCount) {
    throw new AppError(400, 'Restore has an opened stud set that does not contain exactly five studs.', 'backup_integrity');
  }
  const sealedCount = one(
    db,
    `SELECT k.id AS id
     FROM kits k
     JOIN parts p ON p.id = k.part_id
     LEFT JOIN components c ON c.kit_id = k.id
     WHERE p.kit_kind = 'sealed_stud_set' AND k.status = 'sealed'
     GROUP BY k.id
     HAVING COUNT(c.id) != 0`,
  );
  if (sealedCount) {
    throw new AppError(400, 'Restore has a sealed stud set that already contains loose studs.', 'backup_integrity');
  }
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
  const live = openDatabase(dbPath);
  let exported: Snapshot;
  try {
    live.exec('PRAGMA wal_checkpoint(TRUNCATE)');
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
