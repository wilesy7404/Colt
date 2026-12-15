import { createHash } from 'node:crypto';
import { audit } from './audit.ts';
import type { User } from './auth.ts';
import { INSTALL_POSITION_MAP } from './component-tree-migrate.ts';
import type { Store } from './db.ts';
import { newId, nowIso, one, rethrowSqlite, withTransaction } from './db.ts';
import { AppError } from './errors.ts';
import { seriesEventId, seriesIdForKind, type BoundaryRow } from './wear.ts';

/**
 * Input-sanity caps only. They are not wear limits, specifications, or seeded values.
 * A reading past the cap is refused so a typo cannot become the odometer high-water mark.
 */
export const MAX_ODOMETER_MILES = 1_000_000;
export const MAX_MEASUREMENT_VALUE = 10_000;

const DROPPED_KEYS = new Set(['recordedByUserId', 'measuredAt', 'createdAt', 'userId', 'actorUserId']);

type ReadingInput = {
  nodeId: string;
  kind: string;
  value: number;
  unit: string;
};

export type ReadingBatch = {
  mode: 'pit' | 'check';
  idempotencyKey: string;
  odometerMiles: number;
  sessionId: string | null;
  eventId: string | null;
  readings: ReadingInput[];
};

type ReadingView = {
  id: string;
  nodeId: string;
  kind: string;
  value: number;
  unit: string;
  odometerMiles: number;
  measuredAt: string;
  recordedByUserId: string;
  sessionId: string | null;
  eventId: string | null;
  seq: number;
  createdAt: string;
  supersedesReadingId: string | null;
  reason: string | null;
  superseded: boolean;
  seriesEventId: string | null;
};

type StoredReading = {
  id: string;
  vehicle_node_id: string;
  kind: string;
  value: number;
  unit: string;
  odometer_miles: number;
  measured_at: string;
  recorded_by_user_id: string;
  session_id: string | null;
  event_id: string | null;
  seq: number;
  created_at: string;
  supersedes_reading_id: string | null;
  reason: string | null;
  request_hash: string | null;
  idempotency_key: string | null;
};

class Refusal extends Error {
  failure: AppError;
  detail: { action: string; entityType: string; entityId: string; reason: string };

  constructor(failure: AppError, detail: { action: string; entityType: string; entityId: string; reason: string }) {
    super(failure.message);
    this.failure = failure;
    this.detail = detail;
  }
}

function asObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'Request body must be a JSON object.', 'validation');
  }
  return { ...(body as Record<string, unknown>) };
}

function dropClientIdentity(obj: Record<string, unknown>): void {
  for (const key of DROPPED_KEYS) delete obj[key];
}

function rejectUnknown(obj: Record<string, unknown>, allowed: string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new AppError(400, `${key} is not accepted on this route.`, 'validation');
  }
}

function requiredString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== 'string' || !value.trim()) throw new AppError(400, `${key} is required.`, 'validation');
  return value.trim();
}

function requiredNumber(obj: Record<string, unknown>, key: string): number {
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new AppError(400, `${key} must be a finite number.`, 'validation');
  return value;
}

function assertOdometer(value: number): number {
  if (value < 0 || value > MAX_ODOMETER_MILES) {
    throw new AppError(
      400,
      `odometerMiles must be from 0 through ${MAX_ODOMETER_MILES}. That cap is input sanity, not a wear limit.`,
      'validation',
    );
  }
  return value;
}

function assertMeasurementValue(value: number): number {
  if (value < 0 || value > MAX_MEASUREMENT_VALUE) {
    throw new AppError(
      400,
      `value must be from 0 through ${MAX_MEASUREMENT_VALUE}. That cap is input sanity, not a wear limit or a specification.`,
      'validation',
    );
  }
  return value;
}

function nullableNumber(obj: Record<string, unknown>, key: string): number | null {
  if (obj[key] === null) return null;
  return requiredNumber(obj, key);
}

function optionalId(obj: Record<string, unknown>, key: string): string | null {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === null) return null;
  return requiredString(obj, key);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, inner]) => [key, canonical(inner)]),
    );
  }
  return value;
}

function requestHash(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex');
}

function hashOf(batch: ReadingBatch): string {
  return requestHash({
    mode: batch.mode,
    idempotencyKey: batch.idempotencyKey,
    odometerMiles: batch.odometerMiles,
    sessionId: batch.sessionId,
    eventId: batch.eventId,
    readings: batch.readings.map((row) => ({
      nodeId: row.nodeId,
      kind: row.kind,
      value: row.value,
      unit: row.unit,
    })),
  });
}

function parseReading(value: unknown): ReadingInput {
  const obj = asObject(value);
  dropClientIdentity(obj);
  rejectUnknown(obj, ['nodeId', 'kind', 'value', 'unit']);
  return {
    nodeId: requiredString(obj, 'nodeId'),
    kind: requiredString(obj, 'kind'),
    value: assertMeasurementValue(requiredNumber(obj, 'value')),
    unit: requiredString(obj, 'unit'),
  };
}

