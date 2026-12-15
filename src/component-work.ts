import { audit } from './audit.ts';
import type { User } from './auth.ts';
import { assertAdmin } from './auth.ts';
import { getCategory } from './categories.ts';
import type { Store } from './db.ts';
import { many, newId, nowIso, one, rethrowSqlite, withTransaction } from './db.ts';
import { AppError } from './errors.ts';
import { assertCatalogApprovedForConsume, getPart, mapPart, onHand } from './inventory.ts';
import { recordInstallBoundary } from './measurements.ts';
import { ruleUsesSealedStudSet } from './stud-rules.ts';

export { ruleUsesSealedStudSet };

const DISPOSITIONS = new Set(['reused', 'failed', 'scrapped', 'inspected', 'retained_as_evidence', 'unknown']);
const DISPOSITION_STATUS: Record<string, string> = {
  reused: 'removed',
  failed: 'failed',
  scrapped: 'scrapped',
  inspected: 'removed',
  retained_as_evidence: 'evidence',
  unknown: 'removed',
};
const STUD_SLOT = /^(LF|RF|LR|RR)-\d+$/;

type Tracking = 'counted' | 'bulk' | 'serialized';

type PartLink = {
  id: string;
  catalog_number: string;
  kit_kind: string;
  category_id: string | null;
  tracking_class: Tracking | null;
};

type RuleLike = {
  id: string;
  part_id: string | null;
  category: string;
  lap_interval: number | null;
  engine_hour_interval: number | null;
  calendar_interval_days: number | null;
  procedure_source: string;
  procedure_revision: string;
};

export function linkPartCategory(
  db: Store,
  actor: User,
  partId: string,
  input: { categoryId: string; trackingClass?: string },
) {
  assertAdmin(actor, 'Only an administrator can set a part tracking class.');
  const part = getPart(db, partId);
  if (part.kit_kind === 'sealed_stud_set') {
    throw new AppError(409, 'Wheel-stud sets keep the existing sealed-set rules.', 'stud_rules_unchanged');
  }
  const category = getCategory(db, input.categoryId);
  const trackingClass = category.tracking_class ?? input.trackingClass ?? null;
  if (trackingClass !== 'counted' && trackingClass !== 'bulk' && trackingClass !== 'serialized') {
    throw new AppError(400, 'This category needs an admin-set tracking class of counted, bulk, or serialized.', 'validation');
  }
  if (category.tracking_class && trackingClass !== category.tracking_class) {
    throw new AppError(400, 'That tracking class does not match the category.', 'validation');
  }
  const trackingChanged = (part.tracking_class ?? null) !== trackingClass;
  const categoryChanged = (part.category_id ?? null) !== category.id;
  if (trackingChanged && partHasStockOrMovements(db, part.id)) {
    audit(db, {
      actorUserId: actor.id,
      action: 'part_tracking_change_rejected',
      entityType: 'part',
      entityId: part.id,
      before: { categoryId: part.category_id ?? null, trackingClass: part.tracking_class ?? null },
      after: { categoryId: category.id, trackingClass, refused: true },
    });
    throw new AppError(409, 'Tracking class cannot change once this part has stock or movements.', 'tracking_class_locked');
  }
  const resetApproval = (trackingChanged || categoryChanged) && part.catalog_status === 'approved';
  const nextStatus = resetApproval ? 'draft' : part.catalog_status;
  const updatedAt = nowIso();
  try {
    withTransaction(db, () => {
      db.run(
        `UPDATE parts SET category_id = ?, tracking_class = ?, catalog_status = ?, updated_at = ? WHERE id = ?`,
        [category.id, trackingClass, nextStatus, updatedAt, part.id],
      );
      audit(db, {
        actorUserId: actor.id,
        action: 'part_tracking_set',
        entityType: 'part',
        entityId: part.id,
        before: {
          categoryId: part.category_id ?? null,
          trackingClass: part.tracking_class ?? null,
          catalogStatus: part.catalog_status,
          approvalSource: part.approval_source,
        },
        after: {
          categoryId: category.id,
          trackingClass,
          catalogStatus: nextStatus,
          approvalSource: part.approval_source,
        },
      });
    });
  } catch (error) {
    rethrowSqlite(error);
  }
  return mapPart(db, getPart(db, part.id));
}

