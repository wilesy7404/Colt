-- Phase 1 schema for the race-team maintenance ledger.
-- Identifiers are stable text IDs. Usage totals stay NULL until a session
-- is actually recorded. NULL means unknown, never "healthy" or zero.

CREATE TABLE schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE vehicles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  year INTEGER,
  make TEXT,
  model TEXT,
  notes TEXT NOT NULL DEFAULT '',
  laps_total REAL,
  engine_hours_total REAL,
  usage_tracking_started_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('administrator', 'race_day')),
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE auth_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

-- Data-driven catalog for the rest of the car. No intervals, torques, or part numbers.
-- tracking_class follows the inventory spec: sealed_kit, counted, bulk, serialized.
-- sealed_kit is reserved for the existing wheel-stud bags and is not seeded here.
CREATE TABLE component_categories (
  id TEXT PRIMARY KEY,
  group_key TEXT NOT NULL,
  name TEXT NOT NULL,
  spec_category TEXT NOT NULL CHECK (
    spec_category IN (
      'brake_pad', 'brake_rotor', 'filter', 'spare', 'brake_fluid', 'engine_oil', 'other_fluid', 'tire', 'other'
    )
  ),
  tracking_class TEXT CHECK (
    tracking_class IS NULL OR tracking_class IN ('sealed_kit', 'counted', 'bulk', 'serialized')
  ),
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  CHECK (
    (spec_category = 'other' AND tracking_class IS NULL)
    OR (spec_category = 'brake_pad' AND tracking_class = 'counted')
    OR (spec_category = 'brake_rotor' AND tracking_class = 'counted')
    OR (spec_category = 'filter' AND tracking_class = 'counted')
    OR (spec_category = 'spare' AND tracking_class = 'counted')
    OR (spec_category = 'brake_fluid' AND tracking_class = 'bulk')
    OR (spec_category = 'engine_oil' AND tracking_class = 'bulk')
    OR (spec_category = 'other_fluid' AND tracking_class = 'bulk')
    OR (spec_category = 'tire' AND tracking_class = 'serialized')
  )
);

-- Catalog identity. A part number is not a physical component and not a kit.
CREATE TABLE parts (
  id TEXT PRIMARY KEY,
  catalog_number TEXT UNIQUE,
  description TEXT NOT NULL,
  unit_of_measure TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  reorder_threshold REAL,
  minimum_quantity REAL,
  desired_quantity REAL,
  supplier_name TEXT NOT NULL DEFAULT '',
  purchasing_notes TEXT NOT NULL DEFAULT '',
  kit_kind TEXT NOT NULL DEFAULT 'none' CHECK (kit_kind IN ('none', 'sealed_stud_set')),
  sealed_set_size INTEGER,
  category_id TEXT REFERENCES component_categories(id),
  tracking_class TEXT CHECK (
    tracking_class IS NULL OR tracking_class IN ('counted', 'bulk', 'serialized')
  ),
  catalog_status TEXT NOT NULL DEFAULT 'draft' CHECK (catalog_status IN ('draft', 'approved', 'retired')),
  approval_source TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    kit_kind = 'sealed_stud_set'
    OR (catalog_number IS NOT NULL AND length(trim(catalog_number)) > 0)
  ),
  CHECK (
    (kit_kind = 'none' AND sealed_set_size IS NULL)
    OR (kit_kind = 'sealed_stud_set' AND sealed_set_size = 5)
  )
);

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
  name TEXT NOT NULL,
  series TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  starts_on TEXT,
  ends_on TEXT,
  expected_laps REAL,
  expected_engine_hours REAL,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE maintenance_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  part_id TEXT REFERENCES parts(id),
  category TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL CHECK (action IN ('inspect', 'replace', 'inspect_and_replace')),
  lap_interval REAL CHECK (lap_interval IS NULL OR lap_interval >= 0),
  engine_hour_interval REAL CHECK (engine_hour_interval IS NULL OR engine_hour_interval >= 0),
  calendar_interval_days INTEGER CHECK (calendar_interval_days IS NULL OR calendar_interval_days >= 0),
  warning_threshold_laps REAL CHECK (warning_threshold_laps IS NULL OR warning_threshold_laps >= 0),
  warning_threshold_hours REAL CHECK (warning_threshold_hours IS NULL OR warning_threshold_hours >= 0),
  warning_threshold_days INTEGER CHECK (warning_threshold_days IS NULL OR warning_threshold_days >= 0),
  critical_threshold_laps REAL CHECK (critical_threshold_laps IS NULL OR critical_threshold_laps >= 0),
  critical_threshold_hours REAL CHECK (critical_threshold_hours IS NULL OR critical_threshold_hours >= 0),
  critical_threshold_days INTEGER CHECK (critical_threshold_days IS NULL OR critical_threshold_days >= 0),
  required_measurements_json TEXT NOT NULL DEFAULT '[]',
  required_signoffs_json TEXT NOT NULL DEFAULT '[]',
  procedure_source TEXT NOT NULL CHECK (length(trim(procedure_source)) > 0),
  procedure_revision TEXT NOT NULL CHECK (length(trim(procedure_revision)) > 0),
  source_type TEXT NOT NULL CHECK (source_type IN (
    'team policy',
    'team policy (community research)',
    'community research',
    'owner manual',
    'sanctioning body rule',
    'failure investigation',
    'Colton decision 2026-10-25 (relayed by Sarg)',
    'unspecified'
  )),
  policy_text TEXT NOT NULL DEFAULT '',
  life_requirement TEXT NOT NULL DEFAULT 'not stated' CHECK (life_requirement IN ('not stated', 'none required')),
  rule_kind TEXT NOT NULL DEFAULT 'vehicle' CHECK (rule_kind IN ('vehicle', 'sealed_stud_set')),
  safety_critical INTEGER NOT NULL DEFAULT 0 CHECK (safety_critical IN (0, 1)),
  rule_status TEXT NOT NULL DEFAULT 'draft' CHECK (rule_status IN ('draft', 'proposed', 'active', 'retired')),
  illustrative_draft INTEGER NOT NULL DEFAULT 0 CHECK (illustrative_draft IN (0, 1)),
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (illustrative_draft = 0 OR rule_status = 'draft')
);

