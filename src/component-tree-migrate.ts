import crypto from 'node:crypto';
import type { Store } from './db.ts';
import { AppError } from './errors.ts';

export const NODE_DEPTH_CAP = 8;

const KINDS = ['system', 'assembly', 'slot', 'fluid', 'hub', 'brake', 'sealed_stud_set', 'other'] as const;
const POSITIONS = ['LF', 'RF', 'LR', 'RR', 'L', 'R'] as const;
const CORNERS = ['LF', 'RF', 'LR', 'RR'] as const;
const CORNER_KINDS = new Set(['hub', 'brake', 'sealed_stud_set']);

export type NodeKind = (typeof KINDS)[number];
export type NodePosition = (typeof POSITIONS)[number];

type ListedNode = {
  stableKey: string;
  parentKey: string | null;
  position: NodePosition | null;
  kind: NodeKind;
  displayName: string;
  categoryId?: string;
};

// Section 13, L side only. The other side is generated. Do not add rows that are not in that list.
const LISTED: ListedNode[] = [
  { stableKey: 'engine', parentKey: null, position: null, kind: 'system', displayName: 'Engine' },
  { stableKey: 'engine.oil', parentKey: 'engine', position: null, kind: 'fluid', displayName: 'Engine oil', categoryId: 'engine-oil' },
  { stableKey: 'engine.oil-filter', parentKey: 'engine', position: null, kind: 'slot', displayName: 'Oil filter' },
  { stableKey: 'engine.belts', parentKey: 'engine', position: null, kind: 'slot', displayName: 'Belts' },
  { stableKey: 'engine.pulleys', parentKey: 'engine', position: null, kind: 'slot', displayName: 'Pulleys' },
  { stableKey: 'fuel', parentKey: null, position: null, kind: 'system', displayName: 'Fuel' },
  { stableKey: 'fuel.tank', parentKey: 'fuel', position: null, kind: 'slot', displayName: 'Fuel tank' },
  { stableKey: 'fuel.pump', parentKey: 'fuel', position: null, kind: 'slot', displayName: 'Fuel pump' },
  { stableKey: 'exhaust', parentKey: null, position: null, kind: 'assembly', displayName: 'Exhaust' },
  { stableKey: 'driveshaft', parentKey: null, position: null, kind: 'slot', displayName: 'Driveshaft' },
  { stableKey: 'rear-diff', parentKey: null, position: null, kind: 'system', displayName: 'Rear diff' },
  { stableKey: 'rear-diff.unit', parentKey: 'rear-diff', position: null, kind: 'slot', displayName: 'Rear diff' },
  { stableKey: 'rear-diff.fluid', parentKey: 'rear-diff', position: null, kind: 'fluid', displayName: 'Diff fluid' },
  { stableKey: 'rear-axle', parentKey: null, position: null, kind: 'system', displayName: 'Rear axle' },
  { stableKey: 'rear-axle.lr', parentKey: 'rear-axle', position: 'LR', kind: 'slot', displayName: 'Rear axle L' },
  { stableKey: 'rear-hub', parentKey: null, position: null, kind: 'system', displayName: 'Rear hub' },
  { stableKey: 'rear-hub.lr', parentKey: 'rear-hub', position: 'LR', kind: 'hub', displayName: 'Rear hub L' },
  { stableKey: 'rear-hub.lr.stud-set', parentKey: 'rear-hub.lr', position: 'LR', kind: 'sealed_stud_set', displayName: 'Rear hub L stud set' },
  { stableKey: 'rear-suspension', parentKey: null, position: null, kind: 'system', displayName: 'Rear suspension' },
  { stableKey: 'rear-suspension.lr', parentKey: 'rear-suspension', position: 'LR', kind: 'assembly', displayName: 'Rear suspension L' },
  { stableKey: 'rear-suspension.lr.arms', parentKey: 'rear-suspension.lr', position: 'LR', kind: 'slot', displayName: 'Arms' },
  { stableKey: 'rear-suspension.lr.coilover', parentKey: 'rear-suspension.lr', position: 'LR', kind: 'slot', displayName: 'Coilover' },
  { stableKey: 'rear-brakes', parentKey: null, position: null, kind: 'system', displayName: 'Rear brakes' },
  { stableKey: 'rear-brakes.lr', parentKey: 'rear-brakes', position: 'LR', kind: 'brake', displayName: 'Rear brakes L' },
  { stableKey: 'rear-brakes.lr.rotor', parentKey: 'rear-brakes.lr', position: 'LR', kind: 'brake', displayName: 'Rotor' },
  { stableKey: 'rear-brakes.lr.pads', parentKey: 'rear-brakes.lr', position: 'LR', kind: 'brake', displayName: 'Pads' },
  { stableKey: 'rear-brakes.lr.caliper', parentKey: 'rear-brakes.lr', position: 'LR', kind: 'brake', displayName: 'Caliper' },
  { stableKey: 'front-suspension', parentKey: null, position: null, kind: 'system', displayName: 'Front suspension' },
  { stableKey: 'front-suspension.lf', parentKey: 'front-suspension', position: 'LF', kind: 'assembly', displayName: 'Front suspension L' },
  { stableKey: 'front-suspension.lf.arms', parentKey: 'front-suspension.lf', position: 'LF', kind: 'slot', displayName: 'Arms' },
  { stableKey: 'front-suspension.lf.coilover', parentKey: 'front-suspension.lf', position: 'LF', kind: 'slot', displayName: 'Coilover' },
  { stableKey: 'front-hub', parentKey: null, position: null, kind: 'system', displayName: 'Front hub' },
  { stableKey: 'front-hub.lf', parentKey: 'front-hub', position: 'LF', kind: 'hub', displayName: 'Front hub L' },
  { stableKey: 'front-hub.lf.stud-set', parentKey: 'front-hub.lf', position: 'LF', kind: 'sealed_stud_set', displayName: 'Front hub L stud set' },
  { stableKey: 'front-brakes', parentKey: null, position: null, kind: 'system', displayName: 'Front brakes' },
  { stableKey: 'front-brakes.lf', parentKey: 'front-brakes', position: 'LF', kind: 'brake', displayName: 'Front brakes L' },
  { stableKey: 'front-brakes.lf.rotor', parentKey: 'front-brakes.lf', position: 'LF', kind: 'brake', displayName: 'Rotor' },
  { stableKey: 'front-brakes.lf.pads', parentKey: 'front-brakes.lf', position: 'LF', kind: 'brake', displayName: 'Pads' },
  { stableKey: 'front-brakes.lf.caliper', parentKey: 'front-brakes.lf', position: 'LF', kind: 'brake', displayName: 'Caliper' },
  { stableKey: 'fluids', parentKey: null, position: null, kind: 'system', displayName: 'Fluids' },
  { stableKey: 'fluids.brake-fluid', parentKey: 'fluids', position: null, kind: 'fluid', displayName: 'Brake fluid' },
  { stableKey: 'fluids.coolant', parentKey: 'fluids', position: null, kind: 'fluid', displayName: 'Coolant' },
];

