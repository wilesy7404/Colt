import { assessVehicle } from './assessment.ts';
import { many, type Store } from './db.ts';
import { worstStatus, type OverallStatus } from './status.ts';

const CORNERS = ['LF', 'RF', 'LR', 'RR'] as const;
type Corner = (typeof CORNERS)[number];

const BLOCKING_STATUS = new Set<OverallStatus>(['due', 'overdue', 'failed_inspection', 'unknown']);

type InstallRow = {
  position: string;
  component_id: string | null;
  kit_id: string | null;
  part_id: string;
  part_description: string;
  category_id: string | null;
  kit_label: string | null;
};

type DefectRow = {
  id: string;
  component_id: string | null;
  severity: string;
  notes: string;
  location_note: string;
  reported_by_user_id: string | null;
  reporter_name: string | null;
};

type InspectionRow = {
  id: string;
  result: string;
  performed_at: string;
  component_id: string | null;
  rule_id: string | null;
  part_id: string | null;
};

type ChecklistRow = {
  id: string;
  result: string;
  signed_at: string | null;
  category_id: string | null;
};

export type ComponentStatusResult = {
  source: 'inspection' | 'checklist';
  id: string;
  result: string;
  at: string | null;
};

export type ComponentStatusDefect = {
  id: string;
  severity: string;
  text: string;
  reporter: string;
};

export type ComponentStatusEntry = {
  id: string;
  kind: 'component' | 'installed_set';
  name: string;
  corner: Corner | null;
  position: string | null;
  partId: string | null;
  componentId: string | null;
  kitId: string | null;
  status: OverallStatus;
  blocksReadiness: boolean;
  defects: ComponentStatusDefect[];
  latestResult: ComponentStatusResult | null;
};

export function componentStatus(db: Store, vehicleId: string) {
  const assessment = assessVehicle(db, vehicleId);
  const installed = many<InstallRow>(
    db,
    `SELECT i.position AS position, c.id AS component_id, COALESCE(c.kit_id, i.kit_id) AS kit_id,
            p.id AS part_id, p.description AS part_description, p.category_id AS category_id, k.human_label AS kit_label
     FROM installations i
     LEFT JOIN components c ON c.id = i.component_id
     LEFT JOIN kits k ON k.id = COALESCE(c.kit_id, i.kit_id)
     LEFT JOIN parts p ON p.id = COALESCE(c.part_id, k.part_id)
     WHERE i.vehicle_id = ? AND i.status = 'active'
       AND (c.id IS NOT NULL OR i.kit_id IS NOT NULL)
     ORDER BY i.position, c.id`,
    [vehicleId],
  );
  const defects = many<DefectRow>(
    db,
    `SELECT d.id AS id, d.component_id AS component_id, d.severity AS severity, d.notes AS notes,
            d.location_note AS location_note, d.reported_by_user_id AS reported_by_user_id,
            u.display_name AS reporter_name
     FROM defects d
     LEFT JOIN users u ON u.id = d.reported_by_user_id
     WHERE d.vehicle_id = ? AND d.status = 'open'`,
    [vehicleId],
  );
  const inspections = many<InspectionRow>(
    db,
    `SELECT i.id AS id, i.result AS result, i.performed_at AS performed_at, i.component_id AS component_id,
            i.rule_id AS rule_id, r.part_id AS part_id
     FROM inspections i
     LEFT JOIN maintenance_rules r ON r.id = i.rule_id
     WHERE i.vehicle_id = ?`,
    [vehicleId],
  );
  const checks = many<ChecklistRow>(
    db,
    `SELECT i.id AS id, i.result AS result, i.signed_at AS signed_at, t.category_id AS category_id
     FROM checklist_run_items i
     JOIN checklist_template_items t ON t.id = i.template_item_id
     JOIN checklist_runs r ON r.id = i.run_id
     WHERE r.vehicle_id = ? AND r.status = 'in_progress'`,
    [vehicleId],
  );

  const entries: ComponentStatusEntry[] = [];
  for (const row of installed) {
    if (!row.component_id) continue;
    const corner = cornerOf(row.position);
    entries.push(
      entry(assessment.items, defects, inspections, checks, {
        id: row.component_id,
        kind: 'component',
        name: row.part_description,
        corner,
        position: row.position,
        partId: row.part_id,
        componentId: row.component_id,
        kitId: row.kit_id,
        categoryId: row.category_id,
        componentIds: [row.component_id],
      }),
    );
  }

  const sets = new Map<string, InstallRow[]>();
  for (const row of installed) {
    if (!row.kit_id) continue;
    const group = sets.get(row.kit_id) ?? [];
    group.push(row);
    sets.set(row.kit_id, group);
  }
  for (const [kitId, rows] of sets) {
    const corners = new Set(rows.map((row) => cornerOf(row.position)));
    const corner = corners.size === 1 ? [...corners][0] : null;
    const first = rows[0];
    entries.push(
      entry(assessment.items, defects, inspections, checks, {
        id: kitId,
        kind: 'installed_set',
        name: first.kit_label || first.part_description,
        corner,
        position: null,
        partId: first.part_id,
        componentId: null,
        kitId,
        categoryId: first.category_id,
        componentIds: rows.map((row) => row.component_id).filter((id): id is string => id !== null),
      }),
    );
  }

  const areas = CORNERS.flatMap((corner) => {
    const group = entries.filter((item) => item.corner === corner).sort(byEntry);
    return group.length === 0 ? [] : [{ corner, entries: group }];
  });
  const unassigned = entries.filter((item) => item.corner === null).sort(byEntry);
  if (unassigned.length > 0) areas.push({ corner: null, entries: unassigned });

  return {
    vehicleId: assessment.vehicle.id,
    certifiesSafety: false,
    readiness: assessment.readiness,
    areas,
  };
}

