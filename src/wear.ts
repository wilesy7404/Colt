import type { Store } from './db.ts';
import { many } from './db.ts';

type RollupWord = 'needs_action' | 'no_data' | 'watch' | 'ok';

const DAY_MS = 86_400_000;

export type WearView = {
  word: RollupWord;
  label: string | null;
  percent: number | null;
  ratePerMile: number | null;
  milesLeft: number | null;
  /** A no_data, collecting, or stale part stays out of the parent average. */
  includeInAverage: boolean;
};

export type BoundaryRow = {
  id: string;
  vehicle_node_id: string;
  event_type: string;
  event_seq: number;
  created_at: string;
  after_json: string | null;
};

type LimitRow = {
  id: string;
  vehicle_node_id: string;
  kind: string;
  unit: string;
  new_value: number | null;
  min_usable_value: number | null;
  day_max_age: number | null;
  mile_max_age: number | null;
  series_event_id: string;
  created_at: string;
  rowid: number;
};

type ThresholdRow = {
  vehicle_node_id: string;
  kind: string;
  series_event_id: string;
  red_percent: number | null;
  amber_percent: number | null;
  created_at: string;
  rowid: number;
};

type ReadingRow = {
  id: string;
  vehicle_node_id: string;
  kind: string;
  value: number;
  odometer_miles: number;
  measured_at: string;
  seq: number;
  created_at: string;
  supersedes_reading_id: string | null;
  rowid: number;
};

const NO_DATA: WearView = {
  word: 'no_data',
  label: 'NO DATA',
  percent: null,
  ratePerMile: null,
  milesLeft: null,
  includeInAverage: false,
};

function latestByRow<T extends { created_at: string; rowid: number }>(rows: T[]): T | undefined {
  return [...rows].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.rowid - b.rowid).at(-1);
}

function boundaryKind(row: BoundaryRow): string | null {
  if (!row.after_json) return null;
  try {
    const parsed = JSON.parse(row.after_json) as { kind?: unknown };
    return typeof parsed.kind === 'string' ? parsed.kind : null;
  } catch {
    return null;
  }
}

/** The series a kind belongs to. An install resets every kind. A unit change moves only that kind. The first boundary is shared until a kind changes. */
export function seriesIdForKind(boundaries: BoundaryRow[], kind: string): string | null {
  let series: BoundaryRow | null = null;
  for (const event of [...boundaries].sort((a, b) => a.event_seq - b.event_seq)) {
    if (event.event_type === 'install') series = event;
    else if (event.event_type === 'unit_change' && (series === null || boundaryKind(event) === kind)) series = event;
  }
  return series?.id ?? null;
}

export function seriesEventId(boundaries: BoundaryRow[], createdAt: string, kind: string): string | null {
  return seriesIdForKind(
    boundaries.filter((row) => row.created_at <= createdAt),
    kind,
  );
}

function emptyWear(): WearView {
  return { ...NO_DATA };
}

