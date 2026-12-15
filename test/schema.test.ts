import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newId } from '../src/db.ts';
import { createKit, onHand } from '../src/inventory.ts';
import { listCategories } from '../src/categories.ts';
import { listRules } from '../src/maintenance.ts';
import { studFixture, tempDb } from './helpers.ts';

test('a new database has identity, one empty-life wheel-stud policy, and no parts or usage history', () => {
  const db = tempDb();
  const vehicle = db.one('SELECT laps_total, engine_hours_total, notes FROM vehicles') as {
    laps_total: number | null;
    engine_hours_total: number | null;
    notes: string;
  };
  assert.equal(vehicle.laps_total, null);
  assert.equal(vehicle.engine_hours_total, null);
  assert.match(vehicle.notes, /No maintenance history/i);
  assert.equal((db.one('SELECT COUNT(*) AS c FROM parts') as { c: number }).c, 0);
  assert.equal((db.one('SELECT COUNT(*) AS c FROM kits') as { c: number }).c, 0);
  const rules = listRules(db);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].name, 'Wheel studs');
  assert.equal(rules[0].ruleKind, 'sealed_stud_set');
  assert.equal(rules[0].lapInterval, null);
  assert.equal(rules[0].engineHourInterval, null);
  assert.equal(rules[0].calendarIntervalDays, null);
  assert.equal(rules[0].numericLifeConfigured, false);
  assert.equal(rules[0].verifiedInterval, false);
  assert.equal(rules[0].sourceType, 'Colton decision 2026-10-25 (relayed by Sarg)');
  assert.equal(rules[0].lifeRequirement, 'none required');
  const categories = listCategories(db);
  assert.ok(categories.length >= 10);
  assert.equal(categories.every((category) => category.intervalsSeeded === false), true);
  assert.equal((db.one('SELECT COUNT(*) AS c FROM service_baselines') as { c: number }).c, 0);
  assert.equal((db.one('SELECT COUNT(*) AS c FROM installations') as { c: number }).c, 0);
  assert.equal((db.one('SELECT year FROM vehicles') as { year: number }).year, 2003);
  assert.equal((db.one(`SELECT value FROM schema_meta WHERE key = 'schema_version'`) as { value: string }).value, '10');
  assert.equal((db.one('PRAGMA user_version') as { user_version: number }).user_version, 10);
  db.close();
});

test('a defect cannot reference a checklist event that does not exist', () => {
  const db = tempDb();
  assert.equal((db.one('PRAGMA foreign_keys') as { foreign_keys: number }).foreign_keys, 1);
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  assert.throws(
    () =>
      db.run(
        `INSERT INTO defects (
          id, vehicle_id, location_note, severity, notes, status, reported_by_user_id, system_generated, reported_at,
          checklist_run_event_id
        ) VALUES ('def-missing-event', ?, 'Pedal', 'critical', 'Opened by close', 'open', NULL, 1, ?, 'missing-event')`,
        [vehicleId, '2024-01-01T00:00:00.000Z'],
      ),
    /FOREIGN KEY constraint failed/,
  );
  db.close();
});

test('every domain table uses a stable text id', () => {
  const db = tempDb();
  const tables = [
    'vehicles',
    'users',
    'parts',
    'kits',
    'stock_movements',
    'stock_units',
    'stock_events',
    'components',
    'installations',
    'removals',
    'maintenance_rules',
    'inspections',
    'sessions',
    'events',
    'audit_records',
    'maintenance_transactions',
    'service_baselines',
    'defects',
    'spec_values',
    'vehicle_nodes',
    'vehicle_node_events',
    'measurement_limits',
    'measurement_thresholds',
    'measurement_readings',
    'inspection_resolutions',
    'component_categories',
    'checklist_templates',
    'checklist_template_items',
    'checklist_runs',
    'checklist_run_items',
  ];
  for (const table of tables) {
    const columns = db.many(`PRAGMA table_info(${table})`) as { name: string; pk: number; type: string }[];
    const id = columns.find((column) => column.name === 'id');
    assert.ok(id, `${table} needs an id`);
    assert.equal(id.pk, 1);
    assert.match(id.type, /TEXT/i);
  }
  db.close();
});

test('sealed stud sets are locked to five and cannot be mixed or loosened', () => {
  const db = tempDb();
  assert.throws(() => {
    db.run(
      `INSERT INTO parts (
        id, catalog_number, description, unit_of_measure, category, kit_kind, sealed_set_size, created_at, updated_at
      ) VALUES (?, 'BAD', 'bad', 'set', '', 'sealed_stud_set', 4, 't', 't')`,
    [newId()]);
  });
  const { admin, part, kit } = studFixture(db, 'schema');
  assert.equal(part.sealedSetSize, 5);
  assert.equal(kit.components.length, 0);
  assert.equal(onHand(db, part.id), 1);
  assert.throws(() => {
    db.run(
      `INSERT INTO components (id, part_id, kit_id, status, physical_mark, notes, created_at, updated_at)
       VALUES (?, ?, ?, 'in_stock', '', '', 't', 't')`,
    [newId(), part.id, kit.id]);
  }, /no per-stud rows/);
  assert.throws(() => {
    db.run(
      `INSERT INTO components (id, part_id, kit_id, status, physical_mark, notes, created_at, updated_at)
       VALUES (?, ?, NULL, 'in_stock', '', '', 't', 't')`,
    [newId(), part.id]);
  }, /no per-stud rows|loose untracked/);
  createKit(db, admin, { partId: part.id, humanLabel: 'SET-other', location: '', notes: '' });
  assert.equal(onHand(db, part.id), 2);
  db.close();
});
