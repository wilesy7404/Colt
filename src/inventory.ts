import type { Store } from './db.ts';
import { audit } from './audit.ts';
import type { User } from './auth.ts';
import { assertAdmin } from './auth.ts';
import { many, newId, nowIso, one, rethrowSqlite, withTransaction } from './db.ts';
import { AppError } from './errors.ts';

export type PartRow = {
  id: string;
  catalog_number: string | null;
  description: string;
  unit_of_measure: string;
  category: string;
  reorder_threshold: number | null;
  minimum_quantity: number | null;
  desired_quantity: number | null;
  supplier_name: string;
  purchasing_notes: string;
  kit_kind: 'none' | 'sealed_stud_set';
  sealed_set_size: number | null;
  category_id: string | null;
  tracking_class: 'counted' | 'bulk' | 'serialized' | null;
  catalog_status: 'draft' | 'approved' | 'retired';
  approval_source: string | null;
  created_at: string;
  updated_at: string;
};

export type KitRow = {
  id: string;
  human_label: string;
  part_id: string;
  status: 'sealed' | 'opened' | 'consumed';
  location: string;
  notes: string;
  opened_at: string | null;
  opened_by_user_id: string | null;
  consumed_at: string | null;
  consumed_by_transaction_id: string | null;
  created_at: string;
  updated_at: string;
};

export function onHand(db: Store, partId: string): number {
  const row = one<{ qty: number }>(
    db,
    'SELECT COALESCE(SUM(quantity_delta), 0) AS qty FROM stock_movements WHERE part_id = ?',
    [partId],
  );
  return row?.qty ?? 0;
}

export function sealedCount(db: Store, partId: string): number {
  const row = one<{ c: number }>(
    db,
    `SELECT COUNT(*) AS c FROM kits WHERE part_id = ? AND status = 'sealed'`,
    [partId],
  );
  return row?.c ?? 0;
}

/** Wheel-stud sealed bags. Loose studs are not a quantity. Inclusive warning at 4. */
export const WHEEL_STUD_SEALED_TARGET = 4;

export function stockSignal(part: PartRow, quantity: number): 'unknown' | 'at_or_below_threshold' | 'above_threshold' {
  if (part.kit_kind === 'sealed_stud_set') {
    return quantity <= WHEEL_STUD_SEALED_TARGET ? 'at_or_below_threshold' : 'above_threshold';
  }
  if (part.reorder_threshold === null || part.reorder_threshold === undefined) return 'unknown';
  return quantity <= part.reorder_threshold ? 'at_or_below_threshold' : 'above_threshold';
}

export function reorderWarning(part: PartRow, quantity: number): boolean | null {
  if (part.kit_kind === 'sealed_stud_set') return quantity <= WHEEL_STUD_SEALED_TARGET;
  if (part.reorder_threshold === null || part.reorder_threshold === undefined) return null;
  return quantity <= part.reorder_threshold;
}

export function mapPart(db: Store, part: PartRow) {
  const quantity = part.kit_kind === 'sealed_stud_set' ? sealedCount(db, part.id) : onHand(db, part.id);
  return {
    id: part.id,
    catalogNumber: part.catalog_number,
    description: part.description,
    unitOfMeasure: part.unit_of_measure,
    category: part.category,
    reorderThreshold: part.reorder_threshold,
    minimumQuantity: part.minimum_quantity,
    desiredQuantity: part.desired_quantity,
    supplierName: part.supplier_name,
    purchasingNotes: part.purchasing_notes,
    kitKind: part.kit_kind,
    sealedSetSize: part.sealed_set_size,
    categoryId: part.category_id,
    trackingClass: part.tracking_class,
    catalogStatus: part.catalog_status,
    approvalSource: part.approval_source,
    quantityOnHand: onHand(db, part.id),
    sealedSetCount: part.kit_kind === 'sealed_stud_set' ? sealedCount(db, part.id) : null,
    sealedSetTarget: part.kit_kind === 'sealed_stud_set' ? WHEEL_STUD_SEALED_TARGET : null,
    reorderWarning: reorderWarning(part, quantity),
    reorderStatus: stockSignal(part, quantity),
    createdAt: part.created_at,
    updatedAt: part.updated_at,
  };
}

export function listParts(db: Store) {
  return many<PartRow>(db, 'SELECT * FROM parts ORDER BY catalog_number').map((part) => mapPart(db, part));
}

