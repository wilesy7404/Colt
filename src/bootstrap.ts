import { seedUsersAndVehicle } from './auth.ts';
import { seedComponentCategories } from './categories.ts';
import { openDatabase } from './db.ts';
import type { DatabaseSync } from 'node:sqlite';

export function prepareDatabase(dbPath: string): {
  db: DatabaseSync;
  seededDefaultAdminPassword: boolean;
  seededDefaultCrewPassword: boolean;
} {
  const db = openDatabase(dbPath);
  const seeded = seedUsersAndVehicle(db);
  seedComponentCategories(db);
  return { db, ...seeded };
}
