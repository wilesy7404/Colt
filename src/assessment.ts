import { checklistReadinessSignals } from './checklists.ts';
import { ruleUsesSealedStudSet } from './stud-rules.ts';
import type { Store } from './db.ts';
import { many, one } from './db.ts';
import { assessGenericRule } from './generic-assessment.ts';
import { getVehicle, mapVehicle, ruleLifeLabel, type RuleRow } from './maintenance.ts';
import { cornersPendingDisposition } from './ledger.ts';
import {
  combineStatus,
  evaluateMetric,
  summarizeReadiness,
  type AssessmentItem,
  type InspectionResult,
  type MetricStatus,
} from './status.ts';

const CORNERS = ['LF', 'RF', 'LR', 'RR'] as const;

export function assessVehicle(db: Store, vehicleId: string, now = new Date()) {
  const vehicle = getVehicle(db, vehicleId);
  const rules = many<RuleRow>(
    db,
    `SELECT * FROM maintenance_rules WHERE rule_status != 'retired' ORDER BY created_at`,
  );
  const items: AssessmentItem[] = rules.flatMap((rule) => {
    if (isSealedStudRule(db, rule)) return CORNERS.map((corner) => evaluateCorner(db, vehicle, rule, corner, now));
    return assessGenericRule(db, vehicle, rule, now);
  });
  const openCritical = one<{ c: number }>(
    db,
    `SELECT COUNT(*) AS c FROM defects WHERE vehicle_id = ? AND status = 'open' AND severity IN ('critical', 'safety_critical')`,
    [vehicle.id],
  );
  const checks = checklistReadinessSignals(db, vehicle.id);
  const readiness = summarizeReadiness({
    items,
    openCriticalDefects: openCritical?.c ?? 0,
    failedSafetyChecklistItems: checks.failedSafety,
    pendingSafetyChecklistItems: checks.pendingSafety,
    pendingNonCriticalChecklistItems: checks.pendingNonCritical,
    notCheckedSafetyChecklistItems: checks.notCheckedSafety,
    notCheckedNonCriticalChecklistItems: checks.notCheckedNonCritical,
  });
  const pendingCorners = cornersPendingDisposition(db, vehicle.id);
  for (const corner of pendingCorners) {
    readiness.reasons.push(
      `${corner} is not ready until a replacement is installed. A serialized unit is removed and pending disposition.`,
    );
  }
  if (pendingCorners.length > 0) {
    readiness.blocksReady = true;
    readiness.state = 'blocked';
  }
  return {
    vehicle: mapVehicle(vehicle),
    items,
    readiness,
  };
}

function isSealedStudRule(db: Store, rule: RuleRow): boolean {
  return ruleUsesSealedStudSet(db, rule);
}