function otherSide(row: ListedNode): ListedNode {
  const from = row.position === 'LF' ? 'lf' : 'lr';
  const to = row.position === 'LF' ? 'rf' : 'rr';
  const swap = (key: string | null) => (key ? key.replace(`.${from}`, `.${to}`) : null);
  return {
    stableKey: swap(row.stableKey) as string,
    parentKey: swap(row.parentKey),
    position: row.position === 'LF' ? 'RF' : 'RR',
    kind: row.kind,
    displayName: row.displayName.replace(' L', ' R'),
    categoryId: row.categoryId,
  };
}

export function serviceableNodes(): ListedNode[] {
  const nodes: ListedNode[] = [];
  for (const row of LISTED) {
    nodes.push(row);
    if (row.position === 'LF' || row.position === 'LR') nodes.push(otherSide(row));
  }
  return nodes;
}

export const INSTALL_POSITION_MAP: { position: string; stableKey: string; categoryId?: string }[] = [
  { position: 'LF', stableKey: 'front-hub.lf.stud-set' },
  { position: 'RF', stableKey: 'front-hub.rf.stud-set' },
  { position: 'LR', stableKey: 'rear-hub.lr.stud-set' },
  { position: 'RR', stableKey: 'rear-hub.rr.stud-set' },
  { position: 'LF-pads', stableKey: 'front-brakes.lf.pads' },
  { position: 'RF-pads', stableKey: 'front-brakes.rf.pads' },
  { position: 'engine', stableKey: 'engine.oil', categoryId: 'engine-oil' },
];

