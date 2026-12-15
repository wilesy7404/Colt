import crypto from 'node:crypto';
import { assessVehicle } from './assessment.ts';
import { audit } from './audit.ts';
import {
  NODE_DEPTH_CAP,
  installPositionFor,
  nodeIdFor,
  nodeShapeError,
  ownsInstallPosition,
} from './component-tree-migrate.ts';
import type { Store } from './db.ts';
import { many, one, rethrowSqlite, withTransaction } from './db.ts';
import { AppError } from './errors.ts';
import type { User } from './auth.ts';
import type { OverallStatus } from './status.ts';
import { loadWearByNode, type WearView } from './wear.ts';

export type RollupWord = 'needs_action' | 'no_data' | 'watch' | 'ok';

const ROLLUP_RANK: Record<RollupWord, number> = {
  needs_action: 4,
  no_data: 3,
  watch: 2,
  ok: 1,
};

type NodeRow = {
  id: string;
  vehicle_id: string;
  parent_id: string | null;
  stable_key: string;
  kind: string;
  position: string | null;
  display_name: string;
  category_id: string | null;
  fitment: string;
  wear_type: string;
  retired_at: string | null;
  created_at: string;
};

type InstallRow = {
  id: string;
  vehicle_id: string;
  position: string;
  status: string;
  vehicle_node_id: string | null;
  component_id: string | null;
  kit_id: string | null;
  part_id: string | null;
  part_description: string | null;
};

export type CreateNodeInput = {
  stableKey: string;
  kind: string;
  displayName: string;
  position: string | null;
  parentId: string | null;
  categoryId: string | null;
};

type TreeNode = {
  id: string;
  vehicleId: string;
  parentId: string | null;
  stableKey: string;
  kind: string;
  position: string | null;
  displayName: string;
  categoryId: string | null;
  fitment: string;
  wearType: string;
  retiredAt: string | null;
  createdAt: string;
  ownStatus: RollupWord;
  rollup: RollupWord;
  reasons: string[];
  label: string | null;
  installed: {
    partId: string | null;
    description: string | null;
    componentId: string | null;
    kitId: string | null;
    stockUnitId: null;
  } | null;
  childCount: number;
  children: TreeNode[];
  wear: WearView | null;
  measuredCount: { n: number; m: number };
  measuredAverage: number | null;
};

function worst(words: RollupWord[]): RollupWord {
  if (words.length === 0) return 'no_data';
  return words.reduce((best, word) => (ROLLUP_RANK[word] > ROLLUP_RANK[best] ? word : best));
}

function excluded(node: NodeRow): boolean {
  return node.retired_at !== null || node.fitment === 'removed' || node.fitment === 'replaced' || node.fitment === 'not_fitted';
}

function wordFromRule(status: OverallStatus, _wearType: string, approved: boolean): RollupWord {
  let word: RollupWord = 'no_data';
  if (status === 'failed_inspection' || status === 'due' || status === 'overdue') word = 'needs_action';
  else if (status === 'approaching') word = 'watch';
  else if (status === 'not_due') word = 'ok';
  if (!approved && word !== 'needs_action') word = 'no_data';
  return word;
}

function notOk(word: RollupWord): RollupWord {
  return word === 'ok' ? 'no_data' : word;
}

function loadInstalls(db: Store, vehicleId: string): InstallRow[] {
  return many<InstallRow>(
    db,
    `SELECT i.id AS id, i.vehicle_id AS vehicle_id, i.position AS position, i.status AS status,
            i.vehicle_node_id AS vehicle_node_id, i.component_id AS component_id, i.kit_id AS kit_id,
            p.id AS part_id, p.description AS part_description
     FROM installations i
     LEFT JOIN components c ON c.id = i.component_id
     LEFT JOIN kits k ON k.id = i.kit_id
     LEFT JOIN parts p ON p.id = COALESCE(c.part_id, k.part_id)
     WHERE i.vehicle_id = ? AND i.status = 'active'`,
    [vehicleId],
  );
}

