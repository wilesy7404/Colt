import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { migrationBlockers } from './component-tree-migrate.ts';
import { migrate, openReadOnly, readSchemaVersion, SchemaOptInRequired } from './db.ts';
import { openSqlite } from './data/sqlite-store.ts';

function main(): void {
  const dbPath = process.env.DB_PATH ?? path.join(process.cwd(), 'data', 'maintenance.sqlite');
  const dryRun = process.argv.includes('--dry-run');
  try {
    if (dryRun) process.exit(runDryRun(dbPath));
    const copyPath = copyDatabaseBeforeMigrate(dbPath);
    console.log(`Copied the database to ${copyPath}`);
    const db = openSqlite(dbPath);
    try {
      db.exec('PRAGMA foreign_keys = ON');
      migrate(db);
    } finally {
      db.close();
    }
    console.log('Migrated the database to schema version 9.');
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
  try {
    const version = readSchemaVersion(db);
    if (version === '9') {
      console.log('This database is already schema version 9. Nothing was changed.');
      return 0;
    }
    if (version !== '8') {
      console.error(`This database is schema version ${version ?? 'missing'}. Dry-run only reads a version 8 file. Nothing was changed.`);
      return 1;
    }
    const problems = migrationBlockers(db);
    if (problems.length === 0) {
      console.log('Dry-run: version 9 would apply. No active installation is outside the position map, and the spec chain is a single line per key.');
      return 0;
    }
    console.error('Dry-run: version 9 would abort. Nothing was changed.');
    for (const problem of problems) console.error(`- ${problem}`);
    return 1;
  } finally {
    db.close();
  }
}

export function copyDatabaseBeforeMigrate(file: string, copyFile: (from: string, to: string) => void = fs.copyFileSync): string {
  if (!fs.existsSync(file)) throw new Error(`Database file was not found at ${file}. Nothing was created.`);
  const checkpoint = openSqlite(file);
  try {
    checkpoint.exec('PRAGMA wal_checkpoint(TRUNCATE)');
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
    if (fs.existsSync(dest)) fs.rmSync(dest, { force: true });
    const message = error instanceof Error ? error.message : 'The database copy failed.';
    throw new Error(`The database was not copied, so version 9 was not applied. Nothing was changed in ${file}. ${message}`);
  }
  const sourceStat = fs.statSync(file);
  const copyStat = fs.statSync(dest);
  const sourceHash = sha256(file);
  const copyHash = sha256(dest);
  if (sourceStat.size !== copyStat.size || sourceHash !== copyHash) {
    fs.rmSync(dest, { force: true });
    throw new Error(`The database copy does not match ${file}, so version 9 was not applied. Nothing was changed in the original.`);
  }
  const check = openSqlite(dest);
  try {
    const integrity = check.one<{ integrity_check: string }>('PRAGMA integrity_check');
    if (integrity?.integrity_check !== 'ok') {
      throw new Error(`integrity_check on the copy failed: ${integrity?.integrity_check ?? 'missing'}`);
    }
  } catch (error) {
    fs.rmSync(dest, { force: true });
    const message = error instanceof Error ? error.message : 'integrity_check failed';
    throw new Error(`The database copy failed its check, so version 9 was not applied. Nothing was changed in ${file}. ${message}`);
  } finally {
    check.close();
  }
  return dest;
}

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