function parseBatch(body: unknown, mode: 'pit' | 'check'): ReadingBatch {
  const obj = asObject(body);
  dropClientIdentity(obj);
  rejectUnknown(obj, ['idempotencyKey', 'odometerMiles', 'sessionId', 'eventId', 'readings', 'nodes']);
  const idempotencyKey = requiredString(obj, 'idempotencyKey');
  const odometerMiles = assertOdometer(requiredNumber(obj, 'odometerMiles'));
  const sessionId = optionalId(obj, 'sessionId');
  const eventId = optionalId(obj, 'eventId');
  if (mode === 'pit') {
    if (!Array.isArray(obj.readings)) throw new AppError(400, 'readings must be an array of 1 to 3.', 'validation');
    if (obj.readings.length < 1 || obj.readings.length > 3) {
      throw new AppError(400, 'A pit entry takes 1 to 3 readings.', 'validation');
    }
    return {
      mode,
      idempotencyKey,
      odometerMiles,
      sessionId,
      eventId,
      readings: obj.readings.map(parseReading),
    };
  }
  if (!Array.isArray(obj.nodes) || obj.nodes.length < 1) {
    throw new AppError(400, 'A full check names at least one node.', 'validation');
  }
  const readings: ReadingInput[] = [];
  for (const node of obj.nodes) {
    const row = asObject(node);
    dropClientIdentity(row);
    rejectUnknown(row, ['nodeId', 'readings']);
    const nodeId = requiredString(row, 'nodeId');
    if (!Array.isArray(row.readings) || row.readings.length < 1) {
      throw new AppError(400, 'Each checked node needs its readings.', 'validation');
    }
    for (const reading of row.readings) {
      const parsed = parseReading(reading);
      if (parsed.nodeId !== nodeId) {
        throw new AppError(400, 'A check reading belongs to the node that contains it.', 'validation');
      }
      readings.push({ ...parsed, nodeId });
    }
  }
  return { mode, idempotencyKey, odometerMiles, sessionId, eventId, readings };
}

export function parsePitBody(body: unknown): ReadingBatch {
  return parseBatch(body, 'pit');
}

export function parseCheckBody(body: unknown): ReadingBatch {
  return parseBatch(body, 'check');
}

function rootReading(db: Store, row: StoredReading): StoredReading {
  let current = row;
  const seen = new Set<string>();
  while (current.supersedes_reading_id && !seen.has(current.id)) {
    seen.add(current.id);
    const parent = one<StoredReading>(db, 'SELECT * FROM measurement_readings WHERE id = ?', [current.supersedes_reading_id]);
    if (!parent) break;
    current = parent;
  }
  return current;
}

function viewReading(db: Store, row: StoredReading): ReadingView {
  const superseded = one(
    db,
    'SELECT id FROM measurement_readings WHERE supersedes_reading_id = ?',
    [row.id],
  );
  const boundaries = dbBoundaries(db, row.vehicle_node_id);
  const placed = rootReading(db, row);
  const series = seriesEventId(boundaries, placed.created_at, row.kind);
  return {
    id: row.id,
    nodeId: row.vehicle_node_id,
    kind: row.kind,
    value: row.value,
    unit: row.unit,
    odometerMiles: row.odometer_miles,
    measuredAt: row.measured_at,
    recordedByUserId: row.recorded_by_user_id,
    sessionId: row.session_id,
    eventId: row.event_id,
    seq: row.seq,
    createdAt: row.created_at,
    supersedesReadingId: row.supersedes_reading_id,
    reason: row.reason,
    superseded: Boolean(superseded),
    seriesEventId: series,
  };
}

function dbBoundaries(db: Store, nodeId: string): BoundaryRow[] {
  return db.many(
    `SELECT id, vehicle_node_id, event_seq, created_at, event_type, after_json
     FROM vehicle_node_events
     WHERE vehicle_node_id = ? AND event_type IN ('install', 'unit_change')
     ORDER BY event_seq`,
    [nodeId],
  ) as BoundaryRow[];
}

function seriesFor(db: Store, nodeId: string, kind: string): string | null {
  return seriesIdForKind(dbBoundaries(db, nodeId), kind);
}

function nextEventSeq(db: Store): number {
  const row = one<{ m: number }>(db, 'SELECT COALESCE(MAX(event_seq), 0) AS m FROM vehicle_node_events');
  return Number(row?.m ?? 0) + 1;
}