-- Drafts do not consume stock or establish a service baseline.
-- Status becomes committed only inside the same transaction as those effects.
CREATE TABLE maintenance_transactions (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
  rule_id TEXT REFERENCES maintenance_rules(id),
  kind TEXT NOT NULL CHECK (kind IN ('initial_installation', 'replacement', 'inspection_only', 'top_up')),
  status TEXT NOT NULL CHECK (status IN ('draft', 'committed', 'aborted')),
  payload_json TEXT NOT NULL,
  recorded_signoffs_json TEXT NOT NULL DEFAULT '[]',
  validation_error TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  committed_at TEXT,
  committed_by_user_id TEXT REFERENCES users(id)
);

-- One row per physical sealed set. Stock of wheel studs is counted in sets of five.
CREATE TABLE kits (
  id TEXT PRIMARY KEY,
  human_label TEXT NOT NULL UNIQUE,
  part_id TEXT NOT NULL REFERENCES parts(id),
  status TEXT NOT NULL CHECK (status IN ('sealed', 'opened', 'consumed', 'scrapped')),
  location TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  opened_at TEXT,
  opened_by_user_id TEXT REFERENCES users(id),
  consumed_at TEXT,
  consumed_by_transaction_id TEXT REFERENCES maintenance_transactions(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Serialized units and bulk containers. Sealed stud bags stay in kits.
-- `retired` is entered only by an explicit audited administrator action.
CREATE TABLE stock_units (
  id TEXT PRIMARY KEY,
  part_id TEXT NOT NULL REFERENCES parts(id),
  tracking_class TEXT NOT NULL CHECK (tracking_class IN ('serialized', 'bulk')),
  state TEXT NOT NULL CHECK (state IN (
    'in_stock', 'installed', 'removed - pending disposition', 'scrapped', 'retired',
    'sealed', 'opened', 'empty'
  )),
  group_id TEXT,
  quantity_remaining REAL CHECK (quantity_remaining IS NULL OR quantity_remaining >= 0),
  capacity REAL,
  unit_code TEXT,
  usage_count INTEGER,
  usage_label TEXT,
  condition TEXT CHECK (condition IS NULL OR condition IN ('new', 'used')),
  location_note TEXT NOT NULL DEFAULT '',
  received_at TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (tracking_class != 'serialized' OR condition IN ('new', 'used'))
);

-- Install or removal of one kit or one serialized unit. Append-only.
CREATE TABLE stock_events (
  id TEXT PRIMARY KEY,
  maintenance_transaction_id TEXT NOT NULL REFERENCES maintenance_transactions(id),
  stock_unit_id TEXT REFERENCES stock_units(id),
  kit_id TEXT REFERENCES kits(id),
  related_movement_id TEXT,
  history_unknown INTEGER NOT NULL DEFAULT 0 CHECK (history_unknown IN (0, 1)),
  part_id TEXT REFERENCES parts(id),
  vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
  event_kind TEXT NOT NULL CHECK (event_kind IN ('installation', 'removal')),
  wheel_corner TEXT CHECK (wheel_corner IS NULL OR wheel_corner IN ('LF', 'RF', 'LR', 'RR')),
  position_note TEXT,
  removal_reason_code TEXT CHECK (removal_reason_code IS NULL OR removal_reason_code IN ('failure', 'other')),
  removal_reason_detail TEXT,
  disposition TEXT,
  occurred_at TEXT NOT NULL,
  performed_at TEXT,
  committed_by_user_id TEXT NOT NULL REFERENCES users(id),
  technician_user_id TEXT NOT NULL REFERENCES users(id),
  CHECK (event_kind != 'removal' OR (
    removal_reason_code IS NOT NULL AND length(trim(COALESCE(removal_reason_detail, ''))) > 0
  ))
);

CREATE TABLE stock_movements (
  id TEXT PRIMARY KEY,
  part_id TEXT NOT NULL REFERENCES parts(id),
  kit_id TEXT REFERENCES kits(id),
  stock_unit_id TEXT REFERENCES stock_units(id),
  movement_type TEXT NOT NULL CHECK (
    movement_type IN (
      'receive', 'reserve', 'release_reservation', 'consume', 'adjust', 'open_kit', 'return', 'scrap'
    )
  ),
  quantity_delta REAL NOT NULL,
  authorized_negative_exception INTEGER NOT NULL DEFAULT 0 CHECK (authorized_negative_exception = 0),
  exception_reason TEXT,
  maintenance_transaction_id TEXT REFERENCES maintenance_transactions(id),
  reason_code TEXT,
  reason_text TEXT,
  related_movement_id TEXT REFERENCES stock_movements(id),
  related_stock_event_id TEXT REFERENCES stock_events(id),
  idempotency_key TEXT UNIQUE,
  request_hash TEXT,
  notes TEXT NOT NULL DEFAULT '',
  catalog_number_snapshot TEXT,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  CHECK (movement_type != 'consume' OR maintenance_transaction_id IS NOT NULL),
  CHECK (movement_type != 'return' OR related_movement_id IS NOT NULL),
  CHECK (movement_type != 'return' OR length(trim(COALESCE(reason_text, ''))) > 0),
  CHECK (
    reason_code IS NULL
    OR reason_code != 'consume_correction'
    OR (
      movement_type = 'adjust'
      AND related_movement_id IS NOT NULL
      AND length(trim(COALESCE(reason_text, ''))) > 0
    )
  )
);

-- Physical component identity. kit_id is immutable once written (see triggers).
CREATE TABLE components (
  id TEXT PRIMARY KEY,
  part_id TEXT NOT NULL REFERENCES parts(id),
  kit_id TEXT REFERENCES kits(id),
  status TEXT NOT NULL CHECK (
    status IN ('in_stock', 'installed', 'removed', 'failed', 'scrapped', 'evidence')
  ),
  physical_mark TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- One row per place on one car. parent_id is the only parent. kind is required by CHECK
-- (a NULL CHECK would pass in SQLite). Corner kinds and .l/.r keys use IS / IS NOT.
CREATE TABLE vehicle_nodes (
  id TEXT PRIMARY KEY,
  vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
  parent_id TEXT REFERENCES vehicle_nodes(id),
  stable_key TEXT NOT NULL,
  kind TEXT,
  position TEXT,
  display_name TEXT NOT NULL,
  category_id TEXT REFERENCES component_categories(id),
  catalog_node_id TEXT,
  fitment TEXT NOT NULL DEFAULT 'unknown' CHECK (
    fitment IN ('oem_fitted', 'replaced', 'added', 'removed', 'not_fitted', 'unknown')
  ),
  wear_type TEXT NOT NULL DEFAULT 'unset' CHECK (
    wear_type IN ('measured', 'mileage', 'inspection', 'unset')
  ),
  replaced_by_node_id TEXT REFERENCES vehicle_nodes(id),
  retired_at TEXT,
  replace_at_miles REAL,
  created_at TEXT NOT NULL,
  UNIQUE (vehicle_id, stable_key),
  CHECK (parent_id IS NULL OR parent_id != id),
  CHECK (fitment != 'replaced' OR replaced_by_node_id IS NOT NULL),
  CHECK (position IS NULL OR position IN ('LF', 'RF', 'LR', 'RR', 'L', 'R')),
  CHECK (
    kind IS NOT NULL
    AND kind IN (
      'system', 'assembly', 'slot', 'fluid', 'hub', 'brake', 'sealed_stud_set', 'other'
    )
  ),
  CHECK (
    kind NOT IN ('hub', 'sealed_stud_set', 'brake')
    OR (position IS NOT NULL AND position IN ('LF', 'RF', 'LR', 'RR'))
  ),
  CHECK (substr(stable_key, -2) != '.l' OR position IS 'L'),
  CHECK (substr(stable_key, -2) != '.r' OR position IS 'R'),
  CHECK (position IS NOT 'L' OR substr(stable_key, -2) = '.l'),
  CHECK (position IS NOT 'R' OR substr(stable_key, -2) = '.r'),
  CHECK (replace_at_miles IS NULL OR replace_at_miles >= 0)
);

CREATE INDEX idx_vehicle_nodes_parent ON vehicle_nodes(parent_id);
CREATE INDEX idx_vehicle_nodes_vehicle ON vehicle_nodes(vehicle_id);

-- Append-only. event_seq is the only order. A system row has a null actor.
CREATE TABLE vehicle_node_events (
  id TEXT PRIMARY KEY,
  vehicle_node_id TEXT NOT NULL REFERENCES vehicle_nodes(id),
  event_type TEXT NOT NULL CHECK (
    event_type IN (
      'create', 'reparent', 'fitment', 'retire', 'wear_type', 'kind', 'install', 'unit_change'
    )
  ),
  event_seq INTEGER NOT NULL UNIQUE CHECK (event_seq >= 1),
  actor_user_id TEXT REFERENCES users(id),
  system_generated INTEGER NOT NULL DEFAULT 0 CHECK (system_generated IN (0, 1)),
  before_json TEXT,
  after_json TEXT,
  created_at TEXT NOT NULL,
  CHECK (actor_user_id IS NOT NULL OR system_generated = 1),
  CHECK (system_generated = 0 OR actor_user_id IS NULL)
);

CREATE INDEX idx_vehicle_node_events_node ON vehicle_node_events(vehicle_node_id, event_seq);

CREATE TABLE installations (
  id TEXT PRIMARY KEY,
  component_id TEXT REFERENCES components(id),
  kit_id TEXT REFERENCES kits(id),
  vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
  position TEXT NOT NULL,
  installed_at TEXT NOT NULL,
  installed_by_user_id TEXT NOT NULL REFERENCES users(id),
  lap_reading REAL,
  engine_hours_reading REAL,
  measurements_json TEXT NOT NULL DEFAULT '{}',
  procedure_source TEXT NOT NULL DEFAULT '',
  procedure_revision TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('active', 'superseded')),
  maintenance_transaction_id TEXT NOT NULL REFERENCES maintenance_transactions(id),
  created_at TEXT NOT NULL,
  vehicle_node_id TEXT REFERENCES vehicle_nodes(id),
  legacy_position INTEGER NOT NULL DEFAULT 0 CHECK (legacy_position IN (0, 1)),
  CHECK (component_id IS NOT NULL OR kit_id IS NOT NULL)
);

-- One active set per vehicle position. A second stud bag at the same corner cannot stay active.
CREATE UNIQUE INDEX idx_installations_one_active_per_position
ON installations(vehicle_id, position)
WHERE status = 'active';

CREATE TABLE removals (
  id TEXT PRIMARY KEY,
  installation_id TEXT NOT NULL REFERENCES installations(id),
  component_id TEXT REFERENCES components(id),
  kit_id TEXT REFERENCES kits(id),
  removed_at TEXT NOT NULL,
  removed_by_user_id TEXT NOT NULL REFERENCES users(id),
  lap_reading REAL,
  engine_hours_reading REAL,
  reason TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK (
    disposition IN ('reused', 'failed', 'scrapped', 'inspected', 'retained_as_evidence', 'unknown')
  ),
  failure_evidence_notes TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  maintenance_transaction_id TEXT NOT NULL REFERENCES maintenance_transactions(id),
  created_at TEXT NOT NULL,
  CHECK (component_id IS NOT NULL OR kit_id IS NOT NULL)
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
  event_id TEXT REFERENCES events(id),
  name TEXT NOT NULL,
  laps_completed REAL NOT NULL,
  engine_hours_added REAL NOT NULL,
  laps_total_after REAL,
  engine_hours_total_after REAL,
  totals_before_were_unknown INTEGER NOT NULL CHECK (totals_before_were_unknown IN (0, 1)),
  meter_note TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  client_request_id TEXT NOT NULL UNIQUE,
  corrects_session_id TEXT REFERENCES sessions(id),
  replacement_laps REAL,
  replacement_engine_hours REAL,
  recorded_by_user_id TEXT NOT NULL REFERENCES users(id),
  recorded_at TEXT NOT NULL,
  CHECK (
    corrects_session_id IS NOT NULL
    OR (laps_completed >= 0 AND engine_hours_added >= 0)
  )
);

CREATE TABLE inspections (
  id TEXT PRIMARY KEY,
  vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
  event_id TEXT REFERENCES events(id),
  session_id TEXT REFERENCES sessions(id),
  rule_id TEXT REFERENCES maintenance_rules(id),
  component_id TEXT REFERENCES components(id),
  kit_id TEXT REFERENCES kits(id),
  inspection_kind TEXT NOT NULL CHECK (inspection_kind IN ('pre_event', 'pre_session', 'component', 'other')),
  result TEXT NOT NULL CHECK (result IN ('pass', 'fail', 'incomplete', 'unknown')),
  measurements_json TEXT NOT NULL DEFAULT '{}',
  notes TEXT NOT NULL DEFAULT '',
  performed_by_user_id TEXT NOT NULL REFERENCES users(id),
  performed_at TEXT NOT NULL,
  maintenance_transaction_id TEXT REFERENCES maintenance_transactions(id),
  created_at TEXT NOT NULL
);

-- An administrator resolution of a car-level failure. The failure row stays.
CREATE TABLE inspection_resolutions (
  id TEXT PRIMARY KEY,
  inspection_id TEXT NOT NULL UNIQUE REFERENCES inspections(id),
  evidence_json TEXT NOT NULL,
  resolved_by_user_id TEXT NOT NULL REFERENCES users(id),
  resolved_at TEXT NOT NULL
);

-- A baseline may exist only when established_by_transaction_id is already committed.
CREATE TABLE service_baselines (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL REFERENCES maintenance_rules(id),
  vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
  position TEXT,
  baseline_laps REAL,
  baseline_engine_hours REAL,
  baseline_date TEXT NOT NULL,
  established_by_transaction_id TEXT NOT NULL REFERENCES maintenance_transactions(id),
  created_at TEXT NOT NULL
);

CREATE TABLE defects (
  id TEXT PRIMARY KEY,
  vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
  component_id TEXT REFERENCES components(id),
  category_id TEXT REFERENCES component_categories(id),
  location_note TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('needs_review', 'critical', 'safety_critical')),
  notes TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved')) DEFAULT 'open',
  reported_by_user_id TEXT REFERENCES users(id),
  system_generated INTEGER NOT NULL DEFAULT 0 CHECK (system_generated IN (0, 1)),
  reported_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution_notes TEXT NOT NULL DEFAULT '',
  checklist_run_id TEXT,
  checklist_run_item_id TEXT,
  checklist_run_event_id TEXT REFERENCES checklist_run_events(id),
  idempotency_key TEXT,
  CHECK (reported_by_user_id IS NOT NULL OR system_generated = 1),
  CHECK (system_generated = 0 OR reported_by_user_id IS NULL)
);

-- One revision per row. Editing a value inserts a new revision; old rows stay.
CREATE TABLE spec_values (
  id TEXT PRIMARY KEY,
  value_key TEXT NOT NULL,
  revision TEXT NOT NULL,
  value_text TEXT NOT NULL,
  unit TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN (
    'team policy',
    'team policy (community research)',
    'community research',
    'owner manual',
    'sanctioning body rule',
    'failure investigation'
  )),
  source TEXT NOT NULL CHECK (length(trim(source)) > 0),
  approved_by TEXT NOT NULL CHECK (length(trim(approved_by)) > 0),
  approved_on TEXT NOT NULL CHECK (length(trim(approved_on)) > 0),
  decision_label TEXT NOT NULL DEFAULT '',
  supersedes_id TEXT REFERENCES spec_values(id),
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (value_key, revision)
);

