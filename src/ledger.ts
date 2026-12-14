import { createHash } from 'node:crypto';
import type { Store } from './db.ts';
import { audit } from './audit.ts';
import type { User } from './auth.ts';
import { assertAdmin } from './auth.ts';
import { newId, nowIso, one, withTransaction } from './db.ts';
import { AppError } from './errors.ts';
import { assertCatalogApproved, assertCatalogApprovedForConsume, getKit, getPart, onHand } from './inventory.ts';

const CORNERS = ['LF', 'RF', 'LR', 'RR'] as const;
export type WheelCorner = (typeof CORNERS)[number];
export const PENDING_DISPOSITION = 'removed - pending disposition';

export type MovementRow = {
  id: string;
  part_id: string;
  kit_id: string | null;
  stock_unit_id: string | null;
  movement_type: string;
  quantity_delta: number;
  reason_code: string | null;
  reason_text: string | null;
  related_movement_id: string | null;
  related_stock_event_id: string | null;
  idempotency_key: string | null;
  maintenance_transaction_id: string | null;
  actor_user_id: string;
  created_at: string;
  notes: string;
};

export type StockUnitRow = {
  id: string;
  part_id: string;
  tracking_class: string;
  state: string;
  group_id: string | null;
  quantity_remaining: number | null;
  capacity: number | null;
  unit_code: string | null;
  usage_count: number | null;
  usage_label: string | null;
  condition: 'new' | 'used' | null;
  location_note: string;
  received_at: string;
  notes: string;
  created_at: string;
  updated_at: string;
};

type StockEventRow = {
  id: string;
  stock_unit_id: string | null;
  kit_id: string | null;
  related_movement_id: string | null;
  event_kind: string;
  wheel_corner: string | null;
  occurred_at: string;
};

function requestHash(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function requireText(value: string, label: string): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) throw new AppError(400, `${label} is required.`, 'validation');
  return trimmed;
}

function refuse(
  db: Store,
  actor: User,
  action: string,
  entityId: string,
  status: number,
  message: string,
  code: string,
): never {
  audit(db, {
    actorUserId: actor.id,
    action,
    entityType: 'stock_movement',
    entityId,
    after: { status, reason: message },
  });
  throw new AppError(status, message, code);
}

function requireAdministrator(db: Store, actor: User, action: string, entityId: string, message: string): void {
  if (actor.role !== 'administrator') refuse(db, actor, action, entityId, 403, message, 'forbidden');
}

/** A correction is allowed only for a bag that is still exactly consumed, with nothing after that consume. */
function correctionBlockReason(db: Store, kitId: string, consumeId: string): string | null {
  const kit = getKit(db, kitId);
  if (kit.status !== 'consumed') {
    return 'A consume correction is allowed only while the bag is consumed.';
  }
  if (kitHasInstallEvent(db, kitId)) {
    return 'Scrap is the only exit after an installation.';
  }
  const later = one<{ id: string }>(
    db,
    `SELECT id FROM stock_movements
     WHERE kit_id = ? AND id != ?
       AND movement_type != 'receive'
       AND created_at >= (SELECT created_at FROM stock_movements WHERE id = ?)`,
    [kitId, consumeId, consumeId],
  );
  if (later) return 'A consume correction is not allowed after another movement on that bag.';
  return null;
}

function replay(db: Store, idempotencyKey: string, hash: string): MovementRow | undefined {
  const existing = one<MovementRow & { request_hash: string | null }>(
    db,
    'SELECT * FROM stock_movements WHERE idempotency_key = ?',
    [idempotencyKey],
  );
  if (!existing) return undefined;
  if (existing.request_hash !== hash) {
    throw new AppError(409, 'That idempotency key was already used for a different request.', 'idempotency_conflict');
  }
  return existing;
}

function movement(db: Store, id: string): MovementRow {
  const row = one<MovementRow>(db, 'SELECT * FROM stock_movements WHERE id = ?', [id]);
  if (!row) throw new AppError(404, 'Stock movement was not found.', 'not_found');
  return row;
}

function stockUnit(db: Store, id: string): StockUnitRow {
  const row = one<StockUnitRow>(db, 'SELECT * FROM stock_units WHERE id = ?', [id]);
  if (!row) throw new AppError(404, 'Stock unit was not found.', 'not_found');
  return row;
}

function committedJob(
  db: Store,
  actor: User,
  vehicleId: string,
  idempotencyKey: string,
  payload: unknown,
): string {
  const vehicle = one(db, 'SELECT id FROM vehicles WHERE id = ?', [vehicleId]);
  if (!vehicle) throw new AppError(404, 'Vehicle was not found.', 'not_found');
  const id = newId();
  const at = nowIso();
  db.run(
    `INSERT INTO maintenance_transactions (
      id, idempotency_key, vehicle_id, rule_id, kind, status, payload_json, recorded_signoffs_json,
      created_by_user_id, created_at, committed_at, committed_by_user_id
    ) VALUES (?, ?, ?, NULL, 'replacement', 'committed', ?, '[]', ?, ?, ?, ?)`,
    [id, idempotencyKey, vehicleId, JSON.stringify(payload), actor.id, at, at, actor.id],
  );
  return id;
}