function insertBoundary(
  db: Store,
  nodeId: string,
  eventType: 'install' | 'unit_change',
  actorUserId: string,
  after: unknown,
): string {
  const id = newId();
  const createdAt = nowIso();
  db.run(
    `INSERT INTO vehicle_node_events (
      id, vehicle_node_id, event_type, event_seq, actor_user_id, system_generated, before_json, after_json, created_at
    ) VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
    [id, nodeId, eventType, nextEventSeq(db), actorUserId, JSON.stringify(after), createdAt],
  );
  return id;
}

export function recordInstallBoundary(
  db: Store,
  actorUserId: string,
  vehicleId: string,
  position: string,
  categoryId: string | null,
): void {
  const mapped = INSTALL_POSITION_MAP.find((entry) => entry.position === position);
  if (mapped?.categoryId) {
    const exists = one(db, 'SELECT id FROM component_categories WHERE id = ?', [mapped.categoryId]);
    if (exists && categoryId !== mapped.categoryId) return;
  }
  const stableKey = mapped ? mapped.stableKey : position;
  const node = one<{ id: string }>(
    db,
    'SELECT id FROM vehicle_nodes WHERE vehicle_id = ? AND stable_key = ? AND retired_at IS NULL',
    [vehicleId, stableKey],
  );
  if (!node) return;
  insertBoundary(db, node.id, 'install', actorUserId, { position, stableKey, systemGenerated: false });
}

function requireVehicle(db: Store, vehicleId: string): void {
  if (!one(db, 'SELECT id FROM vehicles WHERE id = ?', [vehicleId])) {
    throw new AppError(404, 'Vehicle was not found.', 'not_found');
  }
}

function requireLiveNode(db: Store, vehicleId: string, nodeId: string): { id: string; retired_at: string | null } {
  const node = one<{ id: string; retired_at: string | null }>(
    db,
    'SELECT id, retired_at FROM vehicle_nodes WHERE id = ? AND vehicle_id = ?',
    [nodeId, vehicleId],
  );
  if (!node) throw new AppError(404, 'Component node was not found.', 'not_found');
  if (node.retired_at) throw new AppError(409, 'That component node is retired.', 'conflict');
  return node;
}

function latestLimit(db: Store, nodeId: string, kind: string, seriesEventId: string): {
  unit: string;
  new_value: number | null;
  min_usable_value: number | null;
} | undefined {
  return one(
    db,
    `SELECT unit, new_value, min_usable_value FROM measurement_limits
     WHERE vehicle_node_id = ? AND kind = ? AND series_event_id = ?
     ORDER BY created_at DESC, rowid DESC
     LIMIT 1`,
    [nodeId, kind, seriesEventId],
  ) as { unit: string; new_value: number | null; min_usable_value: number | null } | undefined;
}

function runAudited<T>(db: Store, actor: User, fn: () => T): T {
  try {
    return withTransaction(db, fn);
  } catch (error) {
    if (error instanceof Refusal) {
      withTransaction(db, () => {
        audit(db, {
          actorUserId: actor.id,
          action: error.detail.action,
          entityType: error.detail.entityType,
          entityId: error.detail.entityId,
          after: { status: error.failure.status, reason: error.detail.reason },
        });
      });
      throw error.failure;
    }
    rethrowSqlite(error);
  }
}

function refuseReading(nodeId: string, status: number, reason: string): never {
  throw new Refusal(new AppError(status, reason, status === 409 ? 'conflict' : 'validation'), {
    action: 'measurement_reading_rejected',
    entityType: 'vehicle_node',
    entityId: nodeId,
    reason,
  });
}

function assertContext(db: Store, vehicleId: string, sessionId: string | null, eventId: string | null): void {
  if (sessionId) {
    const session = one<{ vehicle_id: string }>(db, 'SELECT vehicle_id FROM sessions WHERE id = ?', [sessionId]);
    if (!session || session.vehicle_id !== vehicleId) {
      throw new AppError(400, 'sessionId was not found on this car.', 'validation');
    }
  }
  if (eventId && !one(db, 'SELECT id FROM events WHERE id = ?', [eventId])) {
    throw new AppError(400, 'eventId was not found.', 'validation');
  }
}

function kindsWithLimits(db: Store, nodeId: string): string[] {
  const boundaries = dbBoundaries(db, nodeId);
  const rows = db.many(
    `SELECT DISTINCT kind FROM measurement_limits WHERE vehicle_node_id = ? ORDER BY kind`,
    [nodeId],
  ) as { kind: string }[];
  return rows
    .map((row) => row.kind)
    .filter((kind) => {
      const seriesId = seriesIdForKind(boundaries, kind);
      const limit = seriesId ? latestLimit(db, nodeId, kind, seriesId) : undefined;
      return limit !== undefined && limit.new_value !== null && limit.min_usable_value !== null;
    })
    .sort();
}

function highWater(db: Store, vehicleId: string, excludeReadingId: string | null): number | null {
  const high = one<{ odometer_miles: number | null }>(
    db,
    `SELECT MAX(r.odometer_miles) AS odometer_miles
     FROM measurement_readings r
     JOIN vehicle_nodes n ON n.id = r.vehicle_node_id
     WHERE n.vehicle_id = ?
       AND (? IS NULL OR r.id != ?)
       AND NOT EXISTS (SELECT 1 FROM measurement_readings newer WHERE newer.supersedes_reading_id = r.id)`,
    [vehicleId, excludeReadingId, excludeReadingId],
  );
  return high?.odometer_miles ?? null;
}

function assertReadingAccepted(
  db: Store,
  vehicleId: string,
  nodeId: string,
  kind: string,
  unit: string,
  odometerMiles: number,
): void {
  const seriesId = seriesFor(db, nodeId, kind);
  const limit = seriesId ? latestLimit(db, nodeId, kind, seriesId) : undefined;
  if (!limit) refuseReading(nodeId, 409, 'That node and kind have no unit, so the reading was refused.');
  if (limit.unit !== unit) refuseReading(nodeId, 409, 'The reading unit does not match the current unit.');
  const high = highWater(db, vehicleId, null);
  if (high !== null && odometerMiles < high) {
    refuseReading(nodeId, 409, 'odometer is below the latest reading on this vehicle.');
  }
}

function insertReading(
  db: Store,
  actor: User,
  input: ReadingInput,
  batch: ReadingBatch,
  hash: string,
  createdAt: string,
  supersedes: string | null,
  reason: string | null,
): StoredReading {
  const seqRow = one<{ m: number }>(
    db,
    'SELECT COALESCE(MAX(seq), 0) AS m FROM measurement_readings WHERE vehicle_node_id = ?',
    [input.nodeId],
  );
  const id = newId();
  db.run(
    `INSERT INTO measurement_readings (
      id, vehicle_node_id, kind, value, unit, odometer_miles, measured_at, recorded_by_user_id,
      session_id, event_id, seq, created_at, supersedes_reading_id, reason, idempotency_key, request_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.nodeId,
      input.kind,
      input.value,
      input.unit,
      batch.odometerMiles,
      createdAt,
      actor.id,
      batch.sessionId,
      batch.eventId,
      Number(seqRow?.m ?? 0) + 1,
      createdAt,
      supersedes,
      reason,
      supersedes ? null : batch.idempotencyKey,
      supersedes ? null : hash,
    ],
  );
  return one(db, 'SELECT * FROM measurement_readings WHERE id = ?', [id]) as StoredReading;
}

