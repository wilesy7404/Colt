import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checksumTables, exportSnapshot, restoreSnapshot } from '../src/backup.ts';
import { exportDatabaseFile } from '../src/backup-cli.ts';
import { nodeIdFor } from '../src/component-tree-migrate.ts';
import { openSqlite, setSqliteCloseObserverForTest, setSqliteOpenObserverForTest } from '../src/data/sqlite-store.ts';
import {
  migrate,
  openDatabase,
  openReadOnly,
  openUnmigrated,
  readSchemaVersion,
  SchemaOptInRequired,
  type Store,
} from '../src/db.ts';
import {
  copyDatabaseBeforeMigrate,
  logicalContentDigest,
  migrateFile,
  runDryRun,
} from '../src/migrate-cli.ts';
import { seedUsersAndVehicle } from '../src/auth.ts';
import { seedComponentCategories } from '../src/categories.ts';
import { seedProvenance } from '../src/provenance.ts';
import { api, login, withServer } from './helpers.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function v8File(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'colt-safety-'));
  const dbPath = path.join(directory, 'maint.sqlite');
  const db = openUnmigrated(dbPath);
  db.exec('PRAGMA journal_mode = DELETE');
  db.exec(fs.readFileSync(new URL('../src/schema-v8.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('../src/triggers-v8.sql', import.meta.url), 'utf8'));
  db.exec('PRAGMA user_version = 8');
  seedUsersAndVehicle(db);
  seedComponentCategories(db);
  seedProvenance(db);
  db.close();
  return dbPath;
}

function versionOf(file: string): { schema: string | undefined; userVersion: number } {
  const db = openReadOnly(file);
  try {
    return {
      schema: readSchemaVersion(db),
      userVersion: (db.one('PRAGMA user_version') as { user_version: number }).user_version,
    };
  } finally {
    db.close();
  }
}

function runCli(script: string, args: string[], env: NodeJS.ProcessEnv, input?: string) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    input,
    encoding: 'utf8',
    timeout: 20000,
  });
}

function assertCleanRefusal(result: ReturnType<typeof runCli>, dbPath: string): void {
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /Stop the server before migrating/);
  assert.match(result.stderr, /schema version 8/);
  assert.match(result.stderr, /schema version 10/);
  assert.match(result.stderr, /category_id 'engine-oil' when that category row exists/);
  assert.equal(result.stderr.includes('    at '), false, result.stderr);
  assert.equal(versionOf(dbPath).schema, '8');
  assert.equal(versionOf(dbPath).userVersion, 8);
}

