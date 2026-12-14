import type { Store } from './db.ts';
import { seedUsersAndVehicle } from './auth.ts';
import { seedComponentCategories } from './categories.ts';
import { openDatabase } from './db.ts';
import { seedProvenance } from './provenance.ts';

export function prepareDatabase(dbPath: string): {
  db: Store;
  seededDefaultAdminPassword: boolean;
  seededDefaultCrewPassword: boolean;
} {
  const db = openDatabase(dbPath);
  const seeded = seedUsersAndVehicle(db);
  seedComponentCategories(db);
  seedProvenance(db);
  return { db, ...seeded };
}