function replay(db: Store, vehicleId: string, batch: ReadingBatch, hash: string): { created: false; readings: ReadingView[] } | undefined {
  const rows = db.many(
    `SELECT r.* FROM measurement_readings r
     JOIN vehicle_nodes n ON n.id = r.vehicle_node_id
     WHERE r.idempotency_key = ?
     ORDER BY r.rowid`,
    [batch.idempotencyKey],
  ) as (StoredReading & { vehicle_id?: string })[];
  if (rows.length === 0) return undefined;
  const owners = db.many(
    `SELECT DISTINCT n.vehicle_id AS vehicle_id
     FROM measurement_readings r
     JOIN vehicle_nodes n ON n.id = r.vehicle_node_id
     WHERE r.idempotency_key = ?`,
    [batch.idempotencyKey],
  ) as { vehicle_id: string }[];
  if (owners.some((row) => row.vehicle_id !== vehicleId) || rows.some((row) => row.request_hash !== hash)) {
    throw new AppError(409, 'That idempotency key was already used for a different payload.', 'conflict');
  }
  return { created: false, readings: rows.map((row) => viewReading(db, row)) };
}

export function recordReadings(db: Store, actor: User, vehicleId: string, batch: ReadingBatch): { created: boolean; readings: ReadingView[] } {
  const hash = hashOf(batch);
  return runAudited(db, actor, () => {
    requireVehicle(db, vehicleId);
    const existing = replay(db, vehicleId, batch, hash);
    if (existing) return existing;
    assertContext(db, vehicleId, batch.sessionId, batch.eventId);
    const seen = new Set<string>();
    for (const reading of batch.readings) {
      requireLiveNode(db, vehicleId, reading.nodeId);
      if (batch.mode === 'check') {
        const key = `${reading.nodeId}\n${reading.kind}`;
        if (seen.has(key)) throw new AppError(400, 'A full check has one reading per kind.', 'validation');
        seen.add(key);
      }
    }
    if (batch.mode === 'check') {
      const nodeIds = [...new Set(batch.readings.map((row) => row.nodeId))];
      for (const nodeId of nodeIds) {
        const required = kindsWithLimits(db, nodeId);
        if (required.length === 0) {
          throw new AppError(409, 'A node with no limit revision cannot be in a full check.', 'conflict');
        }
        const got = batch.readings.filter((row) => row.nodeId === nodeId).map((row) => row.kind).sort();
        if (got.join('\n') !== required.join('\n')) {
          throw new AppError(409, 'A full check needs exactly one reading for every kind that has a limit revision.', 'conflict');
        }
      }
    }
    for (const reading of batch.readings) {
      assertReadingAccepted(db, vehicleId, reading.nodeId, reading.kind, reading.unit, batch.odometerMiles);
    }
    const createdAt = nowIso();
    const stored: StoredReading[] = [];
    for (const reading of batch.readings) {
      stored.push(insertReading(db, actor, reading, batch, hash, createdAt, null, null));
    }
    audit(db, {
      actorUserId: actor.id,
      action: 'measurement_readings_recorded',
      entityType: 'vehicle',
      entityId: vehicleId,
      after: { mode: batch.mode, readingIds: stored.map((row) => row.id), idempotencyKey: batch.idempotencyKey },
    });
    return { created: true as const, readings: stored.map((row) => viewReading(db, row)) };
  });
}