export function createLooseComponent(
  db: Store,
  actor: User,
  input: { partId: string; physicalMark: string; notes: string },
) {
  assertAdmin(actor, 'Only an administrator can create component identities.');
  const part = loadLink(db, input.partId);
  if (!part) throw new AppError(404, 'Part was not found.', 'not_found');
  if (part.kit_kind === 'sealed_stud_set') {
    throw new AppError(409, 'Wheel-stud sets keep the existing sealed-set rules.', 'stud_rules_unchanged');
  }
  if (part.tracking_class !== 'counted' && part.tracking_class !== 'serialized') {
    throw new AppError(400, 'Only counted or serialized parts get a component id. Bulk fluid is consumed by volume.', 'validation');
  }
  const id = newId();
  const createdAt = nowIso();
  try {
    withTransaction(db, () => {
      db.run(
        `INSERT INTO components (id, part_id, kit_id, status, physical_mark, notes, created_at, updated_at)
         VALUES (?, ?, NULL, 'in_stock', ?, ?, ?, ?)`,
      [id, part.id, input.physicalMark, input.notes, createdAt, createdAt]);
      audit(db, {
        actorUserId: actor.id,
        action: 'component_created',
        entityType: 'component',
        entityId: id,
        after: { partId: part.id, trackingClass: part.tracking_class, status: 'in_stock' },
      });
    });
  } catch (error) {
    rethrowSqlite(error);
  }
  return one(db, 'SELECT * FROM components WHERE id = ?', [id]);
}

export function validateGenericPayload(
  db: Store,
  kind: string,
  payload: unknown,
  rule: RuleLike,
  vehicleId: string,
): string | null {
  const body = asRecord(payload);
  if (!body) return 'Transaction payload must be an object.';
  if (body.kitId || body.studs || body.wheel) {
    return 'This rule is not a sealed stud set. Stud positions and stud sets stay on the existing stud transaction.';
  }
  if (typeof body.partId !== 'string' || !body.partId) return 'partId is required.';
  const part = loadLink(db, body.partId);
  if (!part) return 'Part was not found.';
  if (part.kit_kind === 'sealed_stud_set') return 'Wheel-stud sets keep the existing sealed-set rules.';
  if (!part.category_id || !part.tracking_class) return 'The part has no category tracking class.';
  if (rule.part_id && rule.part_id !== part.id) return 'The part does not match the part on the maintenance rule.';
  if (rule.category && rule.category !== part.category_id) return 'The part category does not match the maintenance rule.';
  if (typeof body.position !== 'string' || !body.position.trim()) return 'position is required.';
  if (STUD_SLOT.test(body.position.trim())) {
    return 'That position is a wheel-stud slot. Use a different position for this part.';
  }
  const quantityError = quantityProblem(part.tracking_class, body.quantity);
  if (quantityError) return quantityError;
  if (part.tracking_class === 'serialized' && (typeof body.componentId !== 'string' || !body.componentId)) {
    return 'A serialized part requires a component id.';
  }
  if (part.tracking_class === 'bulk' && body.componentId) {
    return 'Bulk fluid is consumed by volume. A container identity is not recorded on this transaction.';
  }
  if (kind === 'replacement' && (typeof body.componentId !== 'string' || !body.componentId || typeof body.oldComponentId !== 'string' || !body.oldComponentId)) {
    return 'Replacement requires the new component id and the old component id.';
  }
  if (kind === 'initial_installation' && body.oldComponentId) return 'Initial installation does not record a removal.';
  if (onHand(db, part.id) < Number(body.quantity)) return 'Not enough stock is on hand. Nothing was consumed.';
  const position = body.position.trim();
  const occupied = one(
    db,
    `SELECT id FROM installations WHERE vehicle_id = ? AND position = ? AND status = 'active'`,
    [vehicleId, position],
  );
  if (body.componentId) {
    const componentError = componentProblem(db, String(body.componentId), part.id);
    if (componentError) return componentError;
  }
  if (kind === 'initial_installation' && occupied) {
    return 'That position already has an active component. Replacing it requires a removal in the same transaction.';
  }
  if (kind === 'replacement') {
    if (typeof body.removalReason !== 'string' || !body.removalReason.trim()) return 'removalReason is required.';
    if (!DISPOSITIONS.has(String(body.disposition))) return 'disposition is required.';
    const installation = one(
      db,
      `SELECT id FROM installations WHERE component_id = ? AND vehicle_id = ? AND position = ? AND status = 'active'`,
      [body.oldComponentId, vehicleId, position],
    );
    if (!installation) return 'No active installation was found for the old component at that position.';
    if (body.oldComponentId === body.componentId) return 'The old component and the new component must be different.';
  }
  return null;
}

