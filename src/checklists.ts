import type { DatabaseSync } from 'node:sqlite';
import { audit } from './audit.ts';
import type { User } from './auth.ts';
import { assertAdmin } from './auth.ts';
import { getCategory } from './categories.ts';
import { many, newId, nowIso, one, withTransaction } from './db.ts';
import { AppError } from './errors.ts';

const RESULTS = new Set(['pass', 'fail', 'not_checked']);
const checklistCloseHooks = new Map<string, (db: DatabaseSync) => void>();

export function setChecklistCloseTestHook(runId: string, hook: ((db: DatabaseSync) => void) | null): void {
  if (hook) checklistCloseHooks.set(runId, hook);
  else checklistCloseHooks.delete(runId);
}

export function createChecklistTemplate(db: DatabaseSync, actor: User, input: { name: string; notes: string }) {
  assertAdmin(actor, 'Only an administrator can define checklist templates.');
  if (!input.name.trim()) throw new AppError(400, 'Checklist name is required.', 'validation');
  const id = newId();
  const createdAt = nowIso();
  withTransaction(db, () => {
    db.prepare(
      `INSERT INTO checklist_templates (id, name, notes, active, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?, ?)`,
    ).run(id, input.name.trim(), input.notes, actor.id, createdAt, createdAt);
    audit(db, { actorUserId: actor.id, action: 'checklist_template_created', entityType: 'checklist_template', entityId: id });
  });
  return getTemplate(db, id);
}

