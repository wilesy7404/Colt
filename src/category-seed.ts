// Catalog names only. No part numbers, brands, intervals, torques, or capacities.
export const CATEGORY_FIXED_CLASS: Record<string, 'counted' | 'bulk' | 'serialized' | null> = {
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

export const CATEGORY_SEED: {
  id: string;
  groupKey: string;
  name: string;
  specCategory: string;
  description: string;
}[] = [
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

export function insertCategoryRows(db: { one<T extends object>(sql: string, params?: unknown[]): T | undefined; run(sql: string, params?: unknown[]): unknown }, createdAt: string): void {
  const existing = db.one<{ c: number }>('SELECT COUNT(*) AS c FROM component_categories');
  if (existing && existing.c > 0) return;
  for (const row of CATEGORY_SEED) {
    db.run(
      `INSERT INTO component_categories (
        id, group_key, name, spec_category, tracking_class, description, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [row.id, row.groupKey, row.name, row.specCategory, CATEGORY_FIXED_CLASS[row.specCategory], row.description, createdAt],
    );
  }
}