export function applyGenericWork(
  db: Store,
  actor: User,
  transactionId: string,
  kind: string,
  payload: unknown,
  rule: RuleLike,
  vehicleId: string,
): void {
  const body = asRecord(payload);
  if (!body) throw new AppError(422, 'Transaction payload must be an object.', 'incomplete_transaction');
  const part = loadLink(db, String(body.partId));
  if (!part || !part.tracking_class) throw new AppError(422, 'The part has no category tracking class.', 'incomplete_transaction');
  const committed = one<{ status: string }>(db, 'SELECT status FROM maintenance_transactions WHERE id = ?', [transactionId]);
  if (committed?.status !== 'committed') {
    throw new AppError(422, 'Stock changes only when the maintenance transaction commits.', 'incomplete_transaction');
  }
  const createdAt = nowIso();
  const position = String(body.position).trim();
  const quantity = Number(body.quantity);
  if (kind === 'replacement') {
    const installation = one<{ id: string }>(
      db,
      `SELECT id FROM installations WHERE component_id = ? AND vehicle_id = ? AND position = ? AND status = 'active'`,
      [body.oldComponentId, vehicleId, position],
    );
    if (!installation) throw new AppError(422, 'No active installation was found for the old component.', 'incomplete_transaction');
    db.run(
      `INSERT INTO removals (
        id, installation_id, component_id, removed_at, removed_by_user_id, lap_reading, engine_hours_reading,
        reason, disposition, failure_evidence_notes, notes, maintenance_transaction_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [newId(),
      installation.id,
      body.oldComponentId,
      body.performedAt,
      actor.id,
      readingOrNull(body.lapReading),
      readingOrNull(body.engineHoursReading),
      body.removalReason,
      body.disposition,
      typeof body.failureEvidenceNotes === 'string' ? body.failureEvidenceNotes : '',
      typeof body.notes === 'string' ? body.notes : '',
      transactionId,
      createdAt,]);
    db.run(`UPDATE installations SET status = 'superseded' WHERE id = ?`, [installation.id]);
    db.run(`UPDATE components SET status = ?, updated_at = ? WHERE id = ?`, [DISPOSITION_STATUS[String(body.disposition)] ?? 'removed',
      createdAt,
      body.oldComponentId,]);
  }
  if (typeof body.componentId === 'string' && body.componentId) {
    db.run(
      `INSERT INTO installations (
        id, component_id, vehicle_id, position, installed_at, installed_by_user_id, lap_reading, engine_hours_reading,
        measurements_json, procedure_source, procedure_revision, notes, status, maintenance_transaction_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    [newId(),
      body.componentId,
      vehicleId,
      position,
      body.performedAt,
      actor.id,
      readingOrNull(body.lapReading),
      readingOrNull(body.engineHoursReading),
      JSON.stringify(asRecord(body.measurements) ?? {}),
      rule.procedure_source,
      rule.procedure_revision,
      typeof body.notes === 'string' ? body.notes : '',
      transactionId,
      createdAt,]);
    recordInstallBoundary(db, actor.id, vehicleId, position, part.category_id);
    db.run(`UPDATE components SET status = 'installed', updated_at = ? WHERE id = ?`, [createdAt, body.componentId]);
  }
  assertCatalogApprovedForConsume(db, part.id);
  db.run(
    `INSERT INTO stock_movements (
      id, part_id, kit_id, movement_type, quantity_delta, authorized_negative_exception, exception_reason,
      maintenance_transaction_id, notes, catalog_number_snapshot, actor_user_id, created_at
    ) VALUES (?, ?, NULL, 'consume', ?, 0, NULL, ?, ?, ?, ?, ?)`,
  [newId(),
    part.id,
    -quantity,
    transactionId,
    'Consumed on a committed maintenance transaction',
    part.catalog_number,
    actor.id,
    createdAt,]);
  const hasInterval = rule.lap_interval !== null || rule.engine_hour_interval !== null || rule.calendar_interval_days !== null;
  if (!hasInterval) return;
  db.run(
    `INSERT INTO service_baselines (
      id, rule_id, vehicle_id, position, baseline_laps, baseline_engine_hours, baseline_date,
      established_by_transaction_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  [newId(),
    rule.id,
    vehicleId,
    position,
    rule.lap_interval === null ? null : readingOrNull(body.lapReading),
    rule.engine_hour_interval === null ? null : readingOrNull(body.engineHoursReading),
    body.performedAt,
    transactionId,
    createdAt,]);
}

function loadLink(db: Store, partId: string): PartLink | undefined {
  return one<PartLink>(
    db,
    'SELECT id, catalog_number, kit_kind, category_id, tracking_class FROM parts WHERE id = ?',
    [partId],
  );
}

function quantityProblem(tracking: Tracking, quantity: unknown): string | null {
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0) {
    return 'quantity must be a positive number. It is not defaulted.';
  }
  if (tracking === 'counted' && !Number.isInteger(quantity)) {
    return 'A counted part consumes a positive whole number of units. A fraction is rejected.';
  }
  if (tracking === 'serialized' && quantity !== 1) return 'A serialized unit consumes quantity 1.';
  return null;
}

function componentProblem(db: Store, componentId: string, partId: string): string | null {
  const component = one<{ part_id: string; status: string; kit_id: string | null }>(
    db,
    'SELECT part_id, status, kit_id FROM components WHERE id = ?',
    [componentId],
  );
  if (!component) return 'Component was not found.';
  if (component.kit_id) return 'That component belongs to a sealed set.';
  if (component.part_id !== partId) return 'That component is a different part.';
  if (component.status !== 'in_stock') return 'The new component must be in stock.';
  return null;
}

function readingOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function partHasStockOrMovements(db: Store, partId: string): boolean {
  const movements = one<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM stock_movements WHERE part_id = ?', [partId]);
  const components = one<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM components WHERE part_id = ?', [partId]);
  const kits = one<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM kits WHERE part_id = ?', [partId]);
  return (movements?.c ?? 0) > 0 || (components?.c ?? 0) > 0 || (kits?.c ?? 0) > 0 || onHand(db, partId) !== 0;
}

export function validateTopUpPayload(db: Store, payload: unknown, rule: RuleLike): string | null {
  const body = asRecord(payload);
  if (!body) return 'Transaction payload must be an object.';
  if (body.kitId || body.studs || body.wheel) {
    return 'A top-up is not a sealed stud set. Stud positions and stud sets stay on the existing stud transaction.';
  }
  if (body.componentId || body.oldComponentId) return 'A top-up is not an installation. It does not take a component id.';
  if (typeof body.partId !== 'string' || !body.partId) return 'partId is required.';
  const part = one<PartLink & { unit_of_measure: string }>(
    db,
    'SELECT id, catalog_number, kit_kind, category_id, tracking_class, unit_of_measure FROM parts WHERE id = ?',
    [body.partId],
  );
  if (!part) return 'Part was not found.';
  if (part.kit_kind === 'sealed_stud_set') return 'Wheel-stud sets keep the existing sealed-set rules.';
  if (part.tracking_class !== 'bulk') return 'A top-up is only for a bulk fluid. Counted and serialized parts stay on installation records.';
  assertCatalogApprovedForConsume(db, part.id);
  if (!part.category_id) return 'The part has no category tracking class.';
  if (!rule.part_id && !rule.category) return 'The rule is not linked to a part or category, so it cannot record a top-up.';
  if (rule.part_id && rule.part_id !== part.id) return 'The part does not match the part on the maintenance rule.';
  if (rule.category && rule.category !== part.category_id) return 'The part category does not match the maintenance rule.';
  if (typeof body.position !== 'string' || !body.position.trim()) return 'position is required.';
  if (STUD_SLOT.test(body.position.trim())) return 'That position is a wheel-stud slot. Use a different position for this fluid.';
  if (typeof body.quantity !== 'number' || !Number.isFinite(body.quantity) || body.quantity <= 0) {
    return 'quantity must be a positive number. A bulk top-up may be a fraction. It is not defaulted.';
  }
  if (typeof body.unit !== 'string' || body.unit.trim() !== part.unit_of_measure) {
    return 'unit must match the part unit of measure. A top-up does not invent a unit.';
  }
  if (onHand(db, part.id) < body.quantity) return 'Not enough stock is on hand. Nothing was consumed.';
  return null;
}

export function applyTopUp(db: Store, actor: User, transactionId: string, payload: unknown, vehicleId: string): void {
  const body = asRecord(payload);
  if (!body) throw new AppError(422, 'Transaction payload must be an object.', 'incomplete_transaction');
  const part = one<PartLink & { unit_of_measure: string }>(
    db,
    'SELECT id, catalog_number, kit_kind, category_id, tracking_class, unit_of_measure FROM parts WHERE id = ?',
    [String(body.partId)],
  );
  if (!part || part.tracking_class !== 'bulk') throw new AppError(422, 'A top-up is only for a bulk fluid.', 'incomplete_transaction');
  assertCatalogApprovedForConsume(db, part.id);
  const committed = one<{ status: string }>(db, 'SELECT status FROM maintenance_transactions WHERE id = ?', [transactionId]);
  if (committed?.status !== 'committed') {
    throw new AppError(422, 'Stock changes only when the maintenance transaction commits.', 'incomplete_transaction');
  }
  const createdAt = nowIso();
  db.run(
    `INSERT INTO top_ups (
      id, maintenance_transaction_id, part_id, vehicle_id, position, quantity, unit, notes,
      recorded_by_user_id, performed_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      newId(),
      transactionId,
      part.id,
      vehicleId,
      String(body.position).trim(),
      Number(body.quantity),
      part.unit_of_measure,
      typeof body.notes === 'string' ? body.notes : '',
      actor.id,
      body.performedAt,
      createdAt,
    ],
  );
  db.run(
    `INSERT INTO stock_movements (
      id, part_id, kit_id, movement_type, quantity_delta, authorized_negative_exception, exception_reason,
      maintenance_transaction_id, notes, catalog_number_snapshot, actor_user_id, created_at
    ) VALUES (?, ?, NULL, 'consume', ?, 0, NULL, ?, ?, ?, ?, ?)`,
    [newId(), part.id, -Number(body.quantity), transactionId, 'Consumed on a committed fluid top-up', part.catalog_number, actor.id, createdAt],
  );
}

export function listTopUps(db: Store) {
  return many(db, 'SELECT * FROM top_ups ORDER BY created_at');
}