describe('v9 migration safety', { concurrency: 1 }, () => {
  test('the migrate CLI checkpoints, copies, and matches the pre-migrate bytes', () => {
    const dbPath = v8File();
    const before = sha256(dbPath);
    const source = openReadOnly(dbPath);
    let digest: string;
    try {
      digest = logicalContentDigest(source);
      assert.equal(readSchemaVersion(source), '8');
    } finally {
      source.close();
    }
    const result = runCli('src/migrate-cli.ts', [], { DB_PATH: dbPath });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Migrated the database to schema version 10/);
    const backupDir = path.join(path.dirname(dbPath), 'backups');
    const names = fs.readdirSync(backupDir);
    assert.equal(names.length, 1);
    const backupPath = path.join(backupDir, names[0]);
    assert.equal(sha256(backupPath), before);
    const backup = openReadOnly(backupPath);
    try {
      assert.equal(logicalContentDigest(backup), digest);
      assert.equal(readSchemaVersion(backup), '8');
      assert.equal((backup.one(`SELECT username FROM users WHERE username = 'admin'`) as { username: string }).username, 'admin');
    } finally {
      backup.close();
    }
    assert.equal(versionOf(dbPath).schema, '10');
    assert.equal(versionOf(dbPath).userVersion, 10);
  });

  test('a backup keeps committed rows that are still only in the wal', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'colt-wal-'));
    const dbPath = path.join(directory, 'maint.sqlite');
    const writer = openSqlite(dbPath);
    try {
      writer.exec('PRAGMA journal_mode = WAL');
      writer.exec('PRAGMA wal_autocheckpoint = 0');
      writer.exec(fs.readFileSync(new URL('../src/schema-v8.sql', import.meta.url), 'utf8'));
      writer.exec(fs.readFileSync(new URL('../src/triggers-v8.sql', import.meta.url), 'utf8'));
      writer.exec('PRAGMA user_version = 8');
      const now = '2020-01-01T00:00:00.000Z';
      writer.run(
        `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
         VALUES ('SAMPLE-wal-user', 'sample-wal', 'SAMPLE', 'administrator', 'hash', 1, ?, ?)`,
        [now, now],
      );
      writer.run(
        `INSERT INTO vehicles (id, name, notes, created_at, updated_at) VALUES ('SAMPLE-wal', 'SAMPLE wal', '', ?, ?)`,
        [now, now],
      );
      const walPath = `${dbPath}-wal`;
      assert.ok(fs.existsSync(walPath) && fs.statSync(walPath).size > 0);
      const stalePath = path.join(directory, 'stale.sqlite');
      fs.copyFileSync(dbPath, stalePath);
      assert.equal(staleHasWalRow(stalePath), false);
      const copyPath = copyDatabaseBeforeMigrate(dbPath);
      assert.equal(fs.existsSync(`${copyPath}-wal`), false);
      assert.equal(fs.existsSync(`${copyPath}-shm`), false);
      const backup = openReadOnly(copyPath);
      try {
        assert.equal((backup.one(`SELECT id FROM vehicles WHERE id = 'SAMPLE-wal'`) as { id: string }).id, 'SAMPLE-wal');
        assert.equal((backup.one(`SELECT id FROM users WHERE id = 'SAMPLE-wal-user'`) as { id: string }).id, 'SAMPLE-wal-user');
        assert.equal(readSchemaVersion(backup), '8');
        assert.equal((backup.one('PRAGMA user_version') as { user_version: number }).user_version, 8);
      } finally {
        backup.close();
      }
    } finally {
      writer.close();
    }
  });

  test('a mismatched copy is refused and the source stays version 8', () => {
    const dbPath = v8File();
    const before = sha256(dbPath);
    assert.throws(
      () =>
        migrateFile(dbPath, {
          copyFile(from, to) {
            const bytes = fs.readFileSync(from);
            bytes[24] ^= 0xff;
            fs.writeFileSync(to, bytes);
          },
        }),
      /does not match/,
    );
    assert.equal(sha256(dbPath), before);
    assert.equal(versionOf(dbPath).schema, '8');
    assert.equal(fs.readdirSync(path.join(path.dirname(dbPath), 'backups')).length, 0);
  });

  test('a corrupt copy fails integrity_check and leaves no backup fragments', () => {
    const dbPath = v8File();
    const before = sha256(dbPath);
    assert.throws(
      () =>
        migrateFile(dbPath, {
          afterHashMatched(dest) {
            const bytes = fs.readFileSync(dest);
            bytes.writeUInt32BE(1, 32);
            fs.writeFileSync(dest, bytes);
            fs.writeFileSync(`${dest}-wal`, Buffer.from('wal-fragment'));
            fs.writeFileSync(`${dest}-shm`, Buffer.from('shm-fragment'));
          },
        }),
      /integrity_check/,
    );
    assert.equal(sha256(dbPath), before);
    assert.equal(versionOf(dbPath).schema, '8');
    assert.equal(versionOf(dbPath).userVersion, 8);
    const backupDir = path.join(path.dirname(dbPath), 'backups');
    assert.deepEqual(fs.readdirSync(backupDir), []);
    assert.equal(fs.readdirSync(path.dirname(dbPath)).some((name) => name.endsWith('-wal') || name.endsWith('-shm')), false);
  });

  test('a version 8 snapshot is not loaded into an empty version 9 database', () => {
    const dbPath = v8File();
    const source = openReadOnly(dbPath);
    let snapshot;
    try {
      snapshot = exportSnapshot(source);
    } finally {
      source.close();
    }
    assert.equal(snapshot.schemaVersion, '8');
    const live = openDatabase(':memory:');
    assert.equal((live.one(`SELECT COUNT(*) AS c FROM users`) as { c: number }).c, 0);
    assert.throws(
      () => restoreSnapshot(live, snapshot, { actorUserId: null, note: 'SAMPLE' }),
      /was not loaded into this version 10 store/,
    );
    assert.equal((live.one(`SELECT COUNT(*) AS c FROM users`) as { c: number }).c, 0);
    assert.equal(readSchemaVersion(live), '10');
    assert.equal((live.one('PRAGMA user_version') as { user_version: number }).user_version, 10);
    assert.ok(live.one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vehicle_nodes'"));
    assert.equal((live.one(`SELECT COUNT(*) AS c FROM audit_records WHERE action = 'backup_restored'`) as { c: number }).c, 0);
    live.close();
  });

  test('restore rejects an unexpected table and writes nothing', () => {
    const live = openDatabase(':memory:');
    const now = '2020-01-01T00:00:00.000Z';
    live.run(
      `INSERT INTO vehicles (id, name, notes, created_at, updated_at) VALUES ('sample-car', 'SAMPLE', '', ?, ?)`,
      [now, now],
    );
    const snapshot = exportSnapshot(live);
    snapshot.tables.sample_extra = [{ id: 'SAMPLE-extra' }];
    snapshot.checksum = checksumTables(snapshot.tables);
    assert.throws(
      () => restoreSnapshot(live, snapshot, { actorUserId: null, note: 'SAMPLE' }),
      /unexpected table sample_extra/,
    );
    assert.equal((live.one(`SELECT name FROM vehicles WHERE id = 'sample-car'`) as { name: string }).name, 'SAMPLE');
    assert.equal(readSchemaVersion(live), '10');
    assert.equal((live.one(`SELECT COUNT(*) AS c FROM audit_records WHERE action = 'backup_restored'`) as { c: number }).c, 0);
    live.close();
  });

  test('version 2 through 7 files stop at version 8 on start', () => {
    for (const version of ['2', '3', '4', '5', '6', '7'] as const) {
      const dbPath = historicalFile(version);
      const result = runCli('src/server.ts', [], { DB_PATH: dbPath, HOST: '127.0.0.1', PORT: '0' });
      assert.equal(result.status, 1, `${version}: ${result.stderr}`);
      assert.match(result.stderr, /Automatic upgrades stop at schema version 8/, version);
      assert.match(result.stderr, /Stop the server before migrating/, version);
      assert.match(result.stderr, /run the dry-run first/, version);
      assert.equal(result.stderr.includes('    at '), false, result.stderr);
      const found = versionOf(dbPath);
      assert.equal(found.schema, '8', version);
      assert.equal(found.userVersion, 8, version);
      const db = openReadOnly(dbPath);
      try {
        assert.equal(db.one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vehicle_nodes'"), undefined, version);
        assert.equal((db.one(`SELECT value FROM schema_meta WHERE key = 'schema_version'`) as { value: string }).value, '8', version);
      } finally {
        db.close();
      }
    }
  });

  test('openDatabase refuses a version 8 file', () => {
    const dbPath = v8File();
    const before = sha256(dbPath);
    assert.throws(() => openDatabase(dbPath), (error: unknown) => {
      assert.ok(error instanceof SchemaOptInRequired);
      assert.match(error.message, /Nothing was changed/);
      assert.match(error.message, /category_id 'engine-oil'/);
      return true;
    });
    assert.equal(sha256(dbPath), before);
    assert.equal(versionOf(dbPath).schema, '8');
  });

  test('start, backup export, and the password CLI each refuse to upgrade version 8', () => {
    const started = v8File();
    const startBefore = sha256(started);
    const start = runCli('src/server.ts', [], { DB_PATH: started, HOST: '127.0.0.1', PORT: '0' });
    assertCleanRefusal(start, started);
    assert.equal(sha256(started), startBefore);

    const exported = v8File();
    const exportBefore = sha256(exported);
    const out = path.join(path.dirname(exported), 'backup.json');
    const dump = runCli('src/backup-cli.ts', ['export', out], { DB_PATH: exported });
    assert.equal(dump.status, 0, dump.stderr);
    assert.equal(sha256(exported), exportBefore);
    assert.equal(versionOf(exported).schema, '8');
    const snapshot = JSON.parse(fs.readFileSync(out, 'utf8')) as { schemaVersion: string; tables: { vehicle_nodes?: unknown } };
    assert.equal(snapshot.schemaVersion, '8');
    assert.equal(snapshot.tables.vehicle_nodes, undefined);

    const locked = v8File();
    const hashBefore = passwordHash(locked);
    const password = runCli('src/password-cli.ts', ['admin'], { DB_PATH: locked }, 'sample-new-password\n');
    assertCleanRefusal(password, locked);
    assert.equal(passwordHash(locked), hashBefore);
  });

  test('dry-run and backup export open the database read-only', () => {
    const dryPath = v8File();
    const dryBefore = sha256(dryPath);
    const dryOpens: boolean[] = [];
    fs.chmodSync(dryPath, 0o444);
    setSqliteOpenObserverForTest((opened, readOnly) => {
      if (opened === dryPath) dryOpens.push(readOnly);
    });
    try {
      assert.equal(runDryRun(dryPath), 0);
    } finally {
      setSqliteOpenObserverForTest(undefined);
      fs.chmodSync(dryPath, 0o644);
    }
    assert.ok(dryOpens.length > 0);
    assert.ok(dryOpens.every((readOnly) => readOnly));
    assert.equal(sha256(dryPath), dryBefore);
    const dryCli = v8File();
    const dryCliBefore = sha256(dryCli);
    fs.chmodSync(dryCli, 0o444);
    const dryRun = runCli('src/migrate-cli.ts', ['--dry-run'], { DB_PATH: dryCli });
    fs.chmodSync(dryCli, 0o644);
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.match(dryRun.stdout, /Dry-run: version 9 would apply/);
    assert.equal(sha256(dryCli), dryCliBefore);

    const exportPath = v8File();
    const exportBefore = sha256(exportPath);
    const exportOpens: boolean[] = [];
    const out = path.join(path.dirname(exportPath), 'backup.json');
    fs.chmodSync(exportPath, 0o444);
    setSqliteOpenObserverForTest((opened, readOnly) => {
      if (opened === exportPath) exportOpens.push(readOnly);
    });
    try {
      exportDatabaseFile(exportPath, out);
    } finally {
      setSqliteOpenObserverForTest(undefined);
      fs.chmodSync(exportPath, 0o644);
    }
    assert.ok(exportOpens.length > 0);
    assert.ok(exportOpens.every((readOnly) => readOnly));
    assert.equal(sha256(exportPath), exportBefore);
    assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).schemaVersion, '8');
    const exportCli = v8File();
    const exportCliBefore = sha256(exportCli);
    const cliOut = path.join(path.dirname(exportCli), 'cli.json');
    fs.chmodSync(exportCli, 0o444);
    const exported = runCli('src/backup-cli.ts', ['export', cliOut], { DB_PATH: exportCli });
    fs.chmodSync(exportCli, 0o644);
    assert.equal(exported.status, 0, exported.stderr);
    assert.equal(sha256(exportCli), exportCliBefore);
    assert.equal(versionOf(exportCli).schema, '8');
  });

  test('engine.oil stores category engine-oil only when that category row exists', () => {
    const dbPath = v8File();
    const db = openUnmigrated(dbPath);
    db.run(`DELETE FROM component_categories WHERE id = 'engine-oil'`);
    migrate(db);
    const oil = db.one(
      `SELECT category_id FROM vehicle_nodes WHERE stable_key = 'engine.oil'`,
    ) as { category_id: string | null };
    assert.equal(oil.category_id, null);
    db.close();
  });

  test('reparenting a node with UPDATE refuses depth 9', () => {
    const db = openDatabase(':memory:');
    const now = '2020-01-01T00:00:00.000Z';
    db.run(
      `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
       VALUES ('sample-admin', 'admin', 'SAMPLE', 'administrator', 'hash', 1, ?, ?)`,
      [now, now],
    );
    db.run(`INSERT INTO vehicles (id, name, notes, created_at, updated_at) VALUES ('sample-car', 'SAMPLE', '', ?, ?)`, [now, now]);
    let parent: string | null = null;
    for (let depth = 1; depth <= 8; depth += 1) {
      const id = `SAMPLE-depth-${depth}`;
      db.run(
        `INSERT INTO vehicle_nodes (
          id, vehicle_id, parent_id, stable_key, kind, position, display_name, fitment, wear_type, created_at
        ) VALUES (?, 'sample-car', ?, ?, 'slot', NULL, 'SAMPLE', 'unknown', 'unset', ?)`,
        [id, parent, id, now],
      );
      parent = id;
    }
    db.run(
      `INSERT INTO vehicle_nodes (
        id, vehicle_id, parent_id, stable_key, kind, position, display_name, fitment, wear_type, created_at
      ) VALUES ('SAMPLE-side', 'sample-car', NULL, 'SAMPLE-side', 'slot', NULL, 'SAMPLE', 'unknown', 'unset', ?)`,
      [now],
    );
    assert.throws(
      () => db.run(`UPDATE vehicle_nodes SET parent_id = 'SAMPLE-depth-8' WHERE id = 'SAMPLE-side'`),
      /depth 8/,
    );
    assert.equal(
      (db.one(`SELECT parent_id FROM vehicle_nodes WHERE id = 'SAMPLE-side'`) as { parent_id: string | null }).parent_id,
      null,
    );
    db.close();
  });

  test('unsigned malformed component writes are refused before the body is parsed', async () => {
    await withServer(async ({ db, base }) => {
      const vehicle = (db.one('SELECT id FROM vehicles') as { id: string }).id;
      const nodeId = nodeIdFor(vehicle, 'engine');
      for (const pathname of [`/api/cars/${vehicle}/components`, `/api/cars/${vehicle}/components/${nodeId}/kind`]) {
        const response = await fetch(`${base}${pathname}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{',
        });
        const body = (await response.json()) as { error: string };
        assert.equal(response.status, 401, pathname);
        assert.equal(body.error, 'unauthorized', pathname);
      }
      const adminToken = await login(base, 'admin');
      const stillThere = await api(base, adminToken, 'GET', `/api/cars/${vehicle}/components/${nodeId}`);
      assert.equal(stillThere.status, 200);
    });
  });

  test('migrate on an already version 10 file does not write a backup', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'colt-v9-noop-'));
    const dbPath = path.join(directory, 'maint.sqlite');
    const created = openDatabase(dbPath);
    created.close();
    const before = sha256(dbPath);
    const source = openReadOnly(dbPath);
    let digest: string;
    try {
      digest = logicalContentDigest(source);
    } finally {
      source.close();
    }
    const result = runCli('src/migrate-cli.ts', [], { DB_PATH: dbPath });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /already schema version 10/);
    assert.match(result.stdout, /Nothing was changed/);
    assert.equal(sha256(dbPath), before);
    const after = openReadOnly(dbPath);
    try {
      assert.equal(logicalContentDigest(after), digest);
    } finally {
      after.close();
    }
    assert.equal(fs.existsSync(path.join(directory, 'backups')), false);
  });

  test('a non-oil engine install aborts migrate and the dry-run', () => {
    const dbPath = v8File();
    const db = openUnmigrated(dbPath);
    const now = '2020-01-01T00:00:00.000Z';
    const admin = (db.one(`SELECT id FROM users WHERE username = 'admin'`) as { id: string }).id;
    const vehicle = (db.one('SELECT id FROM vehicles') as { id: string }).id;
    db.run(
      `INSERT INTO parts (
        id, catalog_number, description, unit_of_measure, category, kit_kind, sealed_set_size, category_id, created_at, updated_at
      ) VALUES ('SAMPLE-coolant', 'SAMPLE-COOLANT', 'SAMPLE coolant', 'each', '', 'none', NULL, 'coolant', ?, ?)`,
      [now, now],
    );
    db.run(
      `INSERT INTO components (id, part_id, status, physical_mark, notes, created_at, updated_at)
       VALUES ('SAMPLE-coolant-unit', 'SAMPLE-coolant', 'installed', '', '', ?, ?)`,
      [now, now],
    );
    db.run(
      `INSERT INTO maintenance_transactions (
        id, idempotency_key, vehicle_id, kind, status, payload_json, created_by_user_id, created_at, committed_at, committed_by_user_id
      ) VALUES ('SAMPLE-coolant-txn', 'SAMPLE-coolant-txn', ?, 'initial_installation', 'committed', '{}', ?, ?, ?, ?)`,
      [vehicle, admin, now, now, admin],
    );
    db.run(
      `INSERT INTO installations (
        id, component_id, vehicle_id, position, installed_at, installed_by_user_id, measurements_json,
        notes, status, maintenance_transaction_id, created_at
      ) VALUES ('SAMPLE-coolant-inst', 'SAMPLE-coolant-unit', ?, 'engine', ?, ?, '{}', '', 'active', 'SAMPLE-coolant-txn', ?)`,
      [vehicle, now, admin, now],
    );
    db.close();
    const before = sha256(dbPath);
    const logs: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    };
    let dry: number;
    try {
      dry = runDryRun(dbPath);
    } finally {
      console.error = error;
    }
    assert.equal(dry, 1);
    assert.match(logs.join('\n'), /category_id 'engine-oil' when that category row exists/);
    assert.equal(sha256(dbPath), before);
    assert.throws(() => migrateFile(dbPath), /category_id 'engine-oil' when that category row exists/);
    assert.equal(versionOf(dbPath).schema, '8');
    assert.equal(sha256(dbPath), before);
  });

  test('a copy whose rows change after the hash check is refused', () => {
    const dbPath = v8File();
    const before = sha256(dbPath);
    assert.throws(
      () =>
        copyDatabaseBeforeMigrate(dbPath, {
          afterHashMatched(dest) {
            const opened = openSqlite(dest);
            opened.run(`UPDATE users SET display_name = 'SAMPLE changed' WHERE username = 'admin'`);
            opened.close();
          },
        }),
      /checkpointed logical content/,
    );
    assert.equal(sha256(dbPath), before);
    assert.equal(versionOf(dbPath).schema, '8');
    assert.equal(fs.readdirSync(path.join(path.dirname(dbPath), 'backups')).length, 0);
  });

  test('migrate refuses a held write lock before it copies', () => {
    const dbPath = v8File();
    const before = sha256(dbPath);
    const holder = openSqlite(dbPath);
    holder.exec('BEGIN IMMEDIATE');
    try {
      assert.throws(() => copyDatabaseBeforeMigrate(dbPath), /Stop the server before migrating/);
      assert.throws(() => copyDatabaseBeforeMigrate(dbPath), /write lock is held/);
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }
    assert.equal(sha256(dbPath), before);
    assert.equal(versionOf(dbPath).schema, '8');
    assert.equal(fs.existsSync(path.join(path.dirname(dbPath), 'backups')), false);
  });

  test('openDatabase closes the handle when an older file is refused', () => {
    const dbPath = historicalFile('7');
    const closed: string[] = [];
    setSqliteCloseObserverForTest((opened) => {
      if (opened === dbPath) closed.push(opened);
    });
    try {
      assert.throws(() => openDatabase(dbPath), (error: unknown) => error instanceof SchemaOptInRequired);
    } finally {
      setSqliteCloseObserverForTest(undefined);
    }
    assert.equal(closed.length, 2);
    assert.equal(versionOf(dbPath).schema, '8');
  });

  test('production code ignores migration hooks when NODE_ENV is unset', () => {
    const env = { ...process.env };
    delete env.NODE_ENV;
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'test/prod-migration-hooks.ts'], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /production migrate ignored test hooks/);
  });

  test('production code ignores migration hooks', () => {
    const result = runCli('test/prod-migration-hooks.ts', [], {
      NODE_ENV: 'production',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /production migrate ignored test hooks/);
  });
});

function staleHasWalRow(stalePath: string): boolean {
  let stale: Store | undefined;
  try {
    stale = openReadOnly(stalePath);
    return Boolean(stale.one(`SELECT id FROM vehicles WHERE id = 'SAMPLE-wal'`));
  } catch {
    return false;
  } finally {
    stale?.close();
  }
}

function passwordHash(file: string): string {
  const db = openReadOnly(file);
  try {
    return (db.one(`SELECT password_hash FROM users WHERE username = 'admin'`) as { password_hash: string }).password_hash;
  } finally {
    db.close();
  }
}

function historicalFile(version: '2' | '3' | '4' | '5' | '6' | '7'): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `colt-hist-${version}-`));
  const dbPath = path.join(directory, 'maint.sqlite');
  const db = openUnmigrated(dbPath);
  db.exec('PRAGMA journal_mode = DELETE');
  // Version 4 is the same upgrade as version 5, and it already has the version 3 columns.
  const schemaVersion = version === '4' ? '5' : version;
  db.exec(fs.readFileSync(new URL(`./fixtures/schema-v${schemaVersion}.sql`, import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL(`./fixtures/triggers-v${schemaVersion}.sql`, import.meta.url), 'utf8'));
  if (version === '4') db.run(`UPDATE schema_meta SET value = '4' WHERE key = 'schema_version'`);
  db.exec(`PRAGMA user_version = ${Number(version)}`);
  const now = '2020-01-01T00:00:00.000Z';
  db.run(
    `INSERT INTO users (id, username, display_name, role, password_hash, active, created_at, updated_at)
     VALUES (?, 'admin', 'SAMPLE', 'administrator', 'hash', 1, ?, ?)`,
    [`user-${version}`, now, now],
  );
  db.close();
  return dbPath;
}