export function addChecklistItem(
  db: DatabaseSync,
  actor: User,
  templateId: string,
  input: { prompt: string; safetyCritical: boolean; categoryId: string | null; componentId?: string | null },
) {
  assertAdmin(actor, 'Only an administrator can define checklist items.');
  const template = one<{ id: string }>(db, 'SELECT id FROM checklist_templates WHERE id = ?', [templateId]);
  if (!template) throw new AppError(404, 'Checklist template was not found.', 'not_found');
  if (!input.prompt.trim()) throw new AppError(400, 'Checklist prompt is required.', 'validation');
  if (input.categoryId) getCategory(db, input.categoryId);
  const componentId = input.componentId ?? null;
  if (componentId && !one(db, 'SELECT id FROM components WHERE id = ?', [componentId])) {
    throw new AppError(404, 'Component was not found.', 'not_found');
  }
  const sort = one<{ n: number }>(
    db,
    'SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM checklist_template_items WHERE template_id = ?',
    [templateId],
  );
  const id = newId();
  const createdAt = nowIso();
  withTransaction(db, () => {
    db.prepare(
      `INSERT INTO checklist_template_items (id, template_id, sort_order, prompt, safety_critical, category_id, component_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, templateId, sort?.n ?? 1, input.prompt.trim(), input.safetyCritical ? 1 : 0, input.categoryId, componentId, createdAt);
    audit(db, {
      actorUserId: actor.id,
      action: 'checklist_item_defined',
      entityType: 'checklist_template_item',
      entityId: id,
      after: { templateId, safetyCritical: input.safetyCritical },
    });
  });
  return one(db, 'SELECT * FROM checklist_template_items WHERE id = ?', [id]);
}

export function listChecklistTemplates(db: DatabaseSync) {
  const templates = many<{ id: string }>(db, 'SELECT id FROM checklist_templates ORDER BY created_at');
  return templates.map((row) => getTemplate(db, row.id));
}

export function getTemplate(db: DatabaseSync, id: string) {
  const template = one<Record<string, unknown>>(db, 'SELECT * FROM checklist_templates WHERE id = ?', [id]);
  if (!template) throw new AppError(404, 'Checklist template was not found.', 'not_found');
  const items = many(db, 'SELECT * FROM checklist_template_items WHERE template_id = ? ORDER BY sort_order, id', [id]);
  return { ...template, items, certifiesSafety: false };
}

export function startChecklistRun(
  db: DatabaseSync,
  actor: User,
  input: { eventId: string; templateId: string; clientRequestId: string },
) {
  if (!input.clientRequestId.trim()) throw new AppError(400, 'clientRequestId is required.', 'validation');
  const existing = one<{ id: string }>(db, 'SELECT id FROM checklist_runs WHERE client_request_id = ?', [input.clientRequestId.trim()]);
  if (existing) {
    const run = getRun(db, existing.id);
    if (run.event_id !== input.eventId || run.template_id !== input.templateId) {
      throw new AppError(409, 'That client id was already used for a different checklist run.', 'conflict');
    }
    return run;
  }
  const event = one<{ id: string; vehicle_id: string }>(db, 'SELECT id, vehicle_id FROM events WHERE id = ?', [input.eventId]);
  if (!event) throw new AppError(404, 'Event was not found.', 'not_found');
  const template = one<{ id: string; active: number }>(db, 'SELECT id, active FROM checklist_templates WHERE id = ?', [input.templateId]);
  if (!template) throw new AppError(404, 'Checklist template was not found.', 'not_found');
  if (template.active !== 1) throw new AppError(409, 'That checklist template is not active.', 'conflict');
  const items = many<{ id: string; component_id: string | null }>(
    db,
    'SELECT id, component_id FROM checklist_template_items WHERE template_id = ? ORDER BY sort_order, id',
    [template.id],
  );
  if (items.length === 0) throw new AppError(400, 'The checklist template has no items.', 'validation');
  const id = newId();
  const createdAt = nowIso();
  try {
    withTransaction(db, () => {
    const active = one<{ id: string }>(
      db,
      `SELECT id FROM checklist_runs WHERE template_id = ? AND vehicle_id = ? AND status = 'in_progress'`,
      [template.id, event.vehicle_id],
    );
    if (active) {
      throw new AppError(
        409,
        'This checklist already has an active run for this car. Complete or abandon it before starting another.',
        'conflict',
      );
    }
    db.prepare(
      `INSERT INTO checklist_runs (
        id, template_id, event_id, vehicle_id, status, client_request_id, created_by_user_id, created_at, completed_at
      ) VALUES (?, ?, ?, ?, 'in_progress', ?, ?, ?, NULL)`,
    ).run(id, template.id, event.id, event.vehicle_id, input.clientRequestId.trim(), actor.id, createdAt);
    const insertItem = db.prepare(
      `INSERT INTO checklist_run_items (id, run_id, template_item_id, result, notes, signed_by_user_id, signed_at, component_id)
       VALUES (?, ?, ?, 'pending', '', NULL, NULL, ?)`,
    );
    for (const item of items) insertItem.run(newId(), id, item.id, item.component_id);
    insertRunEvent(db, id, 'started', actor.id, createdAt);
    audit(db, {
      actorUserId: actor.id,
      action: 'checklist_run_started',
      entityType: 'checklist_run',
      entityId: id,
      after: { eventId: event.id, templateId: template.id, status: 'in_progress' },
    });
  });
  } catch (error) {
    if (error instanceof AppError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE constraint failed: checklist_runs\.template_id, checklist_runs\.vehicle_id/i.test(message)) {
      throw new AppError(
        409,
        'This checklist already has an active run for this car. Complete or abandon it before starting another.',
        'conflict',
      );
    }
    throw error;
  }
  return getRun(db, id);
}

export function recordChecklistResult(
  db: DatabaseSync,
  actor: User,
  runId: string,
  itemId: string,
  input: { result: string; notes: string },
) {
  if (!RESULTS.has(input.result)) throw new AppError(400, 'result must be pass, fail, or not_checked.', 'validation');
  const run = one<{ id: string; status: string }>(db, 'SELECT id, status FROM checklist_runs WHERE id = ?', [runId]);
  if (!run) throw new AppError(404, 'Checklist run was not found.', 'not_found');
  if (run.status !== 'in_progress') throw new AppError(409, 'That checklist run is not in progress.', 'conflict');
  const item = one<{ id: string; result: string; safety_critical: number }>(
    db,
    `SELECT i.id AS id, i.result AS result, t.safety_critical AS safety_critical
     FROM checklist_run_items i
     JOIN checklist_template_items t ON t.id = i.template_item_id
     WHERE i.id = ? AND i.run_id = ?`,
    [itemId, runId],
  );
  if (!item) throw new AppError(404, 'Checklist item was not found on this run.', 'not_found');
  if (item.safety_critical === 1 && item.result === 'fail' && input.result !== 'fail' && actor.role !== 'administrator') {
    audit(db, {
      actorUserId: actor.id,
      action: 'checklist_fail_clear_rejected',
      entityType: 'checklist_run_item',
      entityId: item.id,
      before: { result: 'fail' },
      after: { attemptedResult: input.result, refused: true },
    });
    throw new AppError(403, 'Only an administrator can clear a safety-critical checklist failure.', 'forbidden');
  }
  const signedAt = nowIso();
  const clearingSafetyFail = item.safety_critical === 1 && item.result === 'fail' && input.result !== 'fail';
  withTransaction(db, () => {
    db.prepare(
      `UPDATE checklist_run_items
       SET result = ?, notes = ?, signed_by_user_id = ?, signed_at = ?
       WHERE id = ?`,
    ).run(input.result, input.notes, actor.id, signedAt, item.id);
    audit(db, {
      actorUserId: actor.id,
      action: 'checklist_item_signed',
      entityType: 'checklist_run_item',
      entityId: item.id,
      before: clearingSafetyFail ? { result: 'fail' } : undefined,
      after: { result: input.result, signedByUserId: actor.id, certifiesSafety: false },
    });
  });
  return one(db, 'SELECT * FROM checklist_run_items WHERE id = ?', [item.id]);
}

export function completeChecklistRun(db: DatabaseSync, actor: User, runId: string, idempotencyKey?: string) {
  const run = one<{ id: string; status: string; vehicle_id: string }>(
    db,
    'SELECT id, status, vehicle_id FROM checklist_runs WHERE id = ?',
    [runId],
  );
  if (!run) throw new AppError(404, 'Checklist run was not found.', 'not_found');
  if (run.status === 'completed') return getRun(db, runId);
  if (run.status !== 'in_progress') throw new AppError(409, 'That checklist run is not in progress.', 'conflict');
  const unresolved = safetyUnresolved(db, runId);
  if (unresolved.pending > 0 || unresolved.notChecked > 0) {
    audit(db, {
      actorUserId: actor.id,
      action: 'checklist_run_complete_rejected',
      entityType: 'checklist_run',
      entityId: runId,
      before: { status: 'in_progress' },
      after: {
        refused: true,
        pendingSafety: unresolved.pending,
        notCheckedSafety: unresolved.notChecked,
        reason: 'safety_critical_pending_or_not_checked',
      },
    });
    throw new AppError(
      409,
      'Cannot complete this run while a safety-critical item is pending or not checked. The run stays active and the car stays blocked.',
      'checklist_incomplete',
    );
  }
  const completedAt = nowIso();
  const closeKey = checklistCloseKey(runId, idempotencyKey);
  try {
    withTransaction(db, () => {
      const fresh = one<{ status: string }>(db, 'SELECT status FROM checklist_runs WHERE id = ?', [runId]);
      if (!fresh) throw new AppError(404, 'Checklist run was not found.', 'not_found');
      if (fresh.status === 'completed') return;
      if (fresh.status !== 'in_progress') throw new AppError(409, 'That checklist run is not in progress.', 'conflict');
      const again = safetyUnresolved(db, runId);
      if (again.pending > 0 || again.notChecked > 0) {
        throw new AppError(
          409,
          'Cannot complete this run while a safety-critical item is pending or not checked. The run stays active and the car stays blocked.',
          'checklist_incomplete',
        );
      }
      assertCloseKeyAvailable(db, runId, closeKey);
      db.prepare(
        `UPDATE checklist_runs
         SET status = 'completed', completed_at = ?, completed_by_user_id = ?, close_idempotency_key = ?
         WHERE id = ? AND status = 'in_progress'`,
      ).run(completedAt, actor.id, closeKey, runId);
      insertRunEvent(db, runId, 'completed', actor.id, completedAt);
      openCriticalDefectsForSafetyFails(db, actor, runId, run.vehicle_id, closeKey);
      audit(db, {
        actorUserId: actor.id,
        action: 'checklist_run_completed',
        entityType: 'checklist_run',
        entityId: runId,
        before: { status: 'in_progress' },
        after: { status: 'completed', completedByUserId: actor.id, certifiesSafety: false },
      });
      checklistCloseHooks.get(runId)?.(db);
    });
  } finally {
    checklistCloseHooks.delete(runId);
  }
  return getRun(db, runId);
}

export function abandonChecklistRun(db: DatabaseSync, actor: User, runId: string, idempotencyKey?: string) {
  const run = one<{ id: string; status: string; vehicle_id: string }>(
    db,
    'SELECT id, status, vehicle_id FROM checklist_runs WHERE id = ?',
    [runId],
  );
  if (!run) throw new AppError(404, 'Checklist run was not found.', 'not_found');
  if (actor.role !== 'administrator') {
    audit(db, {
      actorUserId: actor.id,
      action: 'checklist_run_abandon_rejected',
      entityType: 'checklist_run',
      entityId: runId,
      before: { status: run.status },
      after: { refused: true },
    });
    throw new AppError(403, 'Only an administrator can abandon a checklist run.', 'forbidden');
  }
  if (run.status === 'abandoned') return getRun(db, runId);
  if (run.status !== 'in_progress') throw new AppError(409, 'That checklist run is not in progress.', 'conflict');
  const abandonedAt = nowIso();
  const closeKey = checklistCloseKey(runId, idempotencyKey);
  try {
    withTransaction(db, () => {
      const fresh = one<{ status: string }>(db, 'SELECT status FROM checklist_runs WHERE id = ?', [runId]);
      if (!fresh) throw new AppError(404, 'Checklist run was not found.', 'not_found');
      if (fresh.status === 'abandoned') return;
      if (fresh.status !== 'in_progress') throw new AppError(409, 'That checklist run is not in progress.', 'conflict');
      assertCloseKeyAvailable(db, runId, closeKey);
      db.prepare(
        `UPDATE checklist_runs
         SET status = 'abandoned', abandoned_at = ?, abandoned_by_user_id = ?, close_idempotency_key = ?
         WHERE id = ? AND status = 'in_progress'`,
      ).run(abandonedAt, actor.id, closeKey, runId);
      insertRunEvent(db, runId, 'abandoned', actor.id, abandonedAt);
      openCriticalDefectsForSafetyFails(db, actor, runId, run.vehicle_id, closeKey);
      audit(db, {
        actorUserId: actor.id,
        action: 'checklist_run_abandoned',
        entityType: 'checklist_run',
        entityId: runId,
        before: { status: 'in_progress' },
        after: { status: 'abandoned', abandonedByUserId: actor.id },
      });
      checklistCloseHooks.get(runId)?.(db);
    });
  } finally {
    checklistCloseHooks.delete(runId);
  }
  return getRun(db, runId);
}

export function listChecklistRuns(db: DatabaseSync) {
  const runs = many<{ id: string }>(db, 'SELECT id FROM checklist_runs ORDER BY created_at');
  return runs.map((row) => getRun(db, row.id));
}

export function getRun(db: DatabaseSync, id: string) {
  const run = one<Record<string, unknown> & { id: string; event_id: string; template_id: string }>(
    db,
    'SELECT * FROM checklist_runs WHERE id = ?',
    [id],
  );
  if (!run) throw new AppError(404, 'Checklist run was not found.', 'not_found');
  const items = many(
    db,
    `SELECT i.*, t.prompt, t.safety_critical, t.category_id, t.sort_order
     FROM checklist_run_items i
     JOIN checklist_template_items t ON t.id = i.template_item_id
     WHERE i.run_id = ?
     ORDER BY t.sort_order, i.id`,
    [id],
  );
  const events = many(
    db,
    'SELECT * FROM checklist_run_events WHERE run_id = ? ORDER BY created_at, id',
    [id],
  );
  return { ...run, items, events, certifiesSafety: false };
}

export function checklistReadinessSignals(db: DatabaseSync, vehicleId: string): {
  failedSafety: number;
  pendingSafety: number;
  pendingNonCritical: number;
  notCheckedSafety: number;
  notCheckedNonCritical: number;
} {
  const row = one<{
    failed_safety: number;
    pending_safety: number;
    pending_other: number;
    not_checked_safety: number;
    not_checked_other: number;
  }>(
    db,
    `SELECT
       COALESCE(SUM(CASE WHEN t.safety_critical = 1 AND i.result = 'fail' THEN 1 ELSE 0 END), 0) AS failed_safety,
       COALESCE(SUM(CASE WHEN t.safety_critical = 1 AND i.result = 'pending' THEN 1 ELSE 0 END), 0) AS pending_safety,
       COALESCE(SUM(CASE WHEN t.safety_critical = 0 AND i.result = 'pending' THEN 1 ELSE 0 END), 0) AS pending_other,
       COALESCE(SUM(CASE WHEN t.safety_critical = 1 AND i.result = 'not_checked' THEN 1 ELSE 0 END), 0) AS not_checked_safety,
       COALESCE(SUM(CASE WHEN t.safety_critical = 0 AND i.result = 'not_checked' THEN 1 ELSE 0 END), 0) AS not_checked_other
     FROM checklist_run_items i
     JOIN checklist_template_items t ON t.id = i.template_item_id
     JOIN checklist_runs r ON r.id = i.run_id
     WHERE r.vehicle_id = ? AND r.status = 'in_progress'`,
    [vehicleId],
  );
  return {
    failedSafety: row?.failed_safety ?? 0,
    pendingSafety: row?.pending_safety ?? 0,
    pendingNonCritical: row?.pending_other ?? 0,
    notCheckedSafety: row?.not_checked_safety ?? 0,
    notCheckedNonCritical: row?.not_checked_other ?? 0,
  };
}

function checklistCloseKey(runId: string, idempotencyKey: string | undefined): string {
  const trimmed = idempotencyKey?.trim() ?? '';
  return trimmed || `checklist-close:${runId}`;
}

function assertCloseKeyAvailable(db: DatabaseSync, runId: string, closeKey: string): void {
  const taken = one<{ id: string }>(
    db,
    'SELECT id FROM checklist_runs WHERE close_idempotency_key = ? AND id != ?',
    [closeKey, runId],
  );
  if (taken) throw new AppError(409, 'That idempotency key was already used for a different checklist close.', 'conflict');
}

function openCriticalDefectsForSafetyFails(
  db: DatabaseSync,
  actor: User,
  runId: string,
  vehicleId: string,
  closeKey: string,
): void {
  const fails = many<{
    id: string;
    notes: string;
    component_id: string | null;
    prompt: string;
    category_id: string | null;
  }>(
    db,
    `SELECT i.id AS id, i.notes AS notes, i.component_id AS component_id, t.prompt AS prompt, t.category_id AS category_id
     FROM checklist_run_items i
     JOIN checklist_template_items t ON t.id = i.template_item_id
     WHERE i.run_id = ? AND t.safety_critical = 1 AND i.result = 'fail'
     ORDER BY t.sort_order, i.id`,
    [runId],
  );
  const insert = db.prepare(
    `INSERT INTO defects (
      id, vehicle_id, component_id, category_id, location_note, severity, notes, status,
      reported_by_user_id, reported_at, resolved_at, resolution_notes,
      checklist_run_id, checklist_run_item_id, idempotency_key
    ) VALUES (?, ?, ?, ?, ?, 'critical', ?, 'open', ?, ?, NULL, '', ?, ?, ?)`,
  );
  for (const item of fails) {
    const defectKey = `${closeKey}:${item.id}`;
    const existing = one<{ id: string }>(db, 'SELECT id FROM defects WHERE idempotency_key = ?', [defectKey]);
    if (existing) continue;
    const id = newId();
    const reportedAt = nowIso();
    const notes = item.notes.trim() || 'Safety-critical checklist item failed.';
    insert.run(
      id,
      vehicleId,
      item.component_id,
      item.category_id,
      item.prompt.trim(),
      notes,
      actor.id,
      reportedAt,
      runId,
      item.id,
      defectKey,
    );
    audit(db, {
      actorUserId: actor.id,
      action: 'defect_reported',
      entityType: 'defect',
      entityId: id,
      after: {
        severity: 'critical',
        systemGenerated: true,
        source: 'checklist_close',
        checklistRunId: runId,
        checklistRunItemId: item.id,
        componentId: item.component_id,
      },
    });
  }
}

function safetyUnresolved(db: DatabaseSync, runId: string): { pending: number; notChecked: number } {
  const row = one<{ pending: number; not_checked: number }>(
    db,
    `SELECT
       COALESCE(SUM(CASE WHEN t.safety_critical = 1 AND i.result = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
       COALESCE(SUM(CASE WHEN t.safety_critical = 1 AND i.result = 'not_checked' THEN 1 ELSE 0 END), 0) AS not_checked
     FROM checklist_run_items i
     JOIN checklist_template_items t ON t.id = i.template_item_id
     WHERE i.run_id = ?`,
    [runId],
  );
  return { pending: row?.pending ?? 0, notChecked: row?.not_checked ?? 0 };
}

function insertRunEvent(
  db: DatabaseSync,
  runId: string,
  eventType: 'started' | 'completed' | 'abandoned',
  actorUserId: string,
  createdAt: string,
): void {
  db.prepare(
    `INSERT INTO checklist_run_events (id, run_id, event_type, actor_user_id, created_at, notes)
     VALUES (?, ?, ?, ?, ?, '')`,
  ).run(newId(), runId, eventType, actorUserId, createdAt);
}
