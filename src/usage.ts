import { audit } from './audit.ts';
import type { User } from './auth.ts';
import { assertAdmin } from './auth.ts';
import type { Store } from './db.ts';
import { newId, nowIso, one, withTransaction } from './db.ts';
import { AppError } from './errors.ts';

export type UsageRow = {
  id: string;
  vehicle_id: string;
  event_id: string | null;
  name: string;
  laps_completed: number;
  engine_hours_added: number;
  laps_total_after: number | null;
  engine_hours_total_after: number | null;
  totals_before_were_unknown: number;
  meter_note: string;
  notes: string;
  client_request_id: string;
  corrects_session_id: string | null;
  replacement_laps: number | null;
  replacement_engine_hours: number | null;
  recorded_by_user_id: string;
  recorded_at: string;
};

export function findUsageByClientRequestId(db: Store, clientRequestId: string): UsageRow | undefined {
  return one<UsageRow>(db, 'SELECT * FROM sessions WHERE client_request_id = ?', [clientRequestId]);
}

export function usageMatches(
  row: UsageRow,
  input: {
    vehicleId: string;
    eventId: string | null;
    name: string;
    lapsCompleted: number;
    engineHoursAdded: number;
  },
): boolean {
  return (
    row.vehicle_id === input.vehicleId &&
    row.event_id === input.eventId &&
    row.name === input.name &&
    row.laps_completed === input.lapsCompleted &&
    row.engine_hours_added === input.engineHoursAdded &&
    row.corrects_session_id === null
  );
}

function netContribution(db: Store, sessionId: string): { laps: number; hours: number } {
  const row = one<{ laps: number; hours: number }>(
    db,
    `SELECT
       o.laps_completed + COALESCE((SELECT SUM(c.laps_completed) FROM sessions c WHERE c.corrects_session_id = o.id), 0) AS laps,
       o.engine_hours_added + COALESCE((SELECT SUM(c.engine_hours_added) FROM sessions c WHERE c.corrects_session_id = o.id), 0) AS hours
     FROM sessions o
     WHERE o.id = ?`,
    [sessionId],
  );
  if (!row) throw new AppError(404, 'Usage entry was not found.', 'not_found');
  return { laps: row.laps, hours: row.hours };
}

export function correctUsageSession(
  db: Store,
  actor: User,
  sessionId: string,
  input: { clientRequestId: string; lapsCompleted: number; engineHoursAdded: number; notes: string },
) {
  assertAdmin(actor, 'Only an administrator can correct a usage entry. Record a new session instead of changing this one.');
  if (!input.clientRequestId.trim()) throw new AppError(400, 'clientRequestId is required.', 'validation');
  if (!isNonNegative(input.lapsCompleted) || !isNonNegative(input.engineHoursAdded)) {
    throw new AppError(400, 'Corrected laps and engine hours must each be zero or a positive number. They are not converted into each other.', 'validation');
  }
  const original = one<UsageRow>(db, 'SELECT * FROM sessions WHERE id = ?', [sessionId]);
  if (!original) throw new AppError(404, 'Usage entry was not found.', 'not_found');
  if (original.corrects_session_id) {
    throw new AppError(400, 'Correct the original usage entry. A correction is not edited.', 'validation');
  }
  const existing = findUsageByClientRequestId(db, input.clientRequestId.trim());
  if (existing) {
    const same =
      existing.corrects_session_id === original.id &&
      existing.replacement_laps === input.lapsCompleted &&
      existing.replacement_engine_hours === input.engineHoursAdded;
    if (!same) throw new AppError(409, 'That client id was already used for a different usage entry.', 'conflict');
    return existing;
  }
  const net = netContribution(db, original.id);
  const deltaLaps = input.lapsCompleted - net.laps;
  const deltaHours = input.engineHoursAdded - net.hours;
  if (deltaLaps === 0 && deltaHours === 0) {
    throw new AppError(400, 'That usage entry already has those lap and engine-hour figures.', 'validation');
  }
  const vehicle = one<{ laps_total: number | null; engine_hours_total: number | null }>(
    db,
    'SELECT laps_total, engine_hours_total FROM vehicles WHERE id = ?',
    [original.vehicle_id],
  );
  if (!vehicle || vehicle.laps_total === null || vehicle.engine_hours_total === null) {
    throw new AppError(409, 'Vehicle usage totals are unknown, so this correction was not applied.', 'conflict');
  }
  const id = newId();
  const recordedAt = nowIso();
  const lapsTotal = vehicle.laps_total + deltaLaps;
  const hoursTotal = vehicle.engine_hours_total + deltaHours;
  try {
    withTransaction(db, () => {
      db.run(
        `UPDATE vehicles SET laps_total = ?, engine_hours_total = ?, updated_at = ? WHERE id = ?`,
        [lapsTotal, hoursTotal, recordedAt, original.vehicle_id],
      );
      db.run(
        `INSERT INTO sessions (
          id, vehicle_id, event_id, name, laps_completed, engine_hours_added, laps_total_after, engine_hours_total_after,
          totals_before_were_unknown, meter_note, notes, client_request_id, corrects_session_id,
          replacement_laps, replacement_engine_hours, recorded_by_user_id, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          original.vehicle_id,
          original.event_id,
          `Correction of ${original.name}`,
          deltaLaps,
          deltaHours,
          lapsTotal,
          hoursTotal,
          input.notes,
          input.clientRequestId.trim(),
          original.id,
          input.lapsCompleted,
          input.engineHoursAdded,
          actor.id,
          recordedAt,
        ],
      );
      audit(db, {
        actorUserId: actor.id,
        action: 'usage_corrected',
        entityType: 'session',
        entityId: id,
        after: {
          correctsSessionId: original.id,
          lapsCompleted: input.lapsCompleted,
          engineHoursAdded: input.engineHoursAdded,
          deltaLaps,
          deltaHours,
        },
      });
    });
  } catch (error) {
    const raced = findUsageByClientRequestId(db, input.clientRequestId.trim());
    if (raced && raced.corrects_session_id === original.id && raced.replacement_laps === input.lapsCompleted && raced.replacement_engine_hours === input.engineHoursAdded) {
      return raced;
    }
    throw error;
  }
  const saved = one<UsageRow>(db, 'SELECT * FROM sessions WHERE id = ?', [id]);
  if (!saved) throw new AppError(500, 'The correction was not stored.', 'server_error');
  return saved;
}

function isNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
