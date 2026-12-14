import type { DatabaseSync } from 'node:sqlite';
import { many, one } from './db.ts';
import type { RuleRow } from './maintenance.ts';
import {
  combineStatus,
  evaluateMetric,
  type AssessmentItem,
  type InspectionResult,
  type MetricStatus,
} from './status.ts';

type VehicleReadings = {
  id: string;
  laps_total: number | null;
  engine_hours_total: number | null;
};

export function assessGenericRule(db: DatabaseSync, vehicle: VehicleReadings, rule: RuleRow, now: Date): AssessmentItem[] {
  if (rule.rule_status !== 'active') return [unapprovedItem(rule)];
  const positions = installationPositions(db, vehicle.id, rule);
  if (positions.length === 0) return [emptyItem(db, vehicle, rule, null, now)];
  return positions.map((position) => emptyItem(db, vehicle, rule, position, now));
}

function unapprovedItem(rule: RuleRow): AssessmentItem {
  return {
    ruleId: rule.id,
    name: rule.name,
    corner: null,
    position: null,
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
    label: rule.rule_status === 'proposed' ? 'PROPOSED — not an approved interval' : rule.illustrative_draft === 1 ? 'ILLUSTRATIVE DRAFT — not an approved interval' : null,
  };
}

function emptyItem(db: DatabaseSync, vehicle: VehicleReadings, rule: RuleRow, position: string | null, now: Date): AssessmentItem {
  const intervalsEmpty = rule.lap_interval === null && rule.engine_hour_interval === null && rule.calendar_interval_days === null;
  const baseline = one<{ baseline_laps: number | null; baseline_engine_hours: number | null; baseline_date: string }>(
    db,
    position
      ? `SELECT baseline_laps, baseline_engine_hours, baseline_date
         FROM service_baselines
         WHERE rule_id = ? AND vehicle_id = ? AND position = ?
         ORDER BY created_at DESC LIMIT 1`
      : `SELECT baseline_laps, baseline_engine_hours, baseline_date
         FROM service_baselines
         WHERE rule_id = ? AND vehicle_id = ? AND position IS NULL
         ORDER BY created_at DESC LIMIT 1`,
    position ? [rule.id, vehicle.id, position] : [rule.id, vehicle.id],
  );
  const inspection = one<{ result: InspectionResult }>(
    db,
    `SELECT result FROM inspections WHERE rule_id = ? AND vehicle_id = ? ORDER BY performed_at DESC LIMIT 1`,
    [rule.id, vehicle.id],
  );
  let metrics: AssessmentItem['metrics'];
  let combined: { status: AssessmentItem['status']; reasons: string[] };
  if (intervalsEmpty) {
    metrics = { laps: 'not_applicable', engineHours: 'not_applicable', calendar: 'not_applicable' };
    combined = combineStatus({ metrics, action: rule.action, latestInspection: inspection?.result ?? null });
  } else if (!baseline && !position) {
    metrics = unknownMetrics(rule);
    combined = {
      status: 'unknown',
      reasons: ['No installation is recorded. Missing data is unknown, not healthy.'],
    };
  } else {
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
    combined = combineStatus({ metrics, action: rule.action, latestInspection: inspection?.result ?? null });
  }
  return {
    ruleId: rule.id,
    name: position ? `${rule.name} (${position})` : rule.name,
    corner: null,
    position,
    kitId: null,
    safetyCritical: rule.safety_critical === 1,
    illustrativeDraft: rule.illustrative_draft === 1,
    ruleStatus: rule.rule_status,
    status: combined.status,
    metrics,
    reasons: combined.reasons,
    label: null,
  };
}

function unknownMetrics(rule: RuleRow): AssessmentItem['metrics'] {
  return {
    laps: (rule.lap_interval === null ? 'not_applicable' : 'unknown') as MetricStatus,
    engineHours: (rule.engine_hour_interval === null ? 'not_applicable' : 'unknown') as MetricStatus,
    calendar: (rule.calendar_interval_days === null ? 'not_applicable' : 'unknown') as MetricStatus,
  };
}

function installationPositions(db: DatabaseSync, vehicleId: string, rule: RuleRow): string[] {
  const rows = many<{ position: string }>(
    db,
    `SELECT DISTINCT i.position AS position
     FROM installations i
     JOIN components c ON c.id = i.component_id
     JOIN parts p ON p.id = c.part_id
     WHERE i.vehicle_id = ? AND i.status = 'active'
       AND (
         (? IS NOT NULL AND p.id = ?)
         OR (? != '' AND p.category_id = ?)
       )
     ORDER BY i.position`,
    [vehicleId, rule.part_id, rule.part_id, rule.category, rule.category],
  );
  return rows.map((row) => row.position);
}
