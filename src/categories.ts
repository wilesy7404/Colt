import { audit } from './audit.ts';
import type { User } from './auth.ts';
import { assertAdmin } from './auth.ts';
import { CATEGORY_FIXED_CLASS, insertCategoryRows } from './category-seed.ts';
import type { Store } from './db.ts';
import { many, newId, nowIso, one, withTransaction } from './db.ts';
import { AppError } from './errors.ts';

// sealed_kit is the spec's class for a wheel-stud bag. This catalog does not
// seed that row: master's sealed sets stay on kit_kind and are not relabeled here.

export type CategoryRow = {
  id: string;
  group_key: string;
  name: string;
  spec_category: string;
  tracking_class: 'sealed_kit' | 'counted' | 'bulk' | 'serialized' | null;
  description: string;
  created_at: string;
};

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

export function listCategories(db: Store) {
  return many<CategoryRow>(db, 'SELECT * FROM component_categories ORDER BY group_key, name').map(mapCategory);
}

export function getCategory(db: Store, id: string): CategoryRow {
  const row = one<CategoryRow>(db, 'SELECT * FROM component_categories WHERE id = ?', [id]);
  if (!row) throw new AppError(404, 'Component category was not found.', 'not_found');
  return row;
}

export function seedComponentCategories(db: Store): void {
  withTransaction(db, () => insertCategoryRows(db, nowIso()));
}

export function createCategory(
  db: Store,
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
    db.run(
      `INSERT INTO component_categories (
        id, group_key, name, spec_category, tracking_class, description, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, input.groupKey.trim(), input.name.trim(), input.specCategory, CATEGORY_FIXED_CLASS[input.specCategory], input.description, createdAt],
    );
    audit(db, {
      actorUserId: actor.id,
      action: 'category_created',
      entityType: 'component_category',
      entityId: id,
      after: { specCategory: input.specCategory, trackingClass: CATEGORY_FIXED_CLASS[input.specCategory] },
    });
  });
  return mapCategory(getCategory(db, id));
}