export function listMeasurements(db: Store, vehicleId: string, nodeId: string) {
  requireVehicle(db, vehicleId);
  const node = one(db, 'SELECT id FROM vehicle_nodes WHERE id = ? AND vehicle_id = ?', [nodeId, vehicleId]);
  if (!node) throw new AppError(404, 'Component node was not found.', 'not_found');
  const readings = db.many(
    'SELECT * FROM measurement_readings WHERE vehicle_node_id = ? ORDER BY rowid',
    [nodeId],
  ) as StoredReading[];
  const limits = db.many(
    `SELECT id, kind, unit, new_value, min_usable_value, day_max_age, mile_max_age, series_event_id, actor_user_id, created_at
     FROM measurement_limits WHERE vehicle_node_id = ? ORDER BY rowid`,
    [nodeId],
  ) as {
    id: string;
    kind: string;
    unit: string;
    new_value: number | null;
    min_usable_value: number | null;
    day_max_age: number | null;
    mile_max_age: number | null;
    series_event_id: string;
    actor_user_id: string;
    created_at: string;
  }[];
  const thresholds = db.many(
    `SELECT id, kind, red_percent, amber_percent, series_event_id, actor_user_id, created_at
     FROM measurement_thresholds WHERE vehicle_node_id = ? ORDER BY rowid`,
    [nodeId],
  ) as {
    id: string;
    kind: string;
    red_percent: number | null;
    amber_percent: number | null;
    series_event_id: string;
    actor_user_id: string;
    created_at: string;
  }[];
  return {
    readings: readings.map((row) => viewReading(db, row)),
    limits: limits.map((row) => ({
      id: row.id,
      kind: row.kind,
      unit: row.unit,
      newValue: row.new_value,
      minUsableValue: row.min_usable_value,
      dayMaxAge: row.day_max_age,
      mileMaxAge: row.mile_max_age,
      seriesEventId: row.series_event_id,
      actorUserId: row.actor_user_id,
      createdAt: row.created_at,
    })),
    thresholds: thresholds.map((row) => ({
      id: row.id,
      kind: row.kind,
      redPercent: row.red_percent,
      amberPercent: row.amber_percent,
      seriesEventId: row.series_event_id,
      actorUserId: row.actor_user_id,
      createdAt: row.created_at,
    })),
  };
}

function requireSeriesUnit(db: Store, nodeId: string, kind: string): { seriesId: string; unit: string } {
  const seriesId = seriesFor(db, nodeId, kind);
  const limit = seriesId ? latestLimit(db, nodeId, kind, seriesId) : undefined;
  if (!seriesId || !limit) {
    throw new AppError(409, 'The current series has no unit for that kind.', 'conflict');
  }
  return { seriesId, unit: limit.unit };
}

export function parseUnitBody(body: unknown): { kind: string; unit: string } {
  const obj = asObject(body);
  dropClientIdentity(obj);
  rejectUnknown(obj, ['kind', 'unit']);
  return { kind: requiredString(obj, 'kind'), unit: requiredString(obj, 'unit') };
}