function entry(
  items: ReturnType<typeof assessVehicle>['items'],
  defects: DefectRow[],
  inspections: InspectionRow[],
  checks: ChecklistRow[],
  input: {
    id: string;
    kind: 'component' | 'installed_set';
    name: string;
    corner: Corner | null;
    position: string | null;
    partId: string | null;
    componentId: string | null;
    kitId: string | null;
    categoryId: string | null;
    componentIds: string[];
  },
): ComponentStatusEntry {
  const status = statusFor(items, input);
  const open = defects
    .filter((defect) => defect.component_id !== null && input.componentIds.includes(defect.component_id))
    .map((defect) => ({
      id: defect.id,
      severity: defect.severity,
      text: defect.notes.trim() || defect.location_note,
      reporter: defect.reported_by_user_id ? defect.reporter_name ?? defect.reported_by_user_id : 'system',
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const blocksReadiness =
    BLOCKING_STATUS.has(status) || open.some((defect) => defect.severity === 'critical' || defect.severity === 'safety_critical');
  return {
    id: input.id,
    kind: input.kind,
    name: input.name,
    corner: input.corner,
    position: input.position,
    partId: input.partId,
    componentId: input.componentId,
    kitId: input.kitId,
    status,
    blocksReadiness,
    defects: open,
    latestResult: latestResult(inspections, checks, input),
  };
}

function statusFor(
  items: ReturnType<typeof assessVehicle>['items'],
  input: { kind: 'component' | 'installed_set'; corner: Corner | null; position: string | null; kitId: string | null },
): OverallStatus {
  const matches = items.filter((item) => {
    if (input.kitId && item.kitId === input.kitId && item.corner === input.corner) return true;
    if (input.position && item.position === input.position) return true;
    return false;
  });
  if (matches.length === 0) return 'unknown';
  return worstStatus(matches.map((item) => item.status));
}

function latestResult(
  inspections: InspectionRow[],
  checks: ChecklistRow[],
  input: { partId: string | null; categoryId: string | null; componentIds: string[]; kind: 'component' | 'installed_set' },
): ComponentStatusResult | null {
  const inspection = inspections
    .filter((row) => {
      if (row.component_id && input.componentIds.includes(row.component_id)) return true;
      return input.kind === 'installed_set' && row.component_id === null && row.result === 'fail' && row.part_id === input.partId;
    })
    .sort(byTime)[0];
  const checklist = checks
    .filter((row) => input.categoryId !== null && row.category_id === input.categoryId)
    .sort((a, b) => compareTime(a.signed_at, a.id, b.signed_at, b.id))[0];
  const inspectionResult = inspection
    ? { source: 'inspection' as const, id: inspection.id, result: inspection.result, at: inspection.performed_at }
    : null;
  const checklistResult = checklist
    ? { source: 'checklist' as const, id: checklist.id, result: checklist.result, at: checklist.signed_at }
    : null;
  if (inspectionResult && checklistResult) {
    return compareTime(inspectionResult.at, inspectionResult.id, checklistResult.at, checklistResult.id) <= 0
      ? inspectionResult
      : checklistResult;
  }
  return inspectionResult ?? checklistResult;
}

function byTime(a: InspectionRow, b: InspectionRow): number {
  return compareTime(a.performed_at, a.id, b.performed_at, b.id);
}

function compareTime(at: string | null, id: string, otherAt: string | null, otherId: string): number {
  if (at && otherAt && at !== otherAt) return at < otherAt ? 1 : -1;
  if (at && !otherAt) return -1;
  if (!at && otherAt) return 1;
  return id < otherId ? 1 : id > otherId ? -1 : 0;
}

function cornerOf(position: string): Corner | null {
  if ((CORNERS as readonly string[]).includes(position)) return position as Corner;
  const prefix = position.slice(0, 2);
  if ((CORNERS as readonly string[]).includes(prefix) && position[2] === '-') return prefix as Corner;
  return null;
}

function byEntry(a: ComponentStatusEntry, b: ComponentStatusEntry): number {
  if (a.kind !== b.kind) return a.kind === 'installed_set' ? -1 : 1;
  return a.position === b.position ? a.id.localeCompare(b.id) : (a.position ?? '').localeCompare(b.position ?? '');
}
