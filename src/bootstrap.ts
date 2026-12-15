import type { Store } from './db.ts';
import { seedUsersAndVehicle } from './auth.ts';
import { seedComponentCategories } from './categories.ts';
import { seedMissingVehicleTrees } from './component-tree-migrate.ts';
import { openDatabase, withTransaction } from './db.ts';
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
  withTransaction(db, () => seedMissingVehicleTrees(db));
  return { db, ...seeded };
}