export function getPart(db: Store, id: string): PartRow {
  const part = one<PartRow>(db, 'SELECT * FROM parts WHERE id = ?', [id]);
  if (!part) throw new AppError(404, 'Part was not found.', 'not_found');
  return part;
}

export function createPart(
  db: Store,
  actor: User,
  input: {
    catalogNumber: string | null;
    description: string;
    unitOfMeasure: string;
    category: string;
    reorderThreshold: number | null;
    minimumQuantity: number | null;
    desiredQuantity: number | null;
    supplierName: string;
    purchasingNotes: string;
    kitKind: 'none' | 'sealed_stud_set';
  },
) {
  assertAdmin(actor, 'Only an administrator can create parts.');
  if (input.kitKind !== 'none' && input.kitKind !== 'sealed_stud_set') {
    throw new AppError(400, 'kitKind must be none or sealed_stud_set.', 'validation');
  }
  const catalogNumber = input.catalogNumber?.trim() ? input.catalogNumber.trim() : null;
  if (input.kitKind !== 'sealed_stud_set' && !catalogNumber) {
    throw new AppError(400, 'catalogNumber is required.', 'validation');
  }
  const id = newId();
  const createdAt = nowIso();
  const sealedSetSize = input.kitKind === 'sealed_stud_set' ? 5 : null;
  try {
    withTransaction(db, () => {
      db.run(
        `INSERT INTO parts (
          id, catalog_number, description, unit_of_measure, category, reorder_threshold, minimum_quantity,
          desired_quantity, supplier_name, purchasing_notes, kit_kind, sealed_set_size, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id,
        catalogNumber,
        input.description,
        input.unitOfMeasure,
        input.category,
        input.reorderThreshold,
        input.minimumQuantity,
        input.desiredQuantity,
        input.supplierName,
        input.purchasingNotes,
        input.kitKind,
        sealedSetSize,
        createdAt,
        createdAt,]);
      audit(db, {
        actorUserId: actor.id,
        action: 'part_created',
        entityType: 'part',
        entityId: id,
        after: mapPart(db, getPart(db, id)),
      });
    });
  } catch (error) {
    rethrowSqlite(error);
  }
  return mapPart(db, getPart(db, id));
}

export function listKits(db: Store) {
  const kits = many<KitRow>(db, 'SELECT * FROM kits ORDER BY created_at');
  return kits.map((kit) => mapKit(db, kit));
}

export function mapKit(db: Store, kit: KitRow) {
  const components = many<{ id: string; status: string; part_id: string }>(
    db,
    'SELECT id, status, part_id FROM components WHERE kit_id = ? ORDER BY created_at, id',
    [kit.id],
  );
  return {
    id: kit.id,
    humanLabel: kit.human_label,
    partId: kit.part_id,
    status: kit.status,
    location: kit.location,
    notes: kit.notes,
    openedAt: kit.opened_at,
    openedByUserId: kit.opened_by_user_id,
    consumedAt: kit.consumed_at,
    consumedByTransactionId: kit.consumed_by_transaction_id,
    componentIds: components.map((component) => component.id),
    components: components.map((component) => ({
      id: component.id,
      status: component.status,
      partId: component.part_id,
    })),
    createdAt: kit.created_at,
    updatedAt: kit.updated_at,
  };
}

export function getKit(db: Store, id: string): KitRow {
  const kit = one<KitRow>(db, 'SELECT * FROM kits WHERE id = ?', [id]);
  if (!kit) throw new AppError(404, 'Kit was not found.', 'not_found');
  return kit;
}

export function createKit(
  db: Store,
  actor: User,
  input: { partId: string; humanLabel: string; location: string; notes: string },
) {
  assertAdmin(actor, 'Only an administrator can receive sealed sets.');
  const part = getPart(db, input.partId);
  if (part.kit_kind !== 'sealed_stud_set' || part.sealed_set_size !== 5) {
    throw new AppError(400, 'Only sealed wheel-stud sets of five can be received as kits.', 'validation');
  }
  assertCatalogApproved(db, part.id, 'received');
  const kitId = newId();
  const movementId = newId();
  const createdAt = nowIso();
  try {
    withTransaction(db, () => {
      db.run(
        `INSERT INTO kits (
          id, human_label, part_id, status, location, notes, opened_at, opened_by_user_id,
          consumed_at, consumed_by_transaction_id, created_at, updated_at
        ) VALUES (?, ?, ?, 'sealed', ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
      [kitId, input.humanLabel, part.id, input.location, input.notes, createdAt, createdAt]);
      db.run(
        `INSERT INTO stock_movements (
          id, part_id, kit_id, movement_type, quantity_delta, authorized_negative_exception, exception_reason,
          maintenance_transaction_id, notes, actor_user_id, created_at
        ) VALUES (?, ?, ?, 'receive', 1, 0, NULL, NULL, ?, ?, ?)`,
      [movementId, part.id, kitId, 'Received sealed set', actor.id, createdAt]);
      audit(db, {
        actorUserId: actor.id,
        action: 'kit_received',
        entityType: 'kit',
        entityId: kitId,
        after: { humanLabel: input.humanLabel, partId: part.id, status: 'sealed' },
      });
    });
  } catch (error) {
    rethrowSqlite(error);
  }
  return mapKit(db, getKit(db, kitId));
}

export function setPartCatalogNumber(db: Store, actor: User, id: string, catalogNumber: string) {
  assertAdmin(actor, 'Only an administrator can edit a part number.');
  const trimmed = catalogNumber.trim();
  if (!trimmed) throw new AppError(400, 'catalogNumber cannot be empty.', 'validation');
  const before = getPart(db, id);
  const numberChanged = trimmed !== (before.catalog_number ?? '');
  const resetApproval = numberChanged && before.catalog_status === 'approved';
  const nextStatus = resetApproval ? 'draft' : before.catalog_status;
  const updatedAt = nowIso();
  try {
    withTransaction(db, () => {
      const result = db.run(
        'UPDATE parts SET catalog_number = ?, catalog_status = ?, updated_at = ? WHERE id = ?',
        [trimmed, nextStatus, updatedAt, id],
      );
      if (Number(result.changes) !== 1) throw new AppError(404, 'Part was not found.', 'not_found');
      audit(db, {
        actorUserId: actor.id,
        action: 'part_updated',
        entityType: 'part',
        entityId: id,
        before: {
          catalogNumber: before.catalog_number,
          catalogStatus: before.catalog_status,
          approvalSource: before.approval_source,
        },
        after: {
          catalogNumber: trimmed,
          catalogStatus: nextStatus,
          approvalSource: before.approval_source,
        },
      });
    });
  } catch (error) {
    rethrowSqlite(error);
  }
  return mapPart(db, getPart(db, id));
}

function catalogApproved(part: PartRow): boolean {
  return part.catalog_status === 'approved' && Boolean(part.catalog_number?.trim()) && Boolean(part.approval_source?.trim());
}

/** Spec: only an approved catalog item may be received or consumed. Missing approval fails closed. */
export function assertCatalogApproved(db: Store, partId: string, verb: 'consumed' | 'received'): void {
  const part = getPart(db, partId);
  if (!catalogApproved(part)) {
    throw new AppError(409, `Only an approved catalog item can be ${verb}.`, 'catalog_not_approved');
  }
}

export function assertCatalogApprovedForConsume(db: Store, partId: string): void {
  assertCatalogApproved(db, partId, 'consumed');
}

export function approveCatalogItem(db: Store, actor: User, id: string, approvalSource: string) {
  if (actor.role !== 'administrator') {
    audit(db, {
      actorUserId: actor.id,
      action: 'catalog_approve_rejected',
      entityType: 'part',
      entityId: id,
      after: { status: 403 },
    });
    throw new AppError(403, 'Only an administrator can approve a catalog item.', 'forbidden');
  }
  assertAdmin(actor, 'Only an administrator can approve a catalog item.');
  const source = approvalSource.trim();
  if (!source) throw new AppError(400, 'approvalSource is required.', 'validation');
  const part = getPart(db, id);
  if (part.catalog_status === 'retired') {
    throw new AppError(409, 'A retired catalog item cannot be approved.', 'catalog_retired');
  }
  if (!part.catalog_number?.trim()) {
    throw new AppError(409, 'A catalog item needs a part number before it can be approved.', 'catalog_not_approved');
  }
  const updatedAt = nowIso();
  withTransaction(db, () => {
    db.run(
      `UPDATE parts SET catalog_status = 'approved', approval_source = ?, updated_at = ? WHERE id = ?`,
      [source, updatedAt, id],
    );
    audit(db, {
      actorUserId: actor.id,
      action: 'catalog_approved',
      entityType: 'part',
      entityId: id,
      before: { catalogStatus: part.catalog_status, approvalSource: part.approval_source },
      after: { catalogStatus: 'approved', approvalSource: source },
    });
  });
  return mapPart(db, getPart(db, id));
}

export function openKit(db: Store, _actor: User, kitId: string) {
  const kit = getKit(db, kitId);
  const part = getPart(db, kit.part_id);
  if (part.kit_kind === 'sealed_stud_set') {
    throw new AppError(409, 'A sealed stud bag is not opened into studs. It stays one set until a committed install.', 'no_stud_rows');
  }
  if (kit.status !== 'sealed') throw new AppError(409, 'Only a sealed set can be opened.', 'conflict');
  throw new AppError(409, 'This part is not opened into component rows.', 'conflict');
}

export function recordStockMovement(
  db: Store,
  actor: User,
  input: {
    partId: string;
    movementType: 'receive' | 'adjust';
    quantityDelta: number;
    notes: string;
    reason?: string;
  },
) {
  assertAdmin(actor, 'Only an administrator can adjust stock.');
  if (input.movementType !== 'receive' && input.movementType !== 'adjust') {
    throw new AppError(400, 'This endpoint accepts receive or adjust movements. Consumption happens only inside a committed maintenance transaction.', 'validation');
  }
  const part = getPart(db, input.partId);
  if (part.kit_kind === 'sealed_stud_set') {
    throw new AppError(400, 'Sealed stud sets are received as kits. Their quantity cannot be adjusted as loose stock.', 'validation');
  }
  if (!Number.isFinite(input.quantityDelta) || input.quantityDelta === 0) {
    throw new AppError(400, 'quantityDelta must be a non-zero number.', 'validation');
  }
  const reason = input.reason?.trim() ?? '';
  if (input.movementType === 'adjust' && !reason) {
    throw new AppError(400, 'An adjust movement requires a reason.', 'validation');
  }
  if (input.movementType === 'receive') assertCatalogApproved(db, part.id, 'received');
  if (input.movementType === 'adjust' && input.quantityDelta > 0 && !catalogApproved(part)) {
    audit(db, {
      actorUserId: actor.id,
      action: 'stock_adjust_rejected',
      entityType: 'part',
      entityId: part.id,
      after: { status: 409, quantityDelta: input.quantityDelta, catalogStatus: part.catalog_status },
    });
    throw new AppError(409, 'Only an approved catalog item can be increased.', 'catalog_not_approved');
  }
  const id = newId();
  const createdAt = nowIso();
  try {
    withTransaction(db, () => {
      const onHandNow = onHand(db, part.id);
      if (onHandNow + input.quantityDelta < 0) {
        throw new AppError(409, 'That movement would make stock negative.', 'negative_stock');
      }
      db.run(
        `INSERT INTO stock_movements (
          id, part_id, kit_id, movement_type, quantity_delta, authorized_negative_exception, exception_reason,
          maintenance_transaction_id, notes, reason_code, reason_text, actor_user_id, created_at
        ) VALUES (?, ?, NULL, ?, ?, 0, NULL, NULL, ?, ?, ?, ?, ?)`,
      [id,
        part.id,
        input.movementType,
        input.quantityDelta,
        input.movementType === 'adjust' ? reason : input.notes,
        input.movementType === 'adjust' ? 'adjust' : null,
        input.movementType === 'adjust' ? reason : null,
        actor.id,
        createdAt,]);
      audit(db, {
        actorUserId: actor.id,
        action: 'stock_movement',
        entityType: 'stock_movement',
        entityId: id,
        after: { partId: part.id, movementType: input.movementType, quantityDelta: input.quantityDelta },
      });
    });
  } catch (error) {
    rethrowSqlite(error);
  }
  return one(db, 'SELECT * FROM stock_movements WHERE id = ?', [id]);
}

export function listStockMovements(db: Store) {
  return many(db, 'SELECT * FROM stock_movements ORDER BY created_at, id');
}

export function listComponents(db: Store) {
  return many(db, 'SELECT * FROM components ORDER BY created_at, id');
}