function installationFor(node: NodeRow, installs: InstallRow[]): InstallRow | undefined {
  const linked = installs.find((row) => row.vehicle_node_id === node.id);
  if (linked) return linked;
  if (!ownsInstallPosition(node.stable_key)) return undefined;
  const position = installPositionFor(node.stable_key);
  return installs.find((row) => row.position === position);
}

function buildTree(db: Store, vehicleId: string, includeRetired: boolean): TreeNode[] {
  const rows = many<NodeRow>(db, 'SELECT * FROM vehicle_nodes WHERE vehicle_id = ?', [vehicleId]);
  const installs = loadInstalls(db, vehicleId);
  const assessment = assessVehicle(db, vehicleId);
  const wearByNode = loadWearByNode(db, vehicleId);
  const byParent = new Map<string | null, NodeRow[]>();
  for (const row of rows) {
    const key = row.parent_id;
    const list = byParent.get(key) ?? [];
    list.push(row);
    byParent.set(key, list);
  }
  const visible = (row: NodeRow) => includeRetired || row.retired_at === null;

  function walk(row: NodeRow): TreeNode & { measuredPercents: number[] } {
    const kids = (byParent.get(row.id) ?? []).filter(visible).map(walk);
    const countedKids = kids.filter(
      (child) =>
        child.retiredAt === null &&
        child.fitment !== 'removed' &&
        child.fitment !== 'replaced' &&
        child.fitment !== 'not_fitted',
    );
    const studItems = assessment.items.filter(
      (item) => row.kind === 'sealed_stud_set' && item.corner !== null && item.corner === row.position,
    );
    const reasons: string[] = [];
    let label: string | null = null;
    const words: RollupWord[] = [];
    for (const item of studItems) {
      const approved = item.ruleStatus === 'active' && !item.illustrativeDraft;
      words.push(wordFromRule(item.status, row.wear_type, approved));
      reasons.push(...item.reasons);
      if (label === null && item.label) label = item.label;
    }
    const wear = row.wear_type === 'measured' ? wearByNode.get(row.id) ?? {
      word: 'no_data' as const,
      label: 'NO DATA',
      percent: null,
      ratePerMile: null,
      milesLeft: null,
      includeInAverage: false,
    } : null;
    let own: RollupWord = words.length === 0 ? 'no_data' : worst(words);
    if (wear) own = words.length === 0 ? wear.word : worst([wear.word, ...words]);
    const childWords = countedKids.map((child) => child.rollup);
    let rollup = worst([own, ...childWords]);
    if (excluded(row)) {
      own = notOk(own);
      rollup = notOk(worst([own, ...childWords]));
    }
    const install = installationFor(row, installs);
    const selfMeasured = wear !== null && !excluded(row);
    const measuredPercents = [
      ...(selfMeasured && wear.includeInAverage && wear.percent !== null ? [wear.percent] : []),
      ...countedKids.flatMap((child) => child.measuredPercents),
    ];
    const measuredCount = {
      m: (selfMeasured ? 1 : 0) + countedKids.reduce((sum, child) => sum + child.measuredCount.m, 0),
      n: measuredPercents.length,
    };
    const measuredAverage = measuredPercents.length
      ? measuredPercents.reduce((sum, value) => sum + value, 0) / measuredPercents.length
      : null;
    return {
      id: row.id,
      vehicleId: row.vehicle_id,
      parentId: row.parent_id,
      stableKey: row.stable_key,
      kind: row.kind,
      position: row.position,
      displayName: row.display_name,
      categoryId: row.category_id,
      fitment: row.fitment,
      wearType: row.wear_type,
      retiredAt: row.retired_at,
      createdAt: row.created_at,
      ownStatus: own,
      rollup,
      reasons,
      label,
      installed: install
        ? {
            partId: install.part_id,
            description: install.part_description,
            componentId: install.component_id,
            kitId: install.kit_id,
            stockUnitId: null,
          }
        : null,
      childCount: kids.length,
      children: kids.map(({ measuredPercents: _percents, ...child }) => child),
      wear,
      measuredCount,
      measuredAverage,
      measuredPercents,
    };
  }

  return (byParent.get(null) ?? []).filter(visible).map(walk).map(({ measuredPercents: _percents, ...node }) => node);
}