export function setMeasurementUnit(db: Store, actor: User, vehicleId: string, nodeId: string, input: { kind: string; unit: string }) {
  return runAudited(db, actor, () => {
    requireVehicle(db, vehicleId);
    requireLiveNode(db, vehicleId, nodeId);
    const joined = seriesFor(db, nodeId, input.kind);
    const current = joined ? latestLimit(db, nodeId, input.kind, joined) : undefined;
    if (current && current.unit === input.unit) {
      return { created: false, limit: { unit: current.unit, kind: input.kind, seriesEventId: joined } };
    }
    // The first unit for a kind joins the series already open on the node. Only a real change of that kind's unit starts a new boundary, and that boundary applies to this kind only.
    let seriesId = joined;
    if (!current) {
      if (!seriesId) seriesId = insertBoundary(db, nodeId, 'unit_change', actor.id, { kind: input.kind, unit: input.unit });
    } else {
      seriesId = insertBoundary(db, nodeId, 'unit_change', actor.id, { kind: input.kind, unit: input.unit });
    }
    const id = newId();
    const createdAt = nowIso();
    db.run(
      `INSERT INTO measurement_limits (
        id, vehicle_node_id, kind, unit, new_value, min_usable_value, day_max_age, mile_max_age,
        series_event_id, actor_user_id, created_at
      ) VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?)`,
      [id, nodeId, input.kind, input.unit, seriesId, actor.id, createdAt],
    );
    audit(db, {
      actorUserId: actor.id,
      action: 'measurement_unit_changed',
      entityType: 'vehicle_node',
      entityId: nodeId,
      before: current ? { unit: current.unit, kind: input.kind } : null,
      after: { unit: input.unit, kind: input.kind, seriesEventId: seriesId },
    });
    return { created: true, limit: { id, unit: input.unit, kind: input.kind, seriesEventId: seriesId } };
  });
}

export function parseLimitBody(body: unknown): {
  kind: string;
  unit: string | null;
  newValue: number | null;
  minUsableValue: number | null;
  dayMaxAge: number | null;
  mileMaxAge: number | null;
} {
  const obj = asObject(body);
  dropClientIdentity(obj);
  rejectUnknown(obj, ['kind', 'unit', 'newValue', 'minUsableValue', 'dayMaxAge', 'mileMaxAge']);
  for (const key of ['newValue', 'minUsableValue', 'dayMaxAge', 'mileMaxAge']) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) throw new AppError(400, `${key} is required.`, 'validation');
  }
  const dayMaxAge = nullableNumber(obj, 'dayMaxAge');
  const mileMaxAge = nullableNumber(obj, 'mileMaxAge');
  if (dayMaxAge !== null && (!Number.isInteger(dayMaxAge) || dayMaxAge < 1)) {
    throw new AppError(400, 'dayMaxAge must be a positive whole number of days, or null.', 'validation');
  }
  if (mileMaxAge !== null && mileMaxAge <= 0) {
    throw new AppError(400, 'mileMaxAge must be greater than zero, or null.', 'validation');
  }
  const newValue = nullableNumber(obj, 'newValue');
  const minUsableValue = nullableNumber(obj, 'minUsableValue');
  if (newValue !== null && minUsableValue !== null && newValue < minUsableValue) {
    throw new AppError(400, 'newValue cannot be below minUsableValue.', 'validation');
  }
  return {
    kind: requiredString(obj, 'kind'),
    unit: Object.prototype.hasOwnProperty.call(obj, 'unit') && obj.unit !== null ? requiredString(obj, 'unit') : null,
    newValue,
    minUsableValue,
    dayMaxAge,
    mileMaxAge,
  };
}

export function reviseMeasurementLimits(
  db: Store,
  actor: User,
  vehicleId: string,
  nodeId: string,
  input: ReturnType<typeof parseLimitBody>,
) {
  return runAudited(db, actor, () => {
    requireVehicle(db, vehicleId);
    requireLiveNode(db, vehicleId, nodeId);
    const series = requireSeriesUnit(db, nodeId, input.kind);
    if (input.unit !== null && input.unit !== series.unit) {
      throw new AppError(409, 'A limit revision cannot change the unit.', 'conflict');
    }
    const id = newId();
    const createdAt = nowIso();
    db.run(
      `INSERT INTO measurement_limits (
        id, vehicle_node_id, kind, unit, new_value, min_usable_value, day_max_age, mile_max_age,
        series_event_id, actor_user_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        nodeId,
        input.kind,
        series.unit,
        input.newValue,
        input.minUsableValue,
        input.dayMaxAge,
        input.mileMaxAge,
        series.seriesId,
        actor.id,
        createdAt,
      ],
    );
    audit(db, {
      actorUserId: actor.id,
      action: 'measurement_limits_revised',
      entityType: 'vehicle_node',
      entityId: nodeId,
      after: { ...input, unit: series.unit, seriesEventId: series.seriesId },
    });
    return { id, unit: series.unit, seriesEventId: series.seriesId };
  });
}

export function parseThresholdBody(body: unknown): { kind: string; redPercent: number | null; amberPercent: number | null } {
  const obj = asObject(body);
  dropClientIdentity(obj);
  rejectUnknown(obj, ['kind', 'redPercent', 'amberPercent']);
  for (const key of ['redPercent', 'amberPercent']) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) throw new AppError(400, `${key} is required.`, 'validation');
  }
  const redPercent = nullableNumber(obj, 'redPercent');
  const amberPercent = nullableNumber(obj, 'amberPercent');
  for (const [key, value] of [['redPercent', redPercent], ['amberPercent', amberPercent]] as const) {
    if (value !== null && (value < 0 || value > 1)) {
      throw new AppError(400, `${key} must be from 0 through 1, or null.`, 'validation');
    }
  }
  if (redPercent !== null && amberPercent !== null && redPercent > amberPercent) {
    throw new AppError(400, 'redPercent cannot be above amberPercent.', 'validation');
  }
  return { kind: requiredString(obj, 'kind'), redPercent, amberPercent };
}

export function reviseMeasurementThresholds(
  db: Store,
  actor: User,
  vehicleId: string,
  nodeId: string,
  input: ReturnType<typeof parseThresholdBody>,
) {
  return runAudited(db, actor, () => {
    requireVehicle(db, vehicleId);
    requireLiveNode(db, vehicleId, nodeId);
    const series = requireSeriesUnit(db, nodeId, input.kind);
    const id = newId();
    const createdAt = nowIso();
    db.run(
      `INSERT INTO measurement_thresholds (
        id, vehicle_node_id, kind, series_event_id, red_percent, amber_percent, actor_user_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, nodeId, input.kind, series.seriesId, input.redPercent, input.amberPercent, actor.id, createdAt],
    );
    audit(db, {
      actorUserId: actor.id,
      action: 'measurement_thresholds_revised',
      entityType: 'vehicle_node',
      entityId: nodeId,
      after: { ...input, seriesEventId: series.seriesId },
    });
    return { id, seriesEventId: series.seriesId };
  });
}