const LEGACY_STUD_SLOT = /^(LF|RF|LR|RR)-[1-5]$/;

export function installPositionFor(stableKey: string): string {
  const mapped = INSTALL_POSITION_MAP.find((row) => row.stableKey === stableKey);
  return mapped ? mapped.position : stableKey;
}

export function ownsInstallPosition(stableKey: string): boolean {
  const position = installPositionFor(stableKey);
  const owner = INSTALL_POSITION_MAP.find((row) => row.position === position);
  if (!owner) return true;
  return owner.stableKey === stableKey;
}

export function nodeIdFor(vehicleId: string, stableKey: string): string {
  return `${vehicleId}:${stableKey}`;
}

export function nodeShapeError(input: {
  kind: string | null;
  position: string | null;
  stableKey: string;
}): string | null {
  if (input.kind === null || !(KINDS as readonly string[]).includes(input.kind)) {
    return 'kind must be system, assembly, slot, fluid, hub, brake, sealed_stud_set, or other.';
  }
  if (input.position !== null && !(POSITIONS as readonly string[]).includes(input.position)) {
    return 'position must be empty or one of LF, RF, LR, RR, L, R.';
  }
  if (CORNER_KINDS.has(input.kind) && (input.position === null || !(CORNERS as readonly string[]).includes(input.position))) {
    return 'hub, brake, and sealed_stud_set require position LF, RF, LR, or RR.';
  }
  const suffix = input.stableKey.slice(-2);
  if (suffix === '.l' && input.position !== 'L') return 'A stable key ending in .l requires position L.';
  if (suffix === '.r' && input.position !== 'R') return 'A stable key ending in .r requires position R.';
  if (input.position === 'L' && suffix !== '.l') return 'Position L is only allowed on a stable key ending in .l.';
  if (input.position === 'R' && suffix !== '.r') return 'Position R is only allowed on a stable key ending in .r.';
  return null;
}

export type InjectedVehicleNode = {
  stableKey: string;
  kind: string | null;
  position: string | null;
};

const TREE_TRIGGER_NAMES = [
  'vehicle_nodes_no_delete',
  'vehicle_nodes_stable_key_immutable',
  'vehicle_nodes_vehicle_immutable',
  'vehicle_nodes_retire_once',
  'vehicle_nodes_parent_guard_insert',
  'vehicle_nodes_parent_guard_update',
  'vehicle_node_events_no_delete',
  'vehicle_node_events_no_update',
  'vehicle_node_events_event_seq_monotonic',
] as const;

function statementEndingAtSemicolon(source: string, startToken: string): string {
  const start = source.indexOf(startToken);
  if (start < 0) throw new Error(`Missing SQL: ${startToken}`);
  const end = source.indexOf(';', start);
  if (end < 0) throw new Error(`Unterminated SQL: ${startToken}`);
  return source.slice(start, end + 1);
}

function triggerStatement(source: string, name: string): string {
  const token = `CREATE TRIGGER ${name}\n`;
  const start = source.indexOf(token);
  if (start < 0) throw new Error(`Missing trigger ${name}`);
  const end = source.indexOf('\nEND;', start);
  if (end < 0) throw new Error(`Unterminated trigger ${name}`);
  return source.slice(start, end + '\nEND;'.length);
}

function nextEventSeq(db: Store): number {
  const row = db.one<{ m: number | null }>('SELECT COALESCE(MAX(event_seq), 0) AS m FROM vehicle_node_events');
  return Number(row?.m ?? 0) + 1;
}