CREATE TABLE audit_records (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT REFERENCES users(id),
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  created_at TEXT NOT NULL
);

-- Admin-defined event prep. The signer on a run item is the authenticated user.
CREATE TABLE checklist_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE checklist_template_items (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES checklist_templates(id),
  sort_order INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  safety_critical INTEGER NOT NULL CHECK (safety_critical IN (0, 1)),
  category_id TEXT REFERENCES component_categories(id),
  component_id TEXT REFERENCES components(id),
  created_at TEXT NOT NULL
);

CREATE TABLE checklist_runs (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES checklist_templates(id),
  event_id TEXT NOT NULL REFERENCES events(id),
  vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
  status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'abandoned')),
  client_request_id TEXT NOT NULL UNIQUE,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  completed_at TEXT,
  completed_by_user_id TEXT REFERENCES users(id),
  abandoned_at TEXT,
  abandoned_by_user_id TEXT REFERENCES users(id),
  close_idempotency_key TEXT
);

CREATE UNIQUE INDEX idx_checklist_one_active_per_template_vehicle
ON checklist_runs(template_id, vehicle_id)
WHERE status = 'in_progress';

CREATE UNIQUE INDEX idx_checklist_close_idempotency
ON checklist_runs(close_idempotency_key)
WHERE close_idempotency_key IS NOT NULL;