function insertMovement(
  db: Store,
  row: {
    id: string;
    partId: string;
    kitId: string | null;
    stockUnitId: string | null;
    movementType: string;
    quantityDelta: number;
    maintenanceTransactionId: string | null;
    reasonCode: string;
    reasonText: string;
    relatedMovementId: string | null;
    relatedStockEventId: string | null;
    idempotencyKey: string;
    requestHash: string;
    notes: string;
    actorId: string;
    createdAt: string;
  },
): void {
  const projected = onHand(db, row.partId) + row.quantityDelta;
  if (projected < 0) {
    throw new AppError(409, 'That movement would make stock negative.', 'negative_stock');
  }
  db.run(
    `INSERT INTO stock_movements (
      id, part_id, kit_id, stock_unit_id, movement_type, quantity_delta, authorized_negative_exception,
      exception_reason, maintenance_transaction_id, reason_code, reason_text, related_movement_id,
      related_stock_event_id, idempotency_key, request_hash, notes, actor_user_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.id,
      row.partId,
      row.kitId,
      row.stockUnitId,
      row.movementType,
      row.quantityDelta,
      row.maintenanceTransactionId,
      row.reasonCode,
      row.reasonText,
      row.relatedMovementId,
      row.relatedStockEventId,
      row.idempotencyKey,
      row.requestHash,
      row.notes,
      row.actorId,
      row.createdAt,
    ],
  );
}

export function serializedOnHand(db: Store, partId: string): number {
  const row = one<{ c: number }>(
    db,
    `SELECT COUNT(*) AS c FROM stock_units WHERE part_id = ? AND state = 'in_stock'`,
    [partId],
  );
  return row?.c ?? 0;
}

function installedCorner(db: Store, stockUnitId: string): string | null {
  const row = one<{ wheel_corner: string | null }>(
    db,
    `SELECT wheel_corner FROM stock_events
     WHERE stock_unit_id = ? AND event_kind = 'installation'
     ORDER BY occurred_at DESC, id DESC
     LIMIT 1`,
    [stockUnitId],
  );
  return row?.wheel_corner ?? null;
}

function cornerHeldByAnotherUnit(db: Store, vehicleId: string, corner: string, exceptUnitId: string): boolean {
  const row = one<{ id: string }>(
    db,
    `SELECT u.id
     FROM stock_units u
     WHERE u.state = 'installed' AND u.id != ?
       AND EXISTS (
         SELECT 1 FROM stock_events e
         WHERE e.stock_unit_id = u.id
           AND e.event_kind = 'installation'
           AND e.vehicle_id = ?
           AND e.wheel_corner = ?
           AND e.occurred_at = (
             SELECT MAX(e2.occurred_at) FROM stock_events e2
             WHERE e2.stock_unit_id = u.id AND e2.event_kind = 'installation'
           )
       )`,
    [exceptUnitId, vehicleId, corner],
  );
  return Boolean(row);
}

export function kitHasInstallEvent(db: Store, kitId: string): boolean {
  const event = one(db, `SELECT id FROM stock_events WHERE kit_id = ? AND event_kind = 'installation'`, [kitId]);
  if (event) return true;
  const installed = one(
    db,
    `SELECT id FROM installations WHERE kit_id = ?`,
    [kitId],
  );
  return Boolean(installed);
}

export function recordKitInstallEvent(
  db: Store,
  input: {
    kitId: string;
    partId: string;
    vehicleId: string;
    wheelCorner: string;
    maintenanceTransactionId: string;
    consumeMovementId: string;
    actorId: string;
    occurredAt: string;
    performedAt: string;
  },
): void {
  db.run(
    `INSERT INTO stock_events (
      id, maintenance_transaction_id, stock_unit_id, kit_id, related_movement_id, history_unknown, part_id,
      vehicle_id, event_kind, wheel_corner, position_note, removal_reason_code, removal_reason_detail, disposition,
      occurred_at, performed_at, committed_by_user_id, technician_user_id
    ) VALUES (?, ?, NULL, ?, ?, 0, ?, ?, 'installation', ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
    [
      newId(),
      input.maintenanceTransactionId,
      input.kitId,
      input.consumeMovementId,
      input.partId,
      input.vehicleId,
      input.wheelCorner,
      input.occurredAt,
      input.performedAt,
      input.actorId,
      input.actorId,
    ],
  );
}

/** Consume one sealed bag inside a committed job without an installation event. */
export function consumeSealedKit(
  db: Store,
  actor: User,
  input: { idempotencyKey: string; kitId: string; vehicleId: string; reasonCode: string; reasonText: string },
): MovementRow {
  const key = requireText(input.idempotencyKey, 'idempotencyKey');
  const reasonCode = requireText(input.reasonCode, 'reasonCode');
  const reasonText = requireText(input.reasonText, 'reasonText');
  if (reasonCode === 'consume_correction') {
    throw new AppError(400, 'consume_correction is only an adjust, not a consume.', 'validation');
  }
  const hash = requestHash({ op: 'consume_sealed_kit', ...input, reasonCode, reasonText, idempotencyKey: key });
  const kit = getKit(db, input.kitId);
  const part = getPart(db, kit.part_id);
  if (part.kit_kind !== 'sealed_stud_set') {
    throw new AppError(400, 'That part is not a sealed stud set.', 'validation');
  }
  if (kit.status !== 'sealed') {
    throw new AppError(409, 'Only a sealed bag can be consumed this way.', 'conflict');
  }
  assertCatalogApprovedForConsume(db, part.id);
  let id = '';
  withTransaction(db, () => {
    const again = replay(db, key, hash);
    if (again) {
      id = again.id;
      return;
    }
    const fresh = getKit(db, kit.id);
    if (fresh.status !== 'sealed') throw new AppError(409, 'Only a sealed bag can be consumed this way.', 'conflict');
    assertCatalogApprovedForConsume(db, part.id);
    const at = nowIso();
    const jobId = committedJob(db, actor, input.vehicleId, `${key}:commit`, {
      inventoryKind: 'sealed_kit_consume',
      kitId: kit.id,
    });
    id = newId();
    insertMovement(db, {
      id,
      partId: part.id,
      kitId: kit.id,
      stockUnitId: null,
      movementType: 'consume',
      quantityDelta: -1,
      maintenanceTransactionId: jobId,
      reasonCode,
      reasonText,
      relatedMovementId: null,
      relatedStockEventId: null,
      idempotencyKey: key,
      requestHash: hash,
      notes: reasonText,
      actorId: actor.id,
      createdAt: at,
    });
    db.run(
      `UPDATE kits
       SET status = 'consumed', consumed_at = ?, consumed_by_transaction_id = ?, updated_at = ?
       WHERE id = ? AND status = 'sealed'`,
      [at, jobId, at, kit.id],
    );
    audit(db, {
      actorUserId: actor.id,
      action: 'sealed_kit_consumed',
      entityType: 'kit',
      entityId: kit.id,
      after: { status: 'consumed', movementId: id },
    });
  });
  return movement(db, id);
}

export function postConsumeCorrection(
  db: Store,
  actor: User,
  input: { idempotencyKey: string; relatedMovementId: string; reasonText: string; quantityDelta?: number },
): MovementRow {
  requireAdministrator(db, actor, 'consume_correction_rejected', input.relatedMovementId ?? 'stock', 'Only an administrator can post a consume correction.');
  const key = requireText(input.idempotencyKey, 'idempotencyKey');
  const reasonText = requireText(input.reasonText, 'reasonText');
  const relatedId = input.relatedMovementId?.trim() ?? '';
  if (!relatedId) {
    refuse(db, actor, 'consume_correction_rejected', 'stock', 400, 'relatedMovementId is required.', 'validation');
  }
  const hash = requestHash({
    op: 'consume_correction',
    idempotencyKey: key,
    relatedMovementId: relatedId,
    reasonText,
  });
  const consumeRow = one<MovementRow>(db, 'SELECT * FROM stock_movements WHERE id = ?', [relatedId]);
  if (!consumeRow || consumeRow.movement_type !== 'consume' || !consumeRow.kit_id) {
    refuse(db, actor, 'consume_correction_rejected', relatedId, 400, 'A consume correction must name the sealed-kit consume it reverses.', 'consume_correction');
  }
  const consume = consumeRow;
  const part = getPart(db, consume.part_id);
  if (part.kit_kind !== 'sealed_stud_set') {
    throw new AppError(400, 'A consume correction applies only to a sealed kit.', 'consume_correction');
  }
  const quantity = -Number(consume.quantity_delta);
  if (!Number.isFinite(quantity) || quantity <= 0) {
    throw new AppError(400, 'The consume being reversed has no quantity to put back.', 'consume_correction');
  }
  if (input.quantityDelta !== undefined && input.quantityDelta !== quantity) {
    throw new AppError(409, 'A consume correction reverses the whole kit and cannot exceed that consume.', 'consume_correction');
  }
  const blocked = correctionBlockReason(db, consume.kit_id, consume.id);
  if (blocked) {
    const replayed = one<MovementRow & { request_hash: string | null }>(
      db,
      'SELECT * FROM stock_movements WHERE idempotency_key = ?',
      [key],
    );
    if (!replayed || replayed.request_hash !== hash) {
      throw new AppError(409, blocked, 'consume_correction');
    }
  }
  let id = '';
  withTransaction(db, () => {
    const again = replay(db, key, hash);
    if (again) {
      id = again.id;
      return;
    }
    const blockedAgain = correctionBlockReason(db, consume.kit_id!, consume.id);
    if (blockedAgain) throw new AppError(409, blockedAgain, 'consume_correction');
    const duplicate = one(
      db,
      `SELECT id FROM stock_movements WHERE reason_code = 'consume_correction' AND kit_id = ?`,
      [consume.kit_id],
    );
    if (duplicate) throw new AppError(409, 'That kit already has a consume correction.', 'consume_correction');
    const at = nowIso();
    id = newId();
    insertMovement(db, {
      id,
      partId: consume.part_id,
      kitId: consume.kit_id,
      stockUnitId: null,
      movementType: 'adjust',
      quantityDelta: quantity,
      maintenanceTransactionId: null,
      reasonCode: 'consume_correction',
      reasonText,
      relatedMovementId: consume.id,
      relatedStockEventId: null,
      idempotencyKey: key,
      requestHash: hash,
      notes: reasonText,
      actorId: actor.id,
      createdAt: at,
    });
    db.run(
      `UPDATE kits
       SET status = 'sealed', consumed_at = NULL, consumed_by_transaction_id = NULL, updated_at = ?
       WHERE id = ?`,
      [at, consume.kit_id],
    );
    audit(db, {
      actorUserId: actor.id,
      action: 'consume_correction',
      entityType: 'stock_movement',
      entityId: id,
      after: { kitId: consume.kit_id, relatedMovementId: consume.id, quantityDelta: quantity, reasonText },
    });
  });
  return movement(db, id);
}

export function scrapStock(
  db: Store,
  actor: User,
  input: {
    idempotencyKey: string;
    reasonCode: string;
    reasonText: string;
    kitId?: string | null;
    stockUnitId?: string | null;
  },
): MovementRow {
  requireAdministrator(db, actor, 'stock_scrap_rejected', input.kitId ?? input.stockUnitId ?? 'stock', 'Only an administrator can scrap stock.');
  const key = requireText(input.idempotencyKey, 'idempotencyKey');
  const reasonCode = requireText(input.reasonCode, 'reasonCode');
  const reasonText = requireText(input.reasonText, 'reasonText');
  if (reasonCode === 'consume_correction') {
    throw new AppError(400, 'consume_correction cannot scrap stock.', 'validation');
  }
  const hash = requestHash({ op: 'scrap', idempotencyKey: key, reasonCode, reasonText, kitId: input.kitId ?? null, stockUnitId: input.stockUnitId ?? null });
  let id = '';
  withTransaction(db, () => {
    const again = replay(db, key, hash);
    if (again) {
      id = again.id;
      return;
    }
    const at = nowIso();
    id = newId();
    if (input.kitId) {
      const kit = getKit(db, input.kitId);
      const part = getPart(db, kit.part_id);
      if (part.kit_kind !== 'sealed_stud_set') {
        throw new AppError(400, 'That kit is not a sealed stud set.', 'validation');
      }
      if (kit.status === 'scrapped') throw new AppError(409, 'That bag is already scrapped.', 'conflict');
      const installed = kitHasInstallEvent(db, kit.id) || kit.status === 'consumed';
      const delta = installed ? 0 : -1;
      insertMovement(db, {
        id,
        partId: part.id,
        kitId: kit.id,
        stockUnitId: null,
        movementType: 'scrap',
        quantityDelta: delta,
        maintenanceTransactionId: null,
        reasonCode,
        reasonText,
        relatedMovementId: null,
        relatedStockEventId: null,
        idempotencyKey: key,
        requestHash: hash,
        notes: reasonText,
        actorId: actor.id,
        createdAt: at,
      });
      db.run(`UPDATE kits SET status = 'scrapped', updated_at = ? WHERE id = ?`, [at, kit.id]);
      audit(db, {
        actorUserId: actor.id,
        action: 'stock_scrapped',
        entityType: 'kit',
        entityId: kit.id,
        after: { movementId: id, quantityDelta: delta, status: 'scrapped' },
      });
      return;
    }
    if (!input.stockUnitId) throw new AppError(400, 'Name a kit or a serialized unit to scrap.', 'validation');
    const unit = stockUnit(db, input.stockUnitId);
    if (unit.tracking_class !== 'serialized') {
      throw new AppError(400, 'Only a serialized unit can be scrapped this way.', 'validation');
    }
    if (unit.state !== PENDING_DISPOSITION) {
      throw new AppError(409, 'A serialized unit can be scrapped only from removed - pending disposition.', 'pending_disposition');
    }
    insertMovement(db, {
      id,
      partId: unit.part_id,
      kitId: null,
      stockUnitId: unit.id,
      movementType: 'scrap',
      quantityDelta: 0,
      maintenanceTransactionId: null,
      reasonCode,
      reasonText,
      relatedMovementId: null,
      relatedStockEventId: null,
      idempotencyKey: key,
      requestHash: hash,
      notes: reasonText,
      actorId: actor.id,
      createdAt: at,
    });
    db.run(`UPDATE stock_units SET state = 'scrapped', updated_at = ? WHERE id = ?`, [at, unit.id]);
    audit(db, {
      actorUserId: actor.id,
      action: 'stock_scrapped',
      entityType: 'stock_unit',
      entityId: unit.id,
      after: { movementId: id, quantityDelta: 0, status: 'scrapped' },
    });
  });
  return movement(db, id);
}

function returnedQuantity(db: Store, consumeId: string): number {
  const row = one<{ qty: number }>(
    db,
    `SELECT COALESCE(SUM(quantity_delta), 0) AS qty
     FROM stock_movements
     WHERE movement_type = 'return' AND related_movement_id = ?`,
    [consumeId],
  );
  return row?.qty ?? 0;
}

export function returnStock(
  db: Store,
  actor: User,
  input: {
    idempotencyKey: string;
    quantityDelta: number;
    relatedMovementId: string;
    relatedStockEventId?: string | null;
    stockUnitId?: string | null;
    reasonCode: string;
    reasonText: string;
  },
): MovementRow {
  requireAdministrator(db, actor, 'stock_return_rejected', input.relatedMovementId ?? 'stock', 'Only an administrator can return stock.');
  const key = requireText(input.idempotencyKey, 'idempotencyKey');
  const reasonCode = requireText(input.reasonCode, 'reasonCode');
  const reasonText = requireText(input.reasonText, 'reasonText');
  const relatedId = input.relatedMovementId?.trim() ?? '';
  if (!relatedId) {
    refuse(db, actor, 'stock_return_rejected', 'stock', 400, 'relatedMovementId is required.', 'validation');
  }
  if (reasonCode === 'consume_correction') {
    throw new AppError(400, 'A sealed kit is not returned. Use a consume correction.', 'sealed_kit_return');
  }
  if (!Number.isFinite(input.quantityDelta) || input.quantityDelta <= 0) {
    throw new AppError(400, 'A return quantity must be positive.', 'validation');
  }
  const hash = requestHash({
    op: 'return',
    idempotencyKey: key,
    quantityDelta: input.quantityDelta,
    relatedMovementId: relatedId,
    relatedStockEventId: input.relatedStockEventId ?? null,
    stockUnitId: input.stockUnitId ?? null,
    reasonCode,
    reasonText,
  });
  const consumeRow = one<MovementRow>(db, 'SELECT * FROM stock_movements WHERE id = ?', [relatedId]);
  if (!consumeRow) {
    refuse(db, actor, 'stock_return_rejected', relatedId, 404, 'Stock movement was not found.', 'not_found');
  }
  if (consumeRow.movement_type !== 'consume') {
    refuse(db, actor, 'stock_return_rejected', relatedId, 400, 'A return must name the consume it reverses.', 'return_reference');
  }
  const consume = consumeRow;
  const part = getPart(db, consume.part_id);
  if (part.kit_kind === 'sealed_stud_set' || consume.kit_id) {
    throw new AppError(409, 'A sealed kit cannot be returned.', 'sealed_kit_return');
  }
  if (consume.stock_unit_id || input.stockUnitId) {
    const namedUnit = input.stockUnitId ?? consume.stock_unit_id;
    if (!namedUnit || namedUnit !== consume.stock_unit_id) {
      refuse(db, actor, 'stock_return_rejected', relatedId, 400, 'A serialized return must name the unit on that consume.', 'cycle_mismatch');
    }
    const relatedEventId = input.relatedStockEventId?.trim() ?? '';
    if (!relatedEventId) {
      refuse(db, actor, 'stock_return_rejected', relatedId, 400, 'A serialized return must name the removal from its current cycle.', 'return_reference');
    }
    const removal = one<StockEventRow>(db, 'SELECT * FROM stock_events WHERE id = ?', [relatedEventId]);
    if (!removal || removal.event_kind !== 'removal' || removal.stock_unit_id !== namedUnit) {
      refuse(db, actor, 'stock_return_rejected', relatedEventId, 400, 'That removal is not the removal for this unit.', 'cycle_mismatch');
    }
  }
  let id = '';
  withTransaction(db, () => {
    const again = replay(db, key, hash);
    if (again) {
      id = again.id;
      return;
    }
    let stockUnitId = input.stockUnitId ?? null;
    let relatedEventId = input.relatedStockEventId ?? null;
    if (consume.stock_unit_id || stockUnitId) {
      stockUnitId = stockUnitId ?? consume.stock_unit_id;
      if (!stockUnitId || stockUnitId !== consume.stock_unit_id) {
        throw new AppError(400, 'A serialized return must name the unit on that consume.', 'cycle_mismatch');
      }
      const unit = stockUnit(db, stockUnitId);
      if (!relatedEventId) {
        throw new AppError(400, 'A serialized return must name the removal from its current cycle.', 'return_reference');
      }
      const removal = one<StockEventRow>(db, 'SELECT * FROM stock_events WHERE id = ?', [relatedEventId]);
      if (!removal || removal.event_kind !== 'removal' || removal.stock_unit_id !== unit.id) {
        throw new AppError(400, 'That removal is not the removal for this unit.', 'cycle_mismatch');
      }
      if (removal.related_movement_id !== consume.id) {
        throw new AppError(400, 'That removal does not belong to the named consume.', 'cycle_mismatch');
      }
      const prior = one(
        db,
        `SELECT id FROM stock_movements
         WHERE movement_type = 'return'
           AND (related_movement_id = ? OR related_stock_event_id = ?)`,
        [consume.id, removal.id],
      );
      if (prior) throw new AppError(409, 'That consume or removal was already returned.', 'double_return');
      const latestConsume = one<{ id: string }>(
        db,
        `SELECT id FROM stock_movements
         WHERE movement_type = 'consume' AND stock_unit_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [unit.id],
      );
      if (!latestConsume || latestConsume.id !== consume.id) {
        throw new AppError(409, 'A serialized return must name the current cycle.', 'cycle_mismatch');
      }
      if (unit.state !== PENDING_DISPOSITION) {
        throw new AppError(409, 'A serialized unit is returned only from removed - pending disposition.', 'pending_disposition');
      }
      const taken = -Number(consume.quantity_delta);
      const already = returnedQuantity(db, consume.id);
      if (input.quantityDelta > taken - already) {
        throw new AppError(409, 'That return is more than the consume still has out.', 'over_return');
      }
      const at = nowIso();
      id = newId();
      insertMovement(db, {
        id,
        partId: unit.part_id,
        kitId: null,
        stockUnitId: unit.id,
        movementType: 'return',
        quantityDelta: input.quantityDelta,
        maintenanceTransactionId: null,
        reasonCode,
        reasonText,
        relatedMovementId: consume.id,
        relatedStockEventId: removal.id,
        idempotencyKey: key,
        requestHash: hash,
        notes: reasonText,
        actorId: actor.id,
        createdAt: at,
      });
      db.run(
        `UPDATE stock_units SET state = 'in_stock', condition = 'used', updated_at = ? WHERE id = ?`,
        [at, unit.id],
      );
      audit(db, {
        actorUserId: actor.id,
        action: 'stock_returned',
        entityType: 'stock_unit',
        entityId: unit.id,
        after: { movementId: id, condition: 'used', state: 'in_stock', relatedMovementId: consume.id, relatedStockEventId: removal.id },
      });
      return;
    }
    if (relatedEventId) {
      throw new AppError(400, 'A counted or bulk return does not name a removal.', 'validation');
    }
    const taken = -Number(consume.quantity_delta);
    const already = returnedQuantity(db, consume.id);
    if (input.quantityDelta > taken - already) {
      throw new AppError(409, 'That return is more than the consume still has out.', 'over_return');
    }
    const at = nowIso();
    id = newId();
    insertMovement(db, {
      id,
      partId: part.id,
      kitId: null,
      stockUnitId: null,
      movementType: 'return',
      quantityDelta: input.quantityDelta,
      maintenanceTransactionId: null,
      reasonCode,
      reasonText,
      relatedMovementId: consume.id,
      relatedStockEventId: null,
      idempotencyKey: key,
      requestHash: hash,
      notes: reasonText,
      actorId: actor.id,
      createdAt: at,
    });
    audit(db, {
      actorUserId: actor.id,
      action: 'stock_returned',
      entityType: 'part',
      entityId: part.id,
      after: { movementId: id, quantityDelta: input.quantityDelta, relatedMovementId: consume.id },
    });
  });
  return movement(db, id);
}

export function receiveSerializedUnit(
  db: Store,
  actor: User,
  input: {
    idempotencyKey: string;
    partId: string;
    condition: 'new' | 'used';
    reasonCode: string;
    reasonText: string;
    usageCount?: number | null;
    usageLabel?: string | null;
    groupId?: string | null;
  },
): { unit: StockUnitRow; movement: MovementRow } {
  assertAdmin(actor, 'Only an administrator can receive stock.');
  const key = requireText(input.idempotencyKey, 'idempotencyKey');
  const reasonCode = requireText(input.reasonCode, 'reasonCode');
  const reasonText = requireText(input.reasonText, 'reasonText');
  if (input.condition !== 'new' && input.condition !== 'used') {
    throw new AppError(400, 'condition must be new or used.', 'validation');
  }
  if (input.usageCount === 0) throw new AppError(400, 'usage_count must not be set to 0. Leave it blank when it is not recorded.', 'validation');
  const part = getPart(db, input.partId);
  if (part.kit_kind === 'sealed_stud_set') {
    throw new AppError(400, 'Sealed stud sets are received as kits.', 'validation');
  }
  assertCatalogApproved(db, part.id, 'received');
  const hash = requestHash({ op: 'receive_serialized', ...input, idempotencyKey: key, reasonCode, reasonText });
  let unitId = '';
  let movementId = '';
  withTransaction(db, () => {
    const again = replay(db, key, hash);
    if (again) {
      movementId = again.id;
      unitId = again.stock_unit_id ?? '';
      return;
    }
    const at = nowIso();
    unitId = newId();
    movementId = newId();
    db.run(
      `INSERT INTO stock_units (
        id, part_id, tracking_class, state, group_id, quantity_remaining, capacity, unit_code,
        usage_count, usage_label, condition, location_note, received_at, notes, created_at, updated_at
      ) VALUES (?, ?, 'serialized', 'in_stock', ?, NULL, NULL, NULL, ?, ?, ?, '', ?, ?, ?, ?)`,
      [
        unitId,
        part.id,
        input.groupId ?? null,
        input.usageCount ?? null,
        input.usageLabel ?? null,
        input.condition,
        at,
        '',
        at,
        at,
      ],
    );
    insertMovement(db, {
      id: movementId,
      partId: part.id,
      kitId: null,
      stockUnitId: unitId,
      movementType: 'receive',
      quantityDelta: 1,
      maintenanceTransactionId: null,
      reasonCode,
      reasonText,
      relatedMovementId: null,
      relatedStockEventId: null,
      idempotencyKey: key,
      requestHash: hash,
      notes: reasonText,
      actorId: actor.id,
      createdAt: at,
    });
    audit(db, {
      actorUserId: actor.id,
      action: 'serialized_received',
      entityType: 'stock_unit',
      entityId: unitId,
      after: { state: 'in_stock', condition: input.condition, movementId },
    });
  });
  return { unit: stockUnit(db, unitId), movement: movement(db, movementId) };
}

export function consumeSerializedUnit(
  db: Store,
  actor: User,
  input: {
    idempotencyKey: string;
    stockUnitId: string;
    vehicleId: string;
    wheelCorner: WheelCorner;
    reasonCode: string;
    reasonText: string;
  },
): MovementRow {
  const key = requireText(input.idempotencyKey, 'idempotencyKey');
  const reasonCode = requireText(input.reasonCode, 'reasonCode');
  const reasonText = requireText(input.reasonText, 'reasonText');
  if (!CORNERS.includes(input.wheelCorner)) throw new AppError(400, 'wheelCorner must be LF, RF, LR, or RR.', 'validation');
  const hash = requestHash({ op: 'consume_serialized', ...input, idempotencyKey: key, reasonCode, reasonText });
  const unit = stockUnit(db, input.stockUnitId);
  if (unit.state !== 'in_stock') throw new AppError(409, 'Only an in-stock unit can be consumed.', 'conflict');
  assertCatalogApprovedForConsume(db, unit.part_id);
  if (cornerHeldByAnotherUnit(db, input.vehicleId, input.wheelCorner, unit.id)) {
    throw new AppError(409, 'That corner already has a serialized unit installed.', 'conflict');
  }
  let id = '';
  withTransaction(db, () => {
    const again = replay(db, key, hash);
    if (again) {
      id = again.id;
      return;
    }
    const fresh = stockUnit(db, unit.id);
    if (fresh.state !== 'in_stock') throw new AppError(409, 'Only an in-stock unit can be consumed.', 'conflict');
    assertCatalogApprovedForConsume(db, fresh.part_id);
    if (cornerHeldByAnotherUnit(db, input.vehicleId, input.wheelCorner, fresh.id)) {
      throw new AppError(409, 'That corner already has a serialized unit installed.', 'conflict');
    }
    const at = nowIso();
    const jobId = committedJob(db, actor, input.vehicleId, `${key}:commit`, {
      inventoryKind: 'serialized_consume',
      stockUnitId: unit.id,
      wheelCorner: input.wheelCorner,
    });
    id = newId();
    insertMovement(db, {
      id,
      partId: fresh.part_id,
      kitId: null,
      stockUnitId: fresh.id,
      movementType: 'consume',
      quantityDelta: -1,
      maintenanceTransactionId: jobId,
      reasonCode,
      reasonText,
      relatedMovementId: null,
      relatedStockEventId: null,
      idempotencyKey: key,
      requestHash: hash,
      notes: reasonText,
      actorId: actor.id,
      createdAt: at,
    });
    db.run(
      `INSERT INTO stock_events (
        id, maintenance_transaction_id, stock_unit_id, kit_id, related_movement_id, history_unknown, part_id,
        vehicle_id, event_kind, wheel_corner, position_note, removal_reason_code, removal_reason_detail, disposition,
        occurred_at, performed_at, committed_by_user_id, technician_user_id
      ) VALUES (?, ?, ?, NULL, ?, 0, ?, ?, 'installation', ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
      [newId(), jobId, fresh.id, id, fresh.part_id, input.vehicleId, input.wheelCorner, at, at, actor.id, actor.id],
    );
    db.run(`UPDATE stock_units SET state = 'installed', updated_at = ? WHERE id = ?`, [at, fresh.id]);
    audit(db, {
      actorUserId: actor.id,
      action: 'serialized_consumed',
      entityType: 'stock_unit',
      entityId: fresh.id,
      after: { state: 'installed', movementId: id, wheelCorner: input.wheelCorner },
    });
  });
  return movement(db, id);
}

export function removeSerializedUnit(
  db: Store,
  actor: User,
  input: {
    idempotencyKey: string;
    stockUnitId: string;
    vehicleId: string;
    wheelCorner: WheelCorner;
    removalReasonCode: 'failure' | 'other';
    removalReasonDetail: string;
  },
): { eventId: string } {
  const key = requireText(input.idempotencyKey, 'idempotencyKey');
  const detail = requireText(input.removalReasonDetail, 'removalReasonDetail');
  if (input.removalReasonCode !== 'failure' && input.removalReasonCode !== 'other') {
    throw new AppError(400, 'removalReasonCode must be failure or other.', 'validation');
  }
  if (!CORNERS.includes(input.wheelCorner)) throw new AppError(400, 'wheelCorner must be LF, RF, LR, or RR.', 'validation');
  const unit = stockUnit(db, input.stockUnitId);
  if (unit.state !== 'installed') throw new AppError(409, 'Only an installed unit can be removed.', 'conflict');
  const consume = one<MovementRow>(
    db,
    `SELECT * FROM stock_movements
     WHERE movement_type = 'consume' AND stock_unit_id = ?
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [unit.id],
  );
  if (!consume || !consume.maintenance_transaction_id) {
    throw new AppError(409, 'That unit has no consume for this cycle.', 'conflict');
  }
  const installedOn = installedCorner(db, unit.id);
  if (installedOn !== input.wheelCorner) {
    throw new AppError(409, 'That unit is not installed on that corner.', 'conflict');
  }
  let eventId = '';
  withTransaction(db, () => {
    const fresh = stockUnit(db, unit.id);
    if (fresh.state !== 'installed') throw new AppError(409, 'Only an installed unit can be removed.', 'conflict');
    if (installedCorner(db, fresh.id) !== input.wheelCorner) {
      throw new AppError(409, 'That unit is not installed on that corner.', 'conflict');
    }
    const at = nowIso();
    const jobId = committedJob(db, actor, input.vehicleId, `${key}:commit`, {
      inventoryKind: 'serialized_removal',
      stockUnitId: unit.id,
      wheelCorner: input.wheelCorner,
    });
    eventId = newId();
    db.run(
      `INSERT INTO stock_events (
        id, maintenance_transaction_id, stock_unit_id, kit_id, related_movement_id, history_unknown, part_id,
        vehicle_id, event_kind, wheel_corner, position_note, removal_reason_code, removal_reason_detail, disposition,
        occurred_at, performed_at, committed_by_user_id, technician_user_id
      ) VALUES (?, ?, ?, NULL, ?, 0, ?, ?, 'removal', ?, NULL, ?, ?, NULL, ?, ?, ?, ?)`,
      [
        eventId,
        jobId,
        fresh.id,
        consume.id,
        fresh.part_id,
        input.vehicleId,
        input.wheelCorner,
        input.removalReasonCode,
        detail,
        at,
        at,
        actor.id,
        actor.id,
      ],
    );
    db.run(`UPDATE stock_units SET state = ?, updated_at = ? WHERE id = ?`, [PENDING_DISPOSITION, at, fresh.id]);
    audit(db, {
      actorUserId: actor.id,
      action: 'serialized_removed',
      entityType: 'stock_unit',
      entityId: fresh.id,
      after: { state: PENDING_DISPOSITION, stockEventId: eventId, wheelCorner: input.wheelCorner },
    });
  });
  return { eventId };
}

/**
 * Retired is not defined by another stock event in the spec.
 * It is an explicit audited administrator action, and only from in_stock.
 */
export function retireStockUnit(
  db: Store,
  actor: User,
  input: { idempotencyKey: string; stockUnitId: string; reasonText: string },
): MovementRow {
  assertAdmin(actor, 'Only an administrator can retire a stock unit.');
  const key = requireText(input.idempotencyKey, 'idempotencyKey');
  const reasonText = requireText(input.reasonText, 'reasonText');
  const hash = requestHash({ op: 'retire', idempotencyKey: key, stockUnitId: input.stockUnitId, reasonText });
  const unit = stockUnit(db, input.stockUnitId);
  if (unit.state === PENDING_DISPOSITION) {
    throw new AppError(409, 'Retired is not an exit from removed - pending disposition.', 'pending_disposition');
  }
  if (unit.state !== 'in_stock') {
    throw new AppError(409, 'Only an in-stock unit can be retired.', 'conflict');
  }
  let id = '';
  withTransaction(db, () => {
    const again = replay(db, key, hash);
    if (again) {
      id = again.id;
      return;
    }
    const fresh = stockUnit(db, unit.id);
    if (fresh.state !== 'in_stock') throw new AppError(409, 'Only an in-stock unit can be retired.', 'conflict');
    const at = nowIso();
    id = newId();
    insertMovement(db, {
      id,
      partId: fresh.part_id,
      kitId: null,
      stockUnitId: fresh.id,
      movementType: 'adjust',
      quantityDelta: -1,
      maintenanceTransactionId: null,
      reasonCode: 'retired',
      reasonText,
      relatedMovementId: null,
      relatedStockEventId: null,
      idempotencyKey: key,
      requestHash: hash,
      notes: reasonText,
      actorId: actor.id,
      createdAt: at,
    });
    db.run(`UPDATE stock_units SET state = 'retired', updated_at = ? WHERE id = ?`, [at, fresh.id]);
    audit(db, {
      actorUserId: actor.id,
      action: 'stock_unit_retired',
      entityType: 'stock_unit',
      entityId: fresh.id,
      after: { state: 'retired', movementId: id, reasonText },
    });
  });
  return movement(db, id);
}

export function cornersPendingDisposition(db: Store, vehicleId: string): WheelCorner[] {
  const corners: WheelCorner[] = [];
  for (const corner of CORNERS) {
    const removal = one<{ occurred_at: string }>(
      db,
      `SELECT occurred_at
       FROM stock_events
       WHERE vehicle_id = ? AND wheel_corner = ? AND event_kind = 'removal' AND stock_unit_id IS NOT NULL
       ORDER BY occurred_at DESC, id DESC
       LIMIT 1`,
      [vehicleId, corner],
    );
    if (!removal) continue;
    const replacement = one(
      db,
      `SELECT id FROM stock_events
       WHERE vehicle_id = ? AND wheel_corner = ? AND event_kind = 'installation' AND stock_unit_id IS NOT NULL
         AND occurred_at > ?`,
      [vehicleId, corner, removal.occurred_at],
    );
    if (!replacement) corners.push(corner);
  }
  return corners;
}

export function cornerReady(db: Store, vehicleId: string, corner: WheelCorner): boolean {
  return !cornersPendingDisposition(db, vehicleId).includes(corner);
}

/** Counted consume used by return tests. The job is committed in the same transaction. */
export function consumeCounted(
  db: Store,
  actor: User,
  input: { idempotencyKey: string; partId: string; vehicleId: string; quantity: number; reasonCode: string; reasonText: string },
): MovementRow {
  const key = requireText(input.idempotencyKey, 'idempotencyKey');
  const reasonCode = requireText(input.reasonCode, 'reasonCode');
  const reasonText = requireText(input.reasonText, 'reasonText');
  if (!Number.isInteger(input.quantity) || input.quantity <= 0) {
    throw new AppError(400, 'A counted consume is a positive integer.', 'validation');
  }
  const part = getPart(db, input.partId);
  if (part.kit_kind === 'sealed_stud_set') throw new AppError(400, 'A sealed kit is not counted stock.', 'validation');
  assertCatalogApprovedForConsume(db, part.id);
  const hash = requestHash({ op: 'consume_counted', ...input, idempotencyKey: key, reasonCode, reasonText });
  let id = '';
  withTransaction(db, () => {
    const again = replay(db, key, hash);
    if (again) {
      id = again.id;
      return;
    }
    if (onHand(db, part.id) - input.quantity < 0) {
      throw new AppError(409, 'That movement would make stock negative.', 'negative_stock');
    }
    assertCatalogApprovedForConsume(db, part.id);
    const at = nowIso();
    const jobId = committedJob(db, actor, input.vehicleId, `${key}:commit`, {
      inventoryKind: 'counted_consume',
      partId: part.id,
      quantity: input.quantity,
    });
    id = newId();
    insertMovement(db, {
      id,
      partId: part.id,
      kitId: null,
      stockUnitId: null,
      movementType: 'consume',
      quantityDelta: -input.quantity,
      maintenanceTransactionId: jobId,
      reasonCode,
      reasonText,
      relatedMovementId: null,
      relatedStockEventId: null,
      idempotencyKey: key,
      requestHash: hash,
      notes: reasonText,
      actorId: actor.id,
      createdAt: at,
    });
    audit(db, {
      actorUserId: actor.id,
      action: 'counted_consumed',
      entityType: 'part',
      entityId: part.id,
      after: { movementId: id, quantityDelta: -input.quantity },
    });
  });
  return movement(db, id);
}