export function seedVehicleTree(db: Store, vehicleId: string): void {
  const existing = db.one<{ id: string }>('SELECT id FROM vehicle_nodes WHERE vehicle_id = ? LIMIT 1', [vehicleId]);
  if (existing) return;
  const createdAt = new Date().toISOString();
  for (const node of serviceableNodes()) {
    const id = nodeIdFor(vehicleId, node.stableKey);
    const parentId = node.parentKey ? nodeIdFor(vehicleId, node.parentKey) : null;
    const categoryId =
      node.categoryId && db.one('SELECT id FROM component_categories WHERE id = ?', [node.categoryId])
        ? node.categoryId
        : null;
    db.run(
      `INSERT INTO vehicle_nodes (
        id, vehicle_id, parent_id, stable_key, kind, position, display_name, category_id, catalog_node_id,
        fitment, wear_type, replaced_by_node_id, retired_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'unknown', 'unset', NULL, NULL, ?)`,
      [id, vehicleId, parentId, node.stableKey, node.kind, node.position, node.displayName, categoryId, createdAt],
    );
    const after = {
      stableKey: node.stableKey,
      kind: node.kind,
      position: node.position,
      parentId,
      systemGenerated: true,
    };
    db.run(
      `INSERT INTO vehicle_node_events (
        id, vehicle_node_id, event_type, event_seq, actor_user_id, system_generated, before_json, after_json, created_at
      ) VALUES (?, ?, 'create', ?, NULL, 1, NULL, ?, ?)`,
      [crypto.randomUUID(), id, nextEventSeq(db), JSON.stringify(after), createdAt],
    );
    db.run(
      `INSERT INTO audit_records (
        id, actor_user_id, action, entity_type, entity_id, before_json, after_json, created_at
      ) VALUES (?, NULL, 'vehicle_node_created', 'vehicle_node', ?, NULL, ?, ?)`,
      [crypto.randomUUID(), id, JSON.stringify(after), createdAt],
    );
  }
}

export function seedMissingVehicleTrees(db: Store): void {
  const vehicles = db.many<{ id: string }>('SELECT id FROM vehicles');
  for (const vehicle of vehicles) seedVehicleTree(db, vehicle.id);
}

type InstallLink = {
  id: string;
  vehicle_id: string;
  position: string;
  status: string;
  category_id: string | null;
};

function categoryMismatch(
  db: Store,
  row: { id: string; position: string; category_id: string | null },
  mapped: { stableKey: string; categoryId?: string },
): string | null {
  if (!mapped.categoryId) return null;
  const exists = db.one('SELECT id FROM component_categories WHERE id = ?', [mapped.categoryId]);
  if (!exists || row.category_id === mapped.categoryId) return null;
  return `installation ${row.id} at position ${row.position} is mapped onto ${mapped.stableKey} and must have category_id '${mapped.categoryId}' when that category row exists.`;
}

function linkInstallations(db: Store): void {
  const rows = db.many<InstallLink>(
    `SELECT i.id AS id, i.vehicle_id AS vehicle_id, i.position AS position, i.status AS status,
            COALESCE(cp.category_id, kp.category_id) AS category_id
     FROM installations i
     LEFT JOIN components c ON c.id = i.component_id
     LEFT JOIN parts cp ON cp.id = c.part_id
     LEFT JOIN kits k ON k.id = i.kit_id
     LEFT JOIN parts kp ON kp.id = k.part_id`,
  );
  for (const row of rows) {
    const mapped = INSTALL_POSITION_MAP.find((entry) => entry.position === row.position);
    if (mapped) {
      const categoryProblem = categoryMismatch(db, row, mapped);
      if (categoryProblem) throw new Error(`Refusing to migrate: ${categoryProblem}`);
      db.run(`UPDATE installations SET vehicle_node_id = ?, legacy_position = 0 WHERE id = ?`, [
        nodeIdFor(row.vehicle_id, mapped.stableKey),
        row.id,
      ]);
      continue;
    }
    if (LEGACY_STUD_SLOT.test(row.position)) {
      if (row.status === 'active') {
        throw new Error(
          `Refusing to migrate: active installation ${row.id} still uses legacy stud slot '${row.position}'.`,
        );
      }
      db.run(`UPDATE installations SET vehicle_node_id = NULL, legacy_position = 1 WHERE id = ?`, [row.id]);
      continue;
    }
    if (row.status === 'active') {
      throw new Error(
        `Refusing to migrate: active installation ${row.id} at position '${row.position}' is not in the component-tree position map.`,
      );
    }
    db.run(`UPDATE installations SET vehicle_node_id = NULL, legacy_position = 1 WHERE id = ?`, [row.id]);
  }
}