function prune(node: TreeNode, depth: number, maxDepth: number): TreeNode {
  if (depth >= maxDepth) return { ...node, children: [] };
  return { ...node, children: node.children.map((child) => prune(child, depth + 1, maxDepth)) };
}

function envelope(db: Store, vehicleId: string) {
  const assessment = assessVehicle(db, vehicleId);
  return { certifiesSafety: false as const, readiness: assessment.readiness };
}

export function readDepth(value: string | null): number {
  if (value === null || value === '') return 1;
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new AppError(400, `depth must be an integer from 1 to ${NODE_DEPTH_CAP}.`, 'validation');
  }
  const depth = Number(value);
  if (depth > NODE_DEPTH_CAP) {
    throw new AppError(400, `depth must be an integer from 1 to ${NODE_DEPTH_CAP}.`, 'validation');
  }
  return depth;
}

export function listComponentTree(db: Store, vehicleId: string, depth: number, includeRetired: boolean) {
  const tree = buildTree(db, vehicleId, includeRetired).map((node) => prune(node, 1, depth));
  return { ...envelope(db, vehicleId), depth, nodes: tree };
}

export function getComponentNode(db: Store, vehicleId: string, nodeId: string, includeRetired: boolean) {
  const tree = buildTree(db, vehicleId, true);
  const node = findNode(tree, nodeId);
  if (!node || node.vehicleId !== vehicleId) throw new AppError(404, 'Component node was not found.', 'not_found');
  const children = includeRetired ? node.children : node.children.filter((child) => child.retiredAt === null);
  return {
    ...envelope(db, vehicleId),
    node: { ...node, children: children.map((child) => ({ ...child, children: [] })), childCount: children.length },
  };
}

function findNode(nodes: TreeNode[], id: string): TreeNode | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    const child = findNode(node.children, id);
    if (child) return child;
  }
  return undefined;
}

function requireVehicle(db: Store, vehicleId: string): void {
  const row = one(db, 'SELECT id FROM vehicles WHERE id = ?', [vehicleId]);
  if (!row) throw new AppError(404, 'Vehicle was not found.', 'not_found');
}

function assertParent(db: Store, vehicleId: string, parentId: string | null, nodeId: string): void {
  if (!parentId) return;
  let depth = 1;
  let current: string | null = parentId;
  const seen = new Set<string>();
  while (current) {
    if (current === nodeId || seen.has(current)) {
      throw new AppError(409, 'vehicle node parent would cycle', 'conflict');
    }
    const parent = one<NodeRow>(db, 'SELECT * FROM vehicle_nodes WHERE id = ?', [current]);
    if (!parent) throw new AppError(400, 'Parent node was not found.', 'validation');
    if (parent.vehicle_id !== vehicleId) throw new AppError(409, 'vehicle node parent is a different vehicle', 'conflict');
    if (parent.retired_at) throw new AppError(409, 'vehicle node parent is retired', 'conflict');
    seen.add(current);
    depth += 1;
    if (depth > NODE_DEPTH_CAP) throw new AppError(409, 'vehicle node subtree exceeds depth 8', 'conflict');
    current = parent.parent_id;
  }
}

function samePayload(row: NodeRow, input: CreateNodeInput): boolean {
  return (
    row.stable_key === input.stableKey &&
    row.kind === input.kind &&
    row.display_name === input.displayName &&
    (row.position ?? null) === input.position &&
    (row.parent_id ?? null) === input.parentId &&
    (row.category_id ?? null) === input.categoryId
  );
}