function assessKind(
  readings: ReadingRow[],
  limit: LimitRow | undefined,
  threshold: ThresholdRow | undefined,
  carOdometer: number | null,
  now: Date,
  superseded: Set<string>,
): WearView {
  if (!limit) return emptyWear();
  const live = readings.filter((row) => !superseded.has(row.id));
  const bothLimits = limit.new_value !== null && limit.min_usable_value !== null;
  const minUsable = limit.min_usable_value;
  const freshValue = limit.new_value;

  const stale = (row: ReadingRow): boolean => {
    let aged = false;
    if (limit.day_max_age !== null) {
      const measured = Date.parse(row.measured_at);
      if (!Number.isFinite(measured) || (now.getTime() - measured) / DAY_MS > limit.day_max_age) aged = true;
    }
    if (limit.mile_max_age !== null && carOdometer !== null && carOdometer - row.odometer_miles > limit.mile_max_age) {
      aged = true;
    }
    return aged;
  };

  const breach =
    bothLimits && minUsable !== null && live.some((row) => row.value <= minUsable);
  if (live.length === 0) {
    return breach
      ? { word: 'needs_action', label: null, percent: null, ratePerMile: null, milesLeft: null, includeInAverage: false }
      : emptyWear();
  }

  const ordered = [...live].sort((a, b) => a.seq - b.seq || a.rowid - b.rowid);
  const latest = ordered[ordered.length - 1];
  const latestStale = stale(latest);
  const fresh = ordered.filter((row) => !stale(row));
  const span = fresh.length >= 2 ? fresh[fresh.length - 1].odometer_miles - fresh[0].odometer_miles : 0;
  const gate = fresh.length >= 2 && span > 0;
  let percent: number | null = null;
  let ratePerMile: number | null = null;
  let milesLeft: number | null = null;
  if (
    gate &&
    bothLimits &&
    freshValue !== null &&
    minUsable !== null &&
    freshValue !== minUsable &&
    !latestStale
  ) {
    const current = fresh[fresh.length - 1].value;
    const first = fresh[0].value;
    const rawPercent = (current - minUsable) / (freshValue - minUsable);
    // The stored reading stays raw. The readout used for status and rollup is clamped.
    percent = Math.min(1, Math.max(0, rawPercent));
    ratePerMile = (first - fresh[fresh.length - 1].value) / span;
    if (ratePerMile > 0) milesLeft = (current - minUsable) / ratePerMile;
  }
  const shownPercent = latestStale ? null : percent;
  if (breach || (shownPercent !== null && shownPercent <= 0 && minUsable !== null)) {
    const include = shownPercent !== null && !latestStale;
    return {
      word: 'needs_action',
      label: null,
      percent: shownPercent,
      ratePerMile: latestStale ? null : ratePerMile,
      milesLeft: latestStale ? null : milesLeft,
      includeInAverage: include,
    };
  }
  if (latestStale) {
    return { word: 'no_data', label: 'stale', percent: null, ratePerMile: null, milesLeft: null, includeInAverage: false };
  }
  if (!gate) {
    return {
      word: 'no_data',
      label: 'collecting data',
      percent: null,
      ratePerMile: null,
      milesLeft: null,
      includeInAverage: false,
    };
  }
  if (!bothLimits || limit.day_max_age === null || shownPercent === null) {
    return { ...emptyWear(), percent: shownPercent };
  }
  const red = threshold?.red_percent;
  const amber = threshold?.amber_percent;
  if (red === null || red === undefined || amber === null || amber === undefined) {
    return { ...emptyWear(), percent: shownPercent, ratePerMile, milesLeft };
  }
  let word: RollupWord = 'ok';
  if (shownPercent <= red) word = 'needs_action';
  else if (shownPercent <= amber) word = 'watch';
  return {
    word,
    label: null,
    percent: shownPercent,
    ratePerMile,
    milesLeft,
    includeInAverage: true,
  };
}

const RANK: Record<RollupWord, number> = { needs_action: 4, no_data: 3, watch: 2, ok: 1 };

function worst(words: RollupWord[]): RollupWord {
  return words.reduce((best, word) => (RANK[word] > RANK[best] ? word : best));
}

export function assessNodeWear(
  boundaries: BoundaryRow[],
  limits: LimitRow[],
  thresholds: ThresholdRow[],
  readings: ReadingRow[],
  carOdometer: number | null,
  now: Date,
): WearView {
  if (boundaries.length === 0 && limits.length === 0) return emptyWear();
  const kinds = [...new Set(limits.map((row) => row.kind))];
  if (kinds.length === 0) return emptyWear();
  const superseded = new Set(
    readings.map((row) => row.supersedes_reading_id).filter((id): id is string => id !== null),
  );
  const rootCreatedAt = (row: ReadingRow): string => {
    let current = row;
    const seen = new Set<string>();
    while (current.supersedes_reading_id && !seen.has(current.id)) {
      seen.add(current.id);
      const parent = readings.find((item) => item.id === current.supersedes_reading_id);
      if (!parent) break;
      current = parent;
    }
    return current.created_at;
  };
  const views = kinds.map((kind) => {
    const seriesId = seriesIdForKind(boundaries, kind);
    const limit = seriesId
      ? latestByRow(limits.filter((row) => row.series_event_id === seriesId && row.kind === kind))
      : undefined;
    const threshold = seriesId
      ? latestByRow(thresholds.filter((row) => row.series_event_id === seriesId && row.kind === kind))
      : undefined;
    const inSeries = readings.filter(
      (row) => row.kind === kind && seriesEventId(boundaries, rootCreatedAt(row), kind) === seriesId,
    );
    return assessKind(inSeries, limit, threshold, carOdometer, now, superseded);
  });
  const word = worst(views.map((view) => view.word));
  if (word === 'needs_action') {
    const withPercent = views.filter((view) => view.includeInAverage && view.percent !== null);
    const percent = withPercent.length === views.length && withPercent.length > 0
      ? Math.min(...withPercent.map((view) => view.percent as number))
      : null;
    return {
      word,
      label: null,
      percent,
      ratePerMile: null,
      milesLeft: null,
      includeInAverage: percent !== null,
    };
  }
  if (views.some((view) => view.label === 'stale')) {
    return { word: 'no_data', label: 'stale', percent: null, ratePerMile: null, milesLeft: null, includeInAverage: false };
  }
  if (views.some((view) => view.label === 'collecting data')) {
    return {
      word: 'no_data',
      label: 'collecting data',
      percent: null,
      ratePerMile: null,
      milesLeft: null,
      includeInAverage: false,
    };
  }
  if (word !== 'ok' && word !== 'watch') return emptyWear();
  const ready = views.every((view) => view.includeInAverage && view.percent !== null);
  if (!ready) return { ...emptyWear(), word: 'no_data' };
  const percents = views.map((view) => view.percent as number);
  const worstIndex = percents.indexOf(Math.min(...percents));
  return {
    word,
    label: null,
    percent: percents[worstIndex],
    ratePerMile: views[worstIndex].ratePerMile,
    milesLeft: views[worstIndex].milesLeft,
    includeInAverage: true,
  };
}