export function migrationBlockers(db: Store): string[] {
  const problems: string[] = [];
  if (db.one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'spec_values'")) {
    const roots = db.many<{ value_key: string; c: number }>(
      `SELECT value_key, COUNT(*) AS c FROM spec_values WHERE supersedes_id IS NULL GROUP BY value_key HAVING COUNT(*) > 1`,
    );
    for (const row of roots) problems.push(`spec_values.value_key '${row.value_key}' has ${row.c} rows with supersedes_id NULL.`);
    const duplicates = db.many<{ supersedes_id: string; c: number }>(
      `SELECT supersedes_id, COUNT(*) AS c FROM spec_values WHERE supersedes_id IS NOT NULL GROUP BY supersedes_id HAVING COUNT(*) > 1`,
    );
    for (const row of duplicates) problems.push(`spec_values.supersedes_id '${row.supersedes_id}' is used by ${row.c} rows.`);
  }
  if (db.one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'installations'")) {
    const rows = db.many<{ id: string; position: string; status: string; category_id: string | null }>(
      `SELECT i.id AS id, i.position AS position, i.status AS status, COALESCE(cp.category_id, kp.category_id) AS category_id
       FROM installations i
       LEFT JOIN components c ON c.id = i.component_id
       LEFT JOIN parts cp ON cp.id = c.part_id
       LEFT JOIN kits k ON k.id = i.kit_id
       LEFT JOIN parts kp ON kp.id = k.part_id`,
    );
    for (const row of rows) {
      const mapped = INSTALL_POSITION_MAP.find((entry) => entry.position === row.position);
      if (mapped) {
        const categoryProblem = categoryMismatch(db, row, mapped);
        if (categoryProblem) problems.push(categoryProblem);
        continue;
      }
      if (row.status !== 'active') continue;
      if (LEGACY_STUD_SLOT.test(row.position)) {
        problems.push(`active installation ${row.id} still uses legacy stud slot '${row.position}'.`);
      } else {
        problems.push(`active installation ${row.id} at position '${row.position}' is not in the component-tree position map.`);
      }
    }
  }
  return problems;
}

function assertSpecChain(db: Store): void {
  const roots = db.many<{ value_key: string; c: number }>(
    `SELECT value_key, COUNT(*) AS c
     FROM spec_values
     WHERE supersedes_id IS NULL
     GROUP BY value_key
     HAVING COUNT(*) > 1`,
  );
  if (roots.length > 0) {
    const first = roots[0];
    throw new Error(
      `Refusing to migrate: spec_values.value_key '${first.value_key}' has ${first.c} rows with supersedes_id NULL.`,
    );
  }
  const duplicates = db.many<{ supersedes_id: string; c: number }>(
    `SELECT supersedes_id, COUNT(*) AS c
     FROM spec_values
     WHERE supersedes_id IS NOT NULL
     GROUP BY supersedes_id
     HAVING COUNT(*) > 1`,
  );
  if (duplicates.length > 0) {
    const first = duplicates[0];
    throw new Error(
      `Refusing to migrate: spec_values.supersedes_id '${first.supersedes_id}' is used by ${first.c} rows.`,
    );
  }
}