export function parseCarryBody(body: unknown): void {
  const obj = asObject(body);
  dropClientIdentity(obj);
  rejectUnknown(obj, []);
}

export function carryMeasurementLimits(db: Store, actor: User, vehicleId: string, nodeId: string) {
  return runAudited(db, actor, () => {
    requireVehicle(db, vehicleId);
    requireLiveNode(db, vehicleId, nodeId);
    const boundaries = dbBoundaries(db, nodeId);
    const current = boundaries.at(-1);
    if (!current || current.event_type === 'unit_change') {
      throw new AppError(409, 'Carry-over is refused after a unit change.', 'conflict');
    }
    const prior = boundaries.filter((row) => row.event_seq < current.event_seq).at(-1);
    if (!prior) throw new AppError(409, 'The prior series has no limits.', 'conflict');
    if (one(db, 'SELECT id FROM measurement_limits WHERE vehicle_node_id = ? AND series_event_id = ?', [nodeId, current.id])) {
      throw new AppError(409, 'The current series already has limits.', 'conflict');
    }
    const priorLimits = db.many(
      `SELECT kind, unit, new_value, min_usable_value, day_max_age, mile_max_age, created_at, rowid
       FROM measurement_limits WHERE vehicle_node_id = ? AND series_event_id = ?
       ORDER BY kind, created_at, rowid`,
      [nodeId, prior.id],
    ) as {
      kind: string;
      unit: string;
      new_value: number | null;
      min_usable_value: number | null;
      day_max_age: number | null;
      mile_max_age: number | null;
    }[];
    const latest = new Map<string, (typeof priorLimits)[number]>();
    for (const row of priorLimits) latest.set(row.kind, row);
    const copyable = [...latest.values()].filter((row) => row.new_value !== null && row.min_usable_value !== null);
    if (copyable.length === 0) throw new AppError(409, 'The prior series has no limits.', 'conflict');
    const createdAt = nowIso();
    const limitIds: string[] = [];
    for (const row of copyable) {
      const id = newId();
      limitIds.push(id);
      db.run(
        `INSERT INTO measurement_limits (
          id, vehicle_node_id, kind, unit, new_value, min_usable_value, day_max_age, mile_max_age,
          series_event_id, actor_user_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          nodeId,
          row.kind,
          row.unit,
          row.new_value,
          row.min_usable_value,
          row.day_max_age,
          row.mile_max_age,
          current.id,
          actor.id,
          createdAt,
        ],
      );
      const threshold = one<{ red_percent: number | null; amber_percent: number | null }>(
        db,
        `SELECT red_percent, amber_percent FROM measurement_thresholds
         WHERE vehicle_node_id = ? AND kind = ? AND series_event_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        [nodeId, row.kind, prior.id],
      );
      if (threshold) {
        db.run(
          `INSERT INTO measurement_thresholds (
            id, vehicle_node_id, kind, series_event_id, red_percent, amber_percent, actor_user_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [newId(), nodeId, row.kind, current.id, threshold.red_percent, threshold.amber_percent, actor.id, createdAt],
        );
      }
    }
    audit(db, {
      actorUserId: actor.id,
      action: 'measurement_limits_carried_over',
      entityType: 'vehicle_node',
      entityId: nodeId,
      after: { seriesEventId: current.id, priorSeriesEventId: prior.id, kinds: copyable.map((row) => row.kind), limitIds },
    });
    return { seriesEventId: current.id, kinds: copyable.map((row) => row.kind) };
  });
}

export function parseCorrectionBody(body: unknown): {
  value: number;
  unit: string;
  odometerMiles: number;
  reason: string;
  kind: string | null;
} {
  const obj = asObject(body);
  dropClientIdentity(obj);
  rejectUnknown(obj, ['value', 'unit', 'odometerMiles', 'reason', 'kind']);
  const reason = requiredString(obj, 'reason');
  const odometerMiles = assertOdometer(requiredNumber(obj, 'odometerMiles'));
  const kind = Object.prototype.hasOwnProperty.call(obj, 'kind') ? requiredString(obj, 'kind') : null;
  return {
    value: assertMeasurementValue(requiredNumber(obj, 'value')),
    unit: requiredString(obj, 'unit'),
    odometerMiles,
    reason,
    kind,
  };
}

function neighborOdometerProblem(db: Store, nodeId: string, kind: string, targetSeq: number, odometerMiles: number): string | null {
  const prev = one<{ odometer_miles: number }>(
    db,
    `SELECT odometer_miles FROM measurement_readings
     WHERE vehicle_node_id = ? AND kind = ? AND seq < ?
       AND NOT EXISTS (SELECT 1 FROM measurement_readings newer WHERE newer.supersedes_reading_id = measurement_readings.id)
     ORDER BY seq DESC LIMIT 1`,
    [nodeId, kind, targetSeq],
  );
  const next = one<{ odometer_miles: number }>(
    db,
    `SELECT odometer_miles FROM measurement_readings
     WHERE vehicle_node_id = ? AND kind = ? AND seq > ?
       AND NOT EXISTS (SELECT 1 FROM measurement_readings newer WHERE newer.supersedes_reading_id = measurement_readings.id)
     ORDER BY seq ASC LIMIT 1`,
    [nodeId, kind, targetSeq],
  );
  if (prev && odometerMiles < prev.odometer_miles) return 'A correction cannot be below the previous reading in that series.';
  if (next && odometerMiles > next.odometer_miles) return 'A correction cannot be above the next reading in that series.';
  return null;
}

export function correctReading(
  db: Store,
  actor: User,
  vehicleId: string,
  nodeId: string,
  readingId: string,
  input: ReturnType<typeof parseCorrectionBody>,
) {
  return runAudited(db, actor, () => {
    requireVehicle(db, vehicleId);
    requireLiveNode(db, vehicleId, nodeId);
    const original = one<StoredReading>(
      db,
      'SELECT * FROM measurement_readings WHERE id = ? AND vehicle_node_id = ?',
      [readingId, nodeId],
    );
    if (!original) throw new AppError(404, 'Measurement reading was not found.', 'not_found');
    if (one(db, 'SELECT id FROM measurement_readings WHERE supersedes_reading_id = ?', [readingId])) {
      throw new AppError(409, 'That reading was already superseded.', 'conflict');
    }
    if (input.kind !== null && input.kind !== original.kind) {
      throw new AppError(400, 'A correction cannot change the measurement kind.', 'validation');
    }
    const placed = rootReading(db, original);
    const seriesId = seriesEventId(dbBoundaries(db, nodeId), placed.created_at, original.kind);
    if (!seriesId) refuseReading(nodeId, 409, 'That reading has no series, so the correction was refused.');
    const limit = latestLimit(db, nodeId, original.kind, seriesId);
    if (!limit) refuseReading(nodeId, 409, 'That node and kind have no unit, so the correction was refused.');
    if (input.unit !== limit.unit) refuseReading(nodeId, 409, 'The reading unit does not match the series of the reading it corrects.');
    const neighbor = neighborOdometerProblem(db, nodeId, original.kind, original.seq, input.odometerMiles);
    if (neighbor) refuseReading(nodeId, 409, neighbor);
    const createdAt = nowIso();
    const id = newId();
    db.run(
      `INSERT INTO measurement_readings (
        id, vehicle_node_id, kind, value, unit, odometer_miles, measured_at, recorded_by_user_id,
        session_id, event_id, seq, created_at, supersedes_reading_id, reason, idempotency_key, request_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, NULL, NULL)`,
      [
        id,
        nodeId,
        original.kind,
        input.value,
        input.unit,
        input.odometerMiles,
        createdAt,
        actor.id,
        original.seq,
        createdAt,
        readingId,
        input.reason,
      ],
    );
    audit(db, {
      actorUserId: actor.id,
      action: 'measurement_corrected',
      entityType: 'measurement_reading',
      entityId: readingId,
      before: { id: original.id, value: original.value, unit: original.unit, odometerMiles: original.odometer_miles },
      after: { id, value: input.value, unit: input.unit, odometerMiles: input.odometerMiles, reason: input.reason },
    });
    const stored = one(db, 'SELECT * FROM measurement_readings WHERE id = ?', [id]) as StoredReading;
    return viewReading(db, stored);
  });
}