CREATE TABLE checklist_run_events (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES checklist_runs(id),
  event_type TEXT NOT NULL CHECK (event_type IN ('started', 'completed', 'abandoned')),
  actor_user_id TEXT REFERENCES users(id),
  system_generated INTEGER NOT NULL DEFAULT 0 CHECK (system_generated IN (0, 1)),
  created_at TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  CHECK (actor_user_id IS NOT NULL OR system_generated = 1),
  CHECK (system_generated = 0 OR actor_user_id IS NULL)
);

CREATE TABLE checklist_run_items (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES checklist_runs(id),
  template_item_id TEXT NOT NULL REFERENCES checklist_template_items(id),
  result TEXT NOT NULL CHECK (result IN ('pending', 'pass', 'fail', 'not_checked')),
  notes TEXT NOT NULL DEFAULT '',
  signed_by_user_id TEXT REFERENCES users(id),
  signed_at TEXT,
  component_id TEXT REFERENCES components(id),
  UNIQUE (run_id, template_item_id)
);

CREATE TABLE top_ups (
  id TEXT PRIMARY KEY,
  maintenance_transaction_id TEXT NOT NULL UNIQUE REFERENCES maintenance_transactions(id),
  part_id TEXT NOT NULL REFERENCES parts(id),
  vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
  position TEXT NOT NULL,
  quantity REAL NOT NULL CHECK (quantity > 0),
  unit TEXT NOT NULL CHECK (length(trim(unit)) > 0),
  notes TEXT NOT NULL DEFAULT '',
  recorded_by_user_id TEXT NOT NULL REFERENCES users(id),
  performed_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_components_kit ON components(kit_id);
CREATE INDEX idx_stock_part ON stock_movements(part_id);
CREATE INDEX idx_stock_unit ON stock_movements(stock_unit_id);
CREATE INDEX idx_stock_events_unit ON stock_events(stock_unit_id);
CREATE INDEX idx_stock_events_kit ON stock_events(kit_id);
CREATE INDEX idx_installations_component ON installations(component_id);
CREATE INDEX idx_baselines_rule_vehicle ON service_baselines(rule_id, vehicle_id);
CREATE INDEX idx_audit_entity ON audit_records(entity_type, entity_id);
CREATE INDEX idx_inspections_rule ON inspections(rule_id, vehicle_id);
CREATE INDEX idx_top_ups_part ON top_ups(part_id);
CREATE INDEX idx_checklist_run_events_run ON checklist_run_events(run_id);
CREATE UNIQUE INDEX idx_defects_idempotency_key ON defects(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX idx_spec_values_supersedes ON spec_values(supersedes_id) WHERE supersedes_id IS NOT NULL;
CREATE UNIQUE INDEX idx_spec_values_one_root ON spec_values(value_key) WHERE supersedes_id IS NULL;

-- Append-only limit revisions. new_value and min_usable_value stay null until an administrator sets them.
-- day_max_age and mile_max_age live on this same revision. Nothing here is seeded.
CREATE TABLE measurement_limits (
  id TEXT PRIMARY KEY,
  vehicle_node_id TEXT NOT NULL REFERENCES vehicle_nodes(id),
  kind TEXT NOT NULL CHECK (length(trim(kind)) > 0),
  unit TEXT NOT NULL CHECK (length(trim(unit)) > 0),
  new_value REAL,
  min_usable_value REAL,
  day_max_age INTEGER,
  mile_max_age REAL,
  series_event_id TEXT NOT NULL REFERENCES vehicle_node_events(id),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  CHECK (day_max_age IS NULL OR (day_max_age = CAST(day_max_age AS INTEGER) AND day_max_age >= 1)),
  CHECK (mile_max_age IS NULL OR mile_max_age > 0),
  CHECK (new_value IS NULL OR min_usable_value IS NULL OR new_value >= min_usable_value)
);

CREATE INDEX idx_measurement_limits_node ON measurement_limits(vehicle_node_id, kind, series_event_id);

-- Append-only red and amber thresholds for one node and kind. Null stays null. Nothing is seeded.
CREATE TABLE measurement_thresholds (
  id TEXT PRIMARY KEY,
  vehicle_node_id TEXT NOT NULL REFERENCES vehicle_nodes(id),
  kind TEXT NOT NULL CHECK (length(trim(kind)) > 0),
  series_event_id TEXT NOT NULL REFERENCES vehicle_node_events(id),
  red_percent REAL,
  amber_percent REAL,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  CHECK (red_percent IS NULL OR (red_percent >= 0 AND red_percent <= 1)),
  CHECK (amber_percent IS NULL OR (amber_percent >= 0 AND amber_percent <= 1)),
  CHECK (red_percent IS NULL OR amber_percent IS NULL OR red_percent <= amber_percent)
);

CREATE INDEX idx_measurement_thresholds_node ON measurement_thresholds(vehicle_node_id, kind, series_event_id);

-- Append-only. seq orders a node's readings. created_at does not. A correction points at the row it supersedes.
CREATE TABLE measurement_readings (
  id TEXT PRIMARY KEY,
  vehicle_node_id TEXT NOT NULL REFERENCES vehicle_nodes(id),
  kind TEXT NOT NULL CHECK (length(trim(kind)) > 0),
  -- 10000 and 1000000 are input-sanity caps, not wear limits and not specifications.
  value REAL NOT NULL CHECK (value >= 0 AND value <= 10000),
  unit TEXT NOT NULL CHECK (length(trim(unit)) > 0),
  odometer_miles REAL NOT NULL CHECK (odometer_miles >= 0 AND odometer_miles <= 1000000),
  measured_at TEXT NOT NULL,
  recorded_by_user_id TEXT NOT NULL REFERENCES users(id),
  session_id TEXT REFERENCES sessions(id),
  event_id TEXT REFERENCES events(id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  created_at TEXT NOT NULL,
  supersedes_reading_id TEXT REFERENCES measurement_readings(id),
  reason TEXT,
  idempotency_key TEXT,
  request_hash TEXT,
  CHECK (supersedes_reading_id IS NULL OR supersedes_reading_id != id),
  CHECK (supersedes_reading_id IS NULL OR length(trim(reason)) > 0),
  CHECK (supersedes_reading_id IS NOT NULL OR reason IS NULL)
);

CREATE INDEX idx_measurement_readings_node ON measurement_readings(vehicle_node_id, seq);
CREATE INDEX idx_measurement_readings_idempotency ON measurement_readings(idempotency_key);
CREATE UNIQUE INDEX idx_measurement_readings_supersedes
ON measurement_readings(supersedes_reading_id)
WHERE supersedes_reading_id IS NOT NULL;

INSERT INTO schema_meta (key, value) VALUES ('schema_version', '10');