export function migrateVehicleTree(
  db: Store,
  schemaSql: string,
  triggersSql: string,
  triggersV9Sql: string,
  inject?: InjectedVehicleNode,
): void {
  assertSpecChain(db);
  if (!db.one("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_spec_values_supersedes'")) {
    db.exec(statementEndingAtSemicolon(schemaSql, 'CREATE UNIQUE INDEX idx_spec_values_supersedes'));
  }
  if (!db.one("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_spec_values_one_root'")) {
    db.exec(statementEndingAtSemicolon(schemaSql, 'CREATE UNIQUE INDEX idx_spec_values_one_root'));
  }
  if (!db.one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vehicle_nodes'")) {
    db.exec(statementEndingAtSemicolon(schemaSql, 'CREATE TABLE vehicle_nodes ('));
    db.exec(statementEndingAtSemicolon(schemaSql, 'CREATE INDEX idx_vehicle_nodes_parent'));
    db.exec(statementEndingAtSemicolon(schemaSql, 'CREATE INDEX idx_vehicle_nodes_vehicle'));
    db.exec(statementEndingAtSemicolon(schemaSql, 'CREATE TABLE vehicle_node_events ('));
    db.exec(statementEndingAtSemicolon(schemaSql, 'CREATE INDEX idx_vehicle_node_events_node'));
  }
  for (const name of TREE_TRIGGER_NAMES) {
    if (!db.one('SELECT name FROM sqlite_master WHERE type = \'trigger\' AND name = ?', [name])) {
      db.exec(triggerStatement(triggersV9Sql, name));
    }
  }
  const installColumns = db.many<{ name: string }>('PRAGMA table_info(installations)');
  if (!installColumns.some((column) => column.name === 'vehicle_node_id')) {
    db.exec('DROP TRIGGER IF EXISTS installations_no_delete');
    db.exec('DROP TRIGGER IF EXISTS stock_reject_bad_correction');
    const createInstallations = statementEndingAtSemicolon(schemaSql, 'CREATE TABLE installations (');
    db.exec(createInstallations.replace('CREATE TABLE installations (', 'CREATE TABLE installations_v9 ('));
    db.exec(`
      INSERT INTO installations_v9 (
        id, component_id, kit_id, vehicle_id, position, installed_at, installed_by_user_id,
        lap_reading, engine_hours_reading, measurements_json, procedure_source, procedure_revision,
        notes, status, maintenance_transaction_id, created_at, vehicle_node_id, legacy_position
      )
      SELECT
        id, component_id, kit_id, vehicle_id, position, installed_at, installed_by_user_id,
        lap_reading, engine_hours_reading, measurements_json, procedure_source, procedure_revision,
        notes, status, maintenance_transaction_id, created_at, NULL, 0
      FROM installations
    `);
    db.exec('DROP TABLE installations');
    db.exec('ALTER TABLE installations_v9 RENAME TO installations');
    db.exec(statementEndingAtSemicolon(schemaSql, 'CREATE UNIQUE INDEX idx_installations_one_active_per_position'));
    db.exec(statementEndingAtSemicolon(schemaSql, 'CREATE INDEX idx_installations_component'));
    db.exec(triggerStatement(triggersSql, 'installations_no_delete'));
    db.exec(triggerStatement(triggersSql, 'stock_reject_bad_correction'));
  }
  seedMissingVehicleTrees(db);
  linkInstallations(db);
  if (inject) {
    const vehicle = db.one<{ id: string }>('SELECT id FROM vehicles ORDER BY created_at LIMIT 1');
    if (!vehicle) throw new Error('Refusing to migrate: injected vehicle node has no vehicle.');
    db.run(
      `INSERT INTO vehicle_nodes (
        id, vehicle_id, parent_id, stable_key, kind, position, display_name,
        fitment, wear_type, created_at
      ) VALUES (?, ?, NULL, ?, ?, ?, 'SAMPLE injection', 'unknown', 'unset', ?)`,
      [crypto.randomUUID(), vehicle.id, inject.stableKey, inject.kind, inject.position, new Date().toISOString()],
    );
  }
}

export function assertVehicleNodeGraph(db: Store): void {
  const nodes = db.many<{ id: string; parent_id: string | null; vehicle_id: string }>(
    'SELECT id, parent_id, vehicle_id FROM vehicle_nodes',
  );
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const node of nodes) {
    let depth = 1;
    let current = node.parent_id;
    const seen = new Set<string>([node.id]);
    while (current) {
      if (seen.has(current)) throw new AppError(400, 'Vehicle node parent would cycle.', 'backup');
      const parent = byId.get(current);
      if (!parent) throw new AppError(400, 'Vehicle node parent does not exist.', 'backup');
      if (parent.vehicle_id !== node.vehicle_id) {
        throw new AppError(400, 'Vehicle node parent is a different vehicle.', 'backup');
      }
      seen.add(current);
      depth += 1;
      if (depth > NODE_DEPTH_CAP) throw new AppError(400, 'Vehicle node subtree exceeds depth 8.', 'backup');
      current = parent.parent_id;
    }
  }
}