export function createVehicleNode(db: Store, actor: User, vehicleId: string, input: CreateNodeInput) {
  if (process.env.NODE_ENV === 'production' && input.stableKey.startsWith('SAMPLE-')) {
    throw new AppError(400, 'SAMPLE keys are not allowed in production.', 'validation');
  }
  input = { ...input, stableKey: input.stableKey.trim(), displayName: input.displayName.trim() };
  if (!input.stableKey || /\s/.test(input.stableKey)) {
    throw new AppError(400, 'stableKey is required.', 'validation');
  }
  if (!input.displayName) throw new AppError(400, 'displayName is required.', 'validation');
  const shape = nodeShapeError({ kind: input.kind, position: input.position, stableKey: input.stableKey });
  if (shape) throw new AppError(400, shape, 'validation');
  try {
    return withTransaction(db, () => {
      requireVehicle(db, vehicleId);
      if (input.categoryId) {
        const category = one(db, 'SELECT id FROM component_categories WHERE id = ?', [input.categoryId]);
        if (!category) throw new AppError(400, 'categoryId was not found.', 'validation');
      }
      const existing = one<NodeRow>(
        db,
        'SELECT * FROM vehicle_nodes WHERE vehicle_id = ? AND stable_key = ?',
        [vehicleId, input.stableKey],
      );
      if (existing) {
        if (!samePayload(existing, input)) {
          throw new AppError(409, 'A node with that stable key already exists with a different payload.', 'conflict');
        }
        return { created: false as const, node: getComponentNode(db, vehicleId, existing.id, true).node };
      }
      const id = nodeIdFor(vehicleId, input.stableKey);
      assertParent(db, vehicleId, input.parentId, id);
      const createdAt = new Date().toISOString();
      db.run(
        `INSERT INTO vehicle_nodes (
          id, vehicle_id, parent_id, stable_key, kind, position, display_name, category_id, catalog_node_id,
          fitment, wear_type, replaced_by_node_id, retired_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'unknown', 'unset', NULL, NULL, ?)`,
        [
          id,
          vehicleId,
          input.parentId,
          input.stableKey,
          input.kind,
          input.position,
          input.displayName,
          input.categoryId,
          createdAt,
        ],
      );
      const seq = one<{ m: number }>(db, 'SELECT COALESCE(MAX(event_seq), 0) AS m FROM vehicle_node_events');
      const after = {
        stableKey: input.stableKey,
        kind: input.kind,
        position: input.position,
        parentId: input.parentId,
      };
      db.run(
        `INSERT INTO vehicle_node_events (
          id, vehicle_node_id, event_type, event_seq, actor_user_id, system_generated, before_json, after_json, created_at
        ) VALUES (?, ?, 'create', ?, ?, 0, NULL, ?, ?)`,
        [crypto.randomUUID(), id, Number(seq?.m ?? 0) + 1, actor.id, JSON.stringify(after), createdAt],
      );
      audit(db, {
        actorUserId: actor.id,
        action: 'vehicle_node_created',
        entityType: 'vehicle_node',
        entityId: id,
        after,
      });
      return { created: true as const, node: getComponentNode(db, vehicleId, id, true).node };
    });
  } catch (error) {
    rethrowSqlite(error);
  }
}

function kindBlocked(db: Store, node: NodeRow): boolean {
  const owns = ownsInstallPosition(node.stable_key) ? 1 : 0;
  const position = installPositionFor(node.stable_key);
  const row = one(
    db,
    `SELECT id FROM installations
     WHERE vehicle_id = ? AND status = 'active' AND (
       vehicle_node_id = ? OR (? = 1 AND position = ?)
     )`,
    [node.vehicle_id, node.id, owns, position],
  );
  return Boolean(row);
}

