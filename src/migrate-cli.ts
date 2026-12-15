import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { migrationBlockers } from './component-tree-migrate.ts';
import { migrate, openReadOnly, readSchemaVersion, SchemaOptInRequired, type Store } from './db.ts';
import { openSqlite } from './data/sqlite-store.ts';

function main(): void {
  const dbPath = process.env.DB_PATH ?? path.join(process.cwd(), 'data', 'maintenance.sqlite');
  const dryRun = process.argv.includes('--dry-run');
  try {
    if (dryRun) process.exit(runDryRun(dbPath));
    if (fs.existsSync(dbPath)) {
      const probe = openReadOnly(dbPath);
      let version: string | undefined;
      try {
        version = readSchemaVersion(probe);
      } finally {
        probe.close();
      }
      if (version === '10') {
        console.log('This database is already schema version 10. Nothing was changed.');
        return;
      }
    }
    const copyPath = migrateFile(dbPath);
    console.log(`Copied the database to ${copyPath}`);
    console.log('Migrated the database to schema version 10.');
  } catch (error) {
    const message = error instanceof SchemaOptInRequired || error instanceof Error ? error.message : 'Migration failed.';
    console.error(message);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

export function runDryRun(file: string): number {
  if (!fs.existsSync(file)) {
    console.error(`Database file was not found at ${file}. Nothing was created.`);
    return 1;
  }
  const db = openReadOnly(file);
  let version: string | undefined;
  try {
    version = readSchemaVersion(db);
    if (version === '10') {
      console.log('This database is already schema version 10. Nothing was changed.');
      return 0;
    }
    if (version !== '8' && version !== '9') {
      console.error(`This database is schema version ${version ?? 'missing'}. Dry-run only reads a version 8 or version 9 file. Nothing was changed.`);
      return 1;
    }
    if (version === '8') {
      const problems = migrationBlockers(db);
      if (problems.length > 0) {
        console.error('Dry-run: version 9 would abort. Nothing was changed.');
        for (const problem of problems) console.error(`- ${problem}`);
        return 1;
      }
    }
  } finally {
    db.close();
  }
  const foreignKeys = foreignKeysAfterUpgradeCopy(file);
  if (foreignKeys) {
    console.error(`Dry-run: the upgrade would fail foreign_key_check. Nothing was changed. ${foreignKeys}`);
    return 1;
  }
  if (version === '9') {
    console.log('Dry-run: version 10 would apply. Measurement readings and limits would be added. No wear limits are seeded. Nothing was changed.');
  } else {
    console.log('Dry-run: version 9 would apply, then version 10 would add measurement readings and limits. No wear limits are seeded. No active installation is outside the position map, and the spec chain is a single line per key.');
  }
  return 0;
}

function foreignKeysAfterUpgradeCopy(file: string): string | null {
  const dest = path.join(os.tmpdir(), `colt-dry-run-${process.pid}-${Date.now()}-${path.basename(file)}`);
  fs.copyFileSync(file, dest);
  fs.chmodSync(dest, 0o600);
  const copy = openSqlite(dest);
  try {
    copy.exec('PRAGMA foreign_keys = ON');
    migrate(copy);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : 'The upgrade copy failed.';
  } finally {
    copy.close();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dest}${suffix}`, { force: true });
  }
}

export type CopyHooks = {
  copyFile?: (from: string, to: string) => void;
  afterHashMatched?: (dest: string) => void;
};

export function migrateFile(file: string, hooks?: ((from: string, to: string) => void) | CopyHooks): string {
  const copyPath = copyDatabaseBeforeMigrate(file, hooks);
  const db = openSqlite(file);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db);
  } finally {
    db.close();
  }
  return copyPath;
}

export function logicalContentDigest(db: Store): string {
  const userVersion = db.one<{ user_version: number }>('PRAGMA user_version')?.user_version ?? null;
  const tables = db.many<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  const payload = tables.map((table) => ({
    name: table.name,
    rows: db.many(`SELECT * FROM ${quoteIdent(table.name)} ORDER BY rowid`),
  }));
  return createHash('sha256').update(JSON.stringify({ userVersion, payload })).digest('hex');
}

function assertWriteLockAvailable(file: string): void {
  const probe = openSqlite(file);
  try {
    probe.exec('PRAGMA busy_timeout = 0');
    probe.exec('BEGIN IMMEDIATE');
    probe.exec('ROLLBACK');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/locked|busy/i.test(message)) {
      throw new Error(
        'Stop the server before migrating. A write lock is held, so the upgrade was not applied. Nothing was changed.',
      );
    }
    throw error;
  } finally {
    probe.close();
  }
}

export function copyDatabaseBeforeMigrate(file: string, hooks?: ((from: string, to: string) => void) | CopyHooks): string {
  if (!fs.existsSync(file)) throw new Error(`Database file was not found at ${file}. Nothing was created.`);
  assertWriteLockAvailable(file);
  const copyFile = typeof hooks === 'function' ? hooks : hooks?.copyFile ?? fs.copyFileSync;
  const afterHashMatched = typeof hooks === 'function' ? undefined : hooks?.afterHashMatched;
  const checkpoint = openSqlite(file);
  let sourceDigest: string;
  try {
    checkpoint.exec('PRAGMA busy_timeout = 5000');
    checkpoint.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    sourceDigest = logicalContentDigest(checkpoint);
  } finally {
    checkpoint.close();
  }
  const backupDir = path.join(path.dirname(file), 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(backupDir, `${path.basename(file, path.extname(file))}-${stamp}${path.extname(file) || '.sqlite'}`);
  try {
    copyFile(file, dest);
  } catch (error) {
    removeDatabaseCopy(dest);
    const message = error instanceof Error ? error.message : 'The database copy failed.';
    throw new Error(`The database was not copied, so the upgrade was not applied. Nothing was changed in ${file}. ${message}`);
  }
  const sourceStat = fs.statSync(file);
  const copyStat = fs.statSync(dest);
  const sourceHash = sha256(file);
  const copyHash = sha256(dest);
  if (sourceStat.size !== copyStat.size || sourceHash !== copyHash) {
    removeDatabaseCopy(dest);
    throw new Error(`The database copy does not match ${file}, so the upgrade was not applied. Nothing was changed in the original.`);
  }
  let check: Store | undefined;
  try {
    afterHashMatched?.(dest);
    check = openReadOnly(dest);
    const integrityRows = check.many<{ integrity_check: string }>('PRAGMA integrity_check');
    const integrity = integrityRows.map((row) => row.integrity_check).join('\n');
    if (integrity !== 'ok') {
      throw new Error(`integrity_check on the copy failed: ${integrity || 'missing'}`);
    }
    if (logicalContentDigest(check) !== sourceDigest) {
      throw new Error(`The database copy does not contain the checkpointed logical content of ${file}.`);
    }
  } catch (error) {
    check?.close();
    check = undefined;
    removeDatabaseCopy(dest);
    const message = error instanceof Error ? error.message : 'integrity_check failed';
    throw new Error(`The database copy failed its check, so the upgrade was not applied. Nothing was changed in ${file}. ${message}`);
  } finally {
    check?.close();
  }
  removeEmptySidecars(dest);
  return dest;
}

function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Unexpected table ${name}.`);
  return `"${name}"`;
}

function removeDatabaseCopy(dest: string): void {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dest}${suffix}`, { force: true });
}

function removeEmptySidecars(dest: string): void {
  const wal = `${dest}-wal`;
  const shm = `${dest}-shm`;
  const walEmpty = !fs.existsSync(wal) || fs.statSync(wal).size === 0;
  if (fs.existsSync(wal) && fs.statSync(wal).size === 0) fs.rmSync(wal);
  if (walEmpty && fs.existsSync(shm)) fs.rmSync(shm);
}

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
