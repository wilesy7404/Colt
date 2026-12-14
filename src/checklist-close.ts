import { audit } from './audit.ts';
import type { Store } from './db.ts';
import { many, newId, nowIso, one } from './db.ts';

const INCOMPLETE_DEFECT_TEXT = 'safety check not completed';

export function openChecklistCloseDefects(
  db: Store,
  input: {
    actorUserId: string | null;
    reportedByUserId: string | null;
    systemGenerated: boolean;
    runId: string;
    vehicleId: string;
    closeKey: string;
    includeIncomplete: boolean;
  },
): void {
  const fails = many<{
    id: string;
    notes: string;
    result: string;
    component_id: string | null;
    prompt: string;
    category_id: string | null;
  }>(
    db,
    `SELECT i.id AS id, i.notes AS notes, i.result AS result, i.component_id AS component_id,
            t.prompt AS prompt, t.category_id AS category_id
     FROM checklist_run_items i
     JOIN checklist_template_items t ON t.id = i.template_item_id
     WHERE i.run_id = ? AND t.safety_critical = 1
       AND (
         i.result = 'fail'
         OR (? = 1 AND i.result IN ('pending', 'not_checked'))
       )
     ORDER BY t.sort_order, i.id`,
    [input.runId, input.includeIncomplete ? 1 : 0],
  );
  for (const item of fails) {
    const defectKey = `${input.closeKey}:${item.id}`;
    if (one(db, 'SELECT id FROM defects WHERE idempotency_key = ?', [defectKey])) continue;
    const id = newId();
    const notes = item.result === 'fail' ? item.notes.trim() || 'Safety-critical checklist item failed.' : INCOMPLETE_DEFECT_TEXT;
    db.run(
      `INSERT INTO defects (
        id, vehicle_id, component_id, category_id, location_note, severity, notes, status,
        reported_by_user_id, system_generated, reported_at, resolved_at, resolution_notes,
        checklist_run_id, checklist_run_item_id, idempotency_key
      ) VALUES (?, ?, ?, ?, ?, 'critical', ?, 'open', ?, ?, ?, NULL, '', ?, ?, ?)`,
      [
        id,
        input.vehicleId,
        item.component_id,
        item.category_id,
        item.prompt.trim(),
        notes,
        input.reportedByUserId,
        input.systemGenerated ? 1 : 0,
        nowIso(),
        input.runId,
        item.id,
        defectKey,
      ],
    );
    audit(db, {
      actorUserId: input.actorUserId,
      action: 'defect_reported',
      entityType: 'defect',
      entityId: id,
      after: {
        severity: 'critical',
        systemGenerated: true,
        source: 'checklist_close',
        checklistRunId: input.runId,
        checklistRunItemId: item.id,
        componentId: item.component_id,
        notes,
      },
    });
  }
}