export function changeNodeKind(db: Store, actor: User, vehicleId: string, nodeId: string, kind: unknown) {
  if (typeof kind !== 'string') {
    throw new AppError(400, 'kind must be system, assembly, slot, fluid, hub, brake, sealed_stud_set, or other.', 'validation');
  }
  return withTransaction(db, () => {
    requireVehicle(db, vehicleId);
    const node = one<NodeRow>(db, 'SELECT * FROM vehicle_nodes WHERE id = ? AND vehicle_id = ?', [nodeId, vehicleId]);
    if (!node) throw new AppError(404, 'Component node was not found.', 'not_found');
    const shape = nodeShapeError({ kind, position: node.position, stableKey: node.stable_key });
    if (shape) throw new AppError(400, shape, 'validation');
    if (kindBlocked(db, node)) {
      throw new AppError(409, 'That node has an active installation or an installed kit.', 'conflict');
    }
    if (node.kind === kind) return getComponentNode(db, vehicleId, node.id, true).node;
    const createdAt = new Date().toISOString();
    db.run('UPDATE vehicle_nodes SET kind = ? WHERE id = ?', [kind, node.id]);
    const seq = one<{ m: number }>(db, 'SELECT COALESCE(MAX(event_seq), 0) AS m FROM vehicle_node_events');
    const before = { kind: node.kind };
    const after = { kind };
    db.run(
      `INSERT INTO vehicle_node_events (
        id, vehicle_node_id, event_type, event_seq, actor_user_id, system_generated, before_json, after_json, created_at
      ) VALUES (?, ?, 'kind', ?, ?, 0, ?, ?, ?)`,
      [crypto.randomUUID(), node.id, Number(seq?.m ?? 0) + 1, actor.id, JSON.stringify(before), JSON.stringify(after), createdAt],
    );
    audit(db, {
      actorUserId: actor.id,
      action: 'vehicle_node_kind_changed',
      entityType: 'vehicle_node',
      entityId: node.id,
      before,
      after,
    });
    return getComponentNode(db, vehicleId, node.id, true).node;
  });
}

const WEAR_TYPES = ['measured', 'mileage', 'inspection', 'unset'] as const;

export function changeNodeWearType(db: Store, actor: User, vehicleId: string, nodeId: string, wearType: unknown) {
  if (typeof wearType !== 'string' || !(WEAR_TYPES as readonly string[]).includes(wearType)) {
    throw new AppError(400, 'wearType must be measured, mileage, inspection, or unset.', 'validation');
  }
  return withTransaction(db, () => {
    requireVehicle(db, vehicleId);
    const node = one<NodeRow>(db, 'SELECT * FROM vehicle_nodes WHERE id = ? AND vehicle_id = ?', [nodeId, vehicleId]);
    if (!node) throw new AppError(404, 'Component node was not found.', 'not_found');
    if (node.wear_type === wearType) return getComponentNode(db, vehicleId, node.id, true).node;
    const createdAt = new Date().toISOString();
    db.run('UPDATE vehicle_nodes SET wear_type = ? WHERE id = ?', [wearType, node.id]);
    const seq = one<{ m: number }>(db, 'SELECT COALESCE(MAX(event_seq), 0) AS m FROM vehicle_node_events');
    const before = { wearType: node.wear_type };
    const after = { wearType };
    db.run(
      `INSERT INTO vehicle_node_events (
        id, vehicle_node_id, event_type, event_seq, actor_user_id, system_generated, before_json, after_json, created_at
      ) VALUES (?, ?, 'wear_type', ?, ?, 0, ?, ?, ?)`,
      [crypto.randomUUID(), node.id, Number(seq?.m ?? 0) + 1, actor.id, JSON.stringify(before), JSON.stringify(after), createdAt],
    );
    audit(db, {
      actorUserId: actor.id,
      action: 'node_wear_type_changed',
      entityType: 'vehicle_node',
      entityId: node.id,
      before,
      after,
    });
    return getComponentNode(db, vehicleId, node.id, true).node;
  });
}
