import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { disasterRestore, exportSnapshot, type Snapshot } from './backup.ts';
import { openReadOnly, SchemaOptInRequired } from './db.ts';
import { isAppError } from './errors.ts';

export function exportDatabaseFile(dbPath: string, file: string): void {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database file was not found at ${dbPath}. Nothing was created.`);
  }
  const db = openReadOnly(dbPath);
  try {
    fs.writeFileSync(file, JSON.stringify(exportSnapshot(db), null, 2));
  } finally {
    db.close();
  }
}

function main(): void {
  const command = process.argv[2];
  const file = process.argv[3];
  const dbPath = process.env.DB_PATH ?? path.join(process.cwd(), 'data', 'maintenance.sqlite');

  if ((command !== 'export' && command !== 'restore') || !file) {
    console.error('Usage: node src/backup-cli.ts export <file.json>');
    console.error('       node src/backup-cli.ts restore <file.json>');
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  if (command === 'export') {
    try {
      exportDatabaseFile(dbPath, file);
    } catch (error) {
      const message = error instanceof SchemaOptInRequired || isAppError(error) || error instanceof Error ? error.message : 'Export failed.';
      console.error(message);
      process.exit(1);
    }
    console.log(`Exported ${file}`);
  } else {
    const snapshot = JSON.parse(fs.readFileSync(file, 'utf8')) as Snapshot;
    try {
      const result = disasterRestore(dbPath, snapshot);
      console.log(`Restored ${file}`);
      console.log(`Archived the previous database at ${result.archivePath}`);
      console.log(`Pre-restore snapshot: ${result.preRestorePath}`);
    } catch (error) {
      const message = isAppError(error) ? error.message : 'Restore failed. The original database was left in place.';
      console.error(message);
      process.exit(1);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