export function loadWearByNode(db: Store, vehicleId: string, now = new Date()): Map<string, WearView> {
  const boundaries = many<BoundaryRow>(
    db,
    `SELECT e.id AS id, e.vehicle_node_id AS vehicle_node_id, e.event_type AS event_type,
            e.event_seq AS event_seq, e.created_at AS created_at, e.after_json AS after_json
     FROM vehicle_node_events e
     JOIN vehicle_nodes n ON n.id = e.vehicle_node_id
     WHERE n.vehicle_id = ? AND e.event_type IN ('install', 'unit_change')`,
    [vehicleId],
  );
  const limits = many<LimitRow>(
    db,
    `SELECT l.id AS id, l.vehicle_node_id AS vehicle_node_id, l.kind AS kind, l.unit AS unit,
            l.new_value AS new_value, l.min_usable_value AS min_usable_value,
            l.day_max_age AS day_max_age, l.mile_max_age AS mile_max_age,
            l.series_event_id AS series_event_id, l.created_at AS created_at, l.rowid AS rowid
     FROM measurement_limits l
     JOIN vehicle_nodes n ON n.id = l.vehicle_node_id
     WHERE n.vehicle_id = ?`,
    [vehicleId],
  );
  const thresholds = many<ThresholdRow>(
    db,
    `SELECT t.vehicle_node_id AS vehicle_node_id, t.kind AS kind, t.series_event_id AS series_event_id,
            t.red_percent AS red_percent, t.amber_percent AS amber_percent,
            t.created_at AS created_at, t.rowid AS rowid
     FROM measurement_thresholds t
     JOIN vehicle_nodes n ON n.id = t.vehicle_node_id
     WHERE n.vehicle_id = ?`,
    [vehicleId],
  );
  const readings = many<ReadingRow>(
    db,
    `SELECT r.id AS id, r.vehicle_node_id AS vehicle_node_id, r.kind AS kind, r.value AS value,
            r.odometer_miles AS odometer_miles, r.measured_at AS measured_at, r.seq AS seq,
            r.created_at AS created_at, r.supersedes_reading_id AS supersedes_reading_id, r.rowid AS rowid
     FROM measurement_readings r
     JOIN vehicle_nodes n ON n.id = r.vehicle_node_id
     WHERE n.vehicle_id = ?`,
    [vehicleId],
  );
  const superseded = new Set(
    readings.map((row) => row.supersedes_reading_id).filter((id): id is string => id !== null),
  );
  const live = readings.filter((row) => !superseded.has(row.id));
  const latest = [...live].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.rowid - b.rowid).at(-1);
  const carOdometer = latest ? latest.odometer_miles : null;
  const nodeIds = new Set<string>([
    ...boundaries.map((row) => row.vehicle_node_id),
    ...limits.map((row) => row.vehicle_node_id),
    ...readings.map((row) => row.vehicle_node_id),
  ]);
  const result = new Map<string, WearView>();
  for (const nodeId of nodeIds) {
    result.set(
      nodeId,
      assessNodeWear(
        boundaries.filter((row) => row.vehicle_node_id === nodeId),
        limits.filter((row) => row.vehicle_node_id === nodeId),
        thresholds.filter((row) => row.vehicle_node_id === nodeId),
        readings.filter((row) => row.vehicle_node_id === nodeId),
        carOdometer,
        now,
      ),
    );
  }
  return result;
}