function evaluateCorner(
  db: Store,
  vehicle: ReturnType<typeof getVehicle>,
  rule: RuleRow,
  corner: (typeof CORNERS)[number] | null,
  now: Date,
): AssessmentItem {
  if (rule.rule_status !== 'active') {
    return {
      ruleId: rule.id,
      name: corner ? `${rule.name} ${corner}` : rule.name,
      corner,
      position: corner,
      kitId: null,
      safetyCritical: rule.safety_critical === 1,
      illustrativeDraft: rule.illustrative_draft === 1,
      ruleStatus: rule.rule_status,
      status: 'unknown',
      metrics: {
        laps: rule.lap_interval === null ? 'not_applicable' : 'unknown',
        engineHours: rule.engine_hour_interval === null ? 'not_applicable' : 'unknown',
        calendar: rule.calendar_interval_days === null ? 'not_applicable' : 'unknown',
      },
      reasons: ['This rule is not approved. Proposed and other unapproved rules are unknown, not healthy.'],
      label:
        rule.rule_status === 'proposed'
          ? 'PROPOSED — not an approved interval'
          : rule.illustrative_draft === 1
            ? 'ILLUSTRATIVE DRAFT — not an approved interval'
            : null,
    };
  }
  const kitIds = corner ? activeKitIds(db, vehicle.id, corner) : [];
  const kitId = kitIds.length === 1 ? kitIds[0] : null;
  const hasActiveSet = corner === null || kitIds.length === 1;
  const baseline = hasActiveSet
    ? one<{ baseline_laps: number | null; baseline_engine_hours: number | null; baseline_date: string }>(
        db,
        corner
          ? `SELECT baseline_laps, baseline_engine_hours, baseline_date
             FROM service_baselines
             WHERE rule_id = ? AND vehicle_id = ? AND position = ?
             ORDER BY created_at DESC
             LIMIT 1`
          : `SELECT baseline_laps, baseline_engine_hours, baseline_date
             FROM service_baselines
             WHERE rule_id = ? AND vehicle_id = ? AND position IS NULL
             ORDER BY created_at DESC
             LIMIT 1`,
        corner ? [rule.id, vehicle.id, corner] : [rule.id, vehicle.id],
      )
    : undefined;
  const inspection = corner
    ? latestStudInspection(db, rule.id, vehicle.id, corner, hasActiveSet ? kitId : null)
    : hasActiveSet
      ? one<{ result: InspectionResult }>(
          db,
          `SELECT result FROM inspections
           WHERE rule_id = ? AND vehicle_id = ?
           ORDER BY performed_at DESC
           LIMIT 1`,
          [rule.id, vehicle.id],
        )
      : undefined;

  const unknownMetrics = {
    laps: (rule.lap_interval === null ? 'not_applicable' : 'unknown') as MetricStatus,
    engineHours: (rule.engine_hour_interval === null ? 'not_applicable' : 'unknown') as MetricStatus,
    calendar: (rule.calendar_interval_days === null ? 'not_applicable' : 'unknown') as MetricStatus,
  };

  let metrics = unknownMetrics;
  let combined = {
    status: 'unknown' as AssessmentItem['status'],
    reasons: [
      corner
        ? `No stud set is recorded at ${corner}. Missing data is unknown, not healthy.`
        : 'No baseline is recorded. Missing data is unknown, not healthy.',
    ],
  };

  if (hasActiveSet) {
    let calendarCurrent: number | null = null;
    let calendarBaseline: number | null = null;
    if (rule.calendar_interval_days !== null && baseline?.baseline_date) {
      calendarBaseline = 0;
      calendarCurrent = (now.getTime() - Date.parse(baseline.baseline_date)) / 86_400_000;
    }
    metrics = {
      laps: evaluateMetric({
        interval: rule.lap_interval,
        warning: rule.warning_threshold_laps,
        critical: rule.critical_threshold_laps,
        baseline: baseline?.baseline_laps ?? null,
        current: vehicle.laps_total,
      }),
      engineHours: evaluateMetric({
        interval: rule.engine_hour_interval,
        warning: rule.warning_threshold_hours,
        critical: rule.critical_threshold_hours,
        baseline: baseline?.baseline_engine_hours ?? null,
        current: vehicle.engine_hours_total,
      }),
      calendar: evaluateMetric({
        interval: rule.calendar_interval_days,
        warning: rule.warning_threshold_days,
        critical: rule.critical_threshold_days,
        baseline: calendarBaseline,
        current: calendarCurrent,
      }),
    };
    combined = combineStatus({
      metrics,
      action: rule.action,
      latestInspection: inspection?.result ?? null,
      lifeRequirement: rule.life_requirement,
    });
  } else if (inspection?.result === 'fail') {
    const failed = combineStatus({
      metrics: unknownMetrics,
      action: rule.action,
      latestInspection: 'fail',
    });
    combined = { status: failed.status, reasons: [...combined.reasons, ...failed.reasons] };
  }

  const name = corner ? `${rule.name} ${corner}` : rule.name;
  return {
    ruleId: rule.id,
    name,
    corner,
    position: corner,
    kitId,
    safetyCritical: rule.safety_critical === 1,
    illustrativeDraft: rule.illustrative_draft === 1,
    ruleStatus: rule.rule_status,
    status: combined.status,
    metrics,
    reasons: combined.reasons,
    label: ruleLifeLabel(rule),
  };
}

function latestStudInspection(
  db: Store,
  ruleId: string,
  vehicleId: string,
  corner: string,
  kitId: string | null,
): { result: InspectionResult } | undefined {
  const unresolvedFail = one<{ result: InspectionResult }>(
    db,
    `SELECT i.result AS result
     FROM inspections i
     WHERE i.rule_id = ?
       AND i.vehicle_id = ?
       AND i.component_id IS NULL
       AND i.kit_id IS NULL
       AND i.result = 'fail'
       AND NOT EXISTS (SELECT 1 FROM inspection_resolutions r WHERE r.inspection_id = i.id)
     ORDER BY i.performed_at DESC, i.created_at DESC
     LIMIT 1`,
    [ruleId, vehicleId],
  );
  if (unresolvedFail) return unresolvedFail;
  if (!kitId) return undefined;
  return one<{ result: InspectionResult }>(
    db,
    `SELECT inspections.result AS result
     FROM inspections
     WHERE inspections.rule_id = ?
       AND inspections.vehicle_id = ?
       AND inspections.kit_id = ?
     ORDER BY inspections.performed_at DESC, inspections.created_at DESC
     LIMIT 1`,
    [ruleId, vehicleId, kitId],
  );
}

function activeKitIds(db: Store, vehicleId: string, corner: string): string[] {
  const rows = many<{ kit_id: string | null }>(
    db,
    `SELECT DISTINCT COALESCE(i.kit_id, c.kit_id) AS kit_id
     FROM installations i
     LEFT JOIN components c ON c.id = i.component_id
     WHERE i.vehicle_id = ? AND i.status = 'active' AND (i.position = ? OR i.position LIKE ?)`,
    [vehicleId, corner, `${corner}-%`],
  );
  return rows.map((row) => row.kit_id).filter((id): id is string => Boolean(id));
}
