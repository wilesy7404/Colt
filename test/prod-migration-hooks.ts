import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as db from '../src/db.ts';
import { migrate, openUnmigrated, readSchemaVersion, setMigrationHooksForTest } from '../src/db.ts';

if (process.env.NODE_ENV === 'test') {
  console.error('production hook check was started with NODE_ENV=test');
  process.exit(2);
}

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'colt-prod-hooks-'));
const dbPath = path.join(directory, 'maint.sqlite');
const database = openUnmigrated(dbPath);
database.exec('PRAGMA journal_mode = DELETE');
database.exec(fs.readFileSync(new URL('../src/schema-v8.sql', import.meta.url), 'utf8'));
database.exec(fs.readFileSync(new URL('../src/triggers-v8.sql', import.meta.url), 'utf8'));
database.exec('PRAGMA user_version = 8');
const now = '2020-01-01T00:00:00.000Z';
database.run(
  `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
   VALUES ('SAMPLE-prod-user', 'sample-prod', 'SAMPLE', 'administrator', 'hash', 1, ?, ?)`,
  [now, now],
);
database.run(
  `INSERT INTO vehicles (id, name, notes, created_at, updated_at) VALUES ('SAMPLE-prod-car', 'SAMPLE', '', ?, ?)`,
  [now, now],
);

const exported = db as { migrationHooks?: { failAt?: string } };
if (exported.migrationHooks) {
  try {
    exported.migrationHooks.failAt = 'during_v9';
  } catch {
    // A frozen export cannot be armed. That is a valid production guard.
  }
}
setMigrationHooksForTest({ failAt: 'during_v9' });

try {
  migrate(database);
} catch (error) {
  const message = error instanceof Error ? error.message : 'migration failed';
  console.error(message);
  process.exit(1);
}

const version = readSchemaVersion(database);
const userVersion = (database.one('PRAGMA user_version') as { user_version: number }).user_version;
const nodes = database.one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vehicle_nodes'");
database.close();
if (version !== '10' || userVersion !== 10 || !nodes) {
  console.error(`production migrate stamped ${version ?? 'missing'} / user_version ${userVersion}`);
  process.exit(1);
}
console.log('production migrate ignored test hooks');
