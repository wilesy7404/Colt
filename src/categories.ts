import type { DatabaseSync } from 'node:sqlite';
import { audit } from './audit.ts';
import type { User } from './auth.ts';
import { assertAdmin } from './auth.ts';
import { many, newId, nowIso, one, withTransaction } from './db.ts';
import { AppError } from './errors.ts';

// Inventory spec categories and the tracking class each one uses.
// `other` stores the class on the part, not on this row.
// sealed_kit is the spec's class for a wheel-stud bag. This catalog does not
// seed that row: master's sealed sets stay on kit_kind and are not relabeled here.
const FIXED_CLASS: Record<string, 'counted' | 'bulk' | 'serialized' | null> = {
  brake_pad: 'counted',
  brake_rotor: 'counted',
  filter: 'counted',
  spare: 'counted',
  brake_fluid: 'bulk',
  engine_oil: 'bulk',
  other_fluid: 'bulk',
  tire: 'serialized',
  other: null,
};

export type CategoryRow = {
  id: string;
  group_key: string;
  name: string;
  spec_category: string;
  tracking_class: 'sealed_kit' | 'counted' | 'bulk' | 'serialized' | null;
  description: string;
  created_at: string;
};

type SeedRow = {
  id: string;
  groupKey: string;
  name: string;
  specCategory: string;
  description: string;
};

// Names and groups only. No part numbers, brands, intervals, torques, or capacities.
const SEED: SeedRow[] = [
  { id: 'brake-pads', groupKey: 'brakes', name: 'Brake pads', specCategory: 'brake_pad', description: 'Discrete brake pads. Whether the unit is one pad or a set is admin-set on the part. No interval is stored.' },
  { id: 'brake-rotors', groupKey: 'brakes', name: 'Brake rotors', specCategory: 'brake_rotor', description: 'Discrete rotors. No interval or diameter is stored.' },
  { id: 'brake-fluid', groupKey: 'brakes', name: 'Brake fluid', specCategory: 'brake_fluid', description: 'Brake fluid by volume. A receive names the quantity. Capacity is unknown until an admin records it. No interval is stored.' },
  { id: 'engine-oil', groupKey: 'fluids', name: 'Engine oil', specCategory: 'engine_oil', description: 'Engine oil by volume. No viscosity and no interval are stored.' },
  { id: 'transmission-fluid', groupKey: 'fluids', name: 'Transmission fluid', specCategory: 'other_fluid', description: 'Transmission fluid by volume. The product is the catalog description, admin-set. No interval is stored.' },
  { id: 'differential-oil', groupKey: 'fluids', name: 'Differential oil', specCategory: 'other_fluid', description: 'Differential oil by volume. No interval is stored.' },
  { id: 'coolant', groupKey: 'fluids', name: 'Coolant', specCategory: 'other_fluid', description: 'Coolant by volume. No interval is stored.' },
  { id: 'tires', groupKey: 'tires', name: 'Tires', specCategory: 'tire', description: 'One tire is one serialized component. A set does not replace that id. No heat-cycle limit is stored.' },
  { id: 'suspension', groupKey: 'suspension', name: 'Suspension', specCategory: 'other', description: 'Suspension parts. The tracking class is admin-set on each part. No interval is stored.' },
  { id: 'engine-drivetrain', groupKey: 'engine_drivetrain', name: 'Engine and drivetrain', specCategory: 'other', description: 'Engine and drivetrain parts other than the fluids above. The tracking class is admin-set on each part. No interval is stored.' },
];

export function mapCategory(row: CategoryRow) {
  return {
    id: row.id,
    groupKey: row.group_key,
    name: row.name,
    specCategory: row.spec_category,
    trackingClass: row.tracking_class,
    trackingClassSource: row.tracking_class === null ? 'admin_set_on_part' : 'category',
    description: row.description,
    intervalsSeeded: false,
    createdAt: row.created_at,
  };
}

export function listCategories(db: DatabaseSync) {
  return many<CategoryRow>(db, 'SELECT * FROM component_categories ORDER BY group_key, name').map(mapCategory);
}

export function getCategory(db: DatabaseSync, id: string): CategoryRow {
  const row = one<CategoryRow>(db, 'SELECT * FROM component_categories WHERE id = ?', [id]);
  if (!row) throw new AppError(404, 'Component category was not found.', 'not_found');
  return row;
}

export function seedComponentCategories(db: DatabaseSync): void {
  const existing = one<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM component_categories');
  if (existing && existing.c > 0) return;
  const createdAt = nowIso();
  const insert = db.prepare(
    `INSERT INTO component_categories (
      id, group_key, name, spec_category, tracking_class, description, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  withTransaction(db, () => {
    for (const row of SEED) {
      insert.run(row.id, row.groupKey, row.name, row.specCategory, FIXED_CLASS[row.specCategory], row.description, createdAt);
    }
  });
}

export function createCategory(
  db: DatabaseSync,
  actor: User,
  input: { name: string; groupKey: string; specCategory: string; description: string },
) {
  assertAdmin(actor, 'Only an administrator can add component categories.');
  if (!input.name.trim() || !input.groupKey.trim()) {
    throw new AppError(400, 'name and groupKey are required.', 'validation');
  }
  if (!Object.prototype.hasOwnProperty.call(FIXED_CLASS, input.specCategory)) {
    throw new AppError(400, 'specCategory is not one of the inventory categories this catalog stores.', 'validation');
  }
  const id = newId();
  const createdAt = nowIso();
  withTransaction(db, () => {
    db.prepare(
      `INSERT INTO component_categories (
        id, group_key, name, spec_category, tracking_class, description, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.groupKey.trim(), input.name.trim(), input.specCategory, FIXED_CLASS[input.specCategory], input.description, createdAt);
    audit(db, {
      actorUserId: actor.id,
      action: 'category_created',
      entityType: 'component_category',
      entityId: id,
      after: { specCategory: input.specCategory, trackingClass: FIXED_CLASS[input.specCategory] },
    });
  });
  return mapCategory(getCategory(db, id));
}
