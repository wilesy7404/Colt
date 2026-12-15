import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRoutes } from '../src/app.ts';
import { effectCounts } from '../src/maintenance.ts';
import { api, login, withServer } from './helpers.ts';

test('health does not claim sync, a native app, or verified intervals', async () => {
  await withServer(async ({ base }) => {
    const health = await api(base, null, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.offlineSync, false);
    assert.equal(health.body.crossDeviceSync, false);
    assert.equal(health.body.nativeIphoneApp, false);
    assert.equal(health.body.serviceIntervalsVerified, false);
    assert.equal(health.body.maintenanceHistorySeeded, false);
  });
});

test('race-day users cannot change rules, users, or backups', async () => {
  await withServer(async ({ db, base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const vehicles = await api(base, adminToken, 'GET', '/api/vehicles');
    const vehicleId = vehicles.body.vehicles[0].id as string;

    const created = await api(base, adminToken, 'POST', '/api/maintenance-rules', {
      name: 'Brake fluid check',
      action: 'inspect',
      procedureSource: 'Team notes pending a verified source',
      procedureRevision: 'draft-0',
      sourceType: 'team policy',
      ruleStatus: 'draft',
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.rule.lapInterval, null);
    assert.equal(created.body.rule.engineHourInterval, null);
    assert.equal(created.body.rule.calendarIntervalDays, null);

    const unauthenticated = await api(base, null, 'GET', '/api/vehicles');
    assert.equal(unauthenticated.status, 401);

    const crewRead = await api(base, crewToken, 'GET', '/api/maintenance-rules');
    assert.equal(crewRead.status, 200);

    const crewPatch = await api(base, crewToken, 'PATCH', `/api/maintenance-rules/${created.body.rule.id}`, {
      lapInterval: 50,
    });
    assert.equal(crewPatch.status, 403);
    const rejectedUpdate = db.one(
      `SELECT actor_user_id FROM audit_records WHERE action = 'rule_update_rejected' AND entity_id = ?`,
      [created.body.rule.id],
    ) as { actor_user_id: string } | undefined;
    assert.ok(rejectedUpdate);

    const crewCreate = await api(base, crewToken, 'POST', '/api/maintenance-rules', {
      name: 'Silent change',
      action: 'replace',
      procedureSource: 'no',
      procedureRevision: 'no',
      sourceType: 'team policy',
      lapInterval: 10,
    });
    assert.equal(crewCreate.status, 403);

    const crewUser = await api(base, crewToken, 'POST', '/api/users', {
      username: 'extra',
      displayName: 'Extra',
      role: 'administrator',
      password: 'long-enough',
    });
    assert.equal(crewUser.status, 403);

    const snapshot = await api(base, adminToken, 'GET', '/api/admin/export');
    assert.equal(snapshot.status, 200);
    const crewRestore = await api(base, crewToken, 'POST', '/api/admin/restore', snapshot.body);
    assert.equal(crewRestore.status, 403);

    const consume = await api(base, adminToken, 'POST', '/api/stock-movements', {
      partId: 'missing',
      movementType: 'consume',
      quantityDelta: -1,
    });
    assert.equal(consume.status, 422);

    const inspection = await api(base, crewToken, 'POST', '/api/inspections', {
      vehicleId,
      inspectionKind: 'pre_session',
      result: 'unknown',
      performedAt: new Date().toISOString(),
      notes: 'Not finished',
    });
    assert.equal(inspection.status, 201);
    assert.equal(effectCounts(db).baselines, 0);
    assert.equal(effectCounts(db).consumes, 0);

    const reread = await api(base, adminToken, 'GET', '/api/maintenance-rules');
    const brake = reread.body.rules.find((rule: { name: string }) => rule.name === 'Brake fluid check');
    assert.equal(brake.lapInterval, null);
    assert.equal(brake.sourceType, 'team policy');
  });
});

test('the archived prototype is not served', async () => {
  await withServer(async ({ base }) => {
    const directory = await fetch(`${base}/archive/prototype/`);
    const page = await fetch(`${base}/archive/prototype/index.html`);
    assert.equal(directory.status, 404);
    assert.equal(page.status, 404);
  });
});

test('race-day users cannot export, create parts, kits, stock, events, vehicles, or read the audit log', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const vehicles = await api(base, adminToken, 'GET', '/api/vehicles');
    const vehicleId = vehicles.body.vehicles[0].id as string;
    assert.equal((await api(base, crewToken, 'GET', '/api/admin/export')).status, 403);
    assert.equal(
      (
        await api(base, crewToken, 'POST', '/api/parts', {
          catalogNumber: 'CREW-PART',
          description: 'no',
          unitOfMeasure: 'each',
          kitKind: 'none',
        })
      ).status,
      403,
    );
    assert.equal((await api(base, crewToken, 'POST', '/api/kits', { partId: 'none', humanLabel: 'nope' })).status, 403);
    assert.equal(
      (
        await api(base, crewToken, 'POST', '/api/stock-movements', {
          partId: 'none',
          movementType: 'adjust',
          quantityDelta: 1,
        })
      ).status,
      403,
    );
    assert.equal((await api(base, crewToken, 'POST', '/api/events', { vehicleId, name: 'nope' })).status, 403);
    assert.equal((await api(base, crewToken, 'POST', '/api/vehicles', { name: 'nope' })).status, 403);
    assert.equal((await api(base, crewToken, 'GET', '/api/audit-records')).status, 403);
    const parts = await api(base, adminToken, 'GET', '/api/parts');
    assert.equal(parts.body.parts.length, 0);
  });
});

test('a crew 400 or 413 on an admin route is an audited 403 before the body is parsed', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const vehiclesBefore = await api(base, adminToken, 'GET', '/api/vehicles');
    const usersBefore = await api(base, adminToken, 'GET', '/api/users');

    const malformedUser = await fetch(`${base}/api/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${crewToken}` },
      body: '{',
    });
    const malformedUserBody = await malformedUser.json() as { error: string };
    assert.equal(malformedUser.status, 403);
    assert.equal(malformedUserBody.error, 'forbidden');

    const emptyVehicle = await api(base, crewToken, 'POST', '/api/vehicles', {});
    assert.equal(emptyVehicle.status, 403);
    assert.equal(emptyVehicle.body.error, 'forbidden');

    const malformedRule = await fetch(`${base}/api/maintenance-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${crewToken}` },
      body: '{',
    });
    assert.equal(malformedRule.status, 403);

    const malformedCategory = await fetch(`${base}/api/component-categories`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${crewToken}` },
      body: '{',
    });
    assert.equal(malformedCategory.status, 403);

    const oversized = await fetch(`${base}/api/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${crewToken}` },
      body: 'x'.repeat(1_000_001),
    });
    const oversizedBody = await oversized.json() as { error: string };
    assert.equal(oversized.status, 403);
    assert.equal(oversizedBody.error, 'forbidden');

    const malformedRestore = await fetch(`${base}/api/admin/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${crewToken}` },
      body: '{',
    });
    assert.equal(malformedRestore.status, 403);

    const adminMalformed = await fetch(`${base}/api/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: '{',
    });
    const adminMalformedBody = await adminMalformed.json() as { error: string };
    assert.equal(adminMalformed.status, 400);
    assert.equal(adminMalformedBody.error, 'json');

    const adminOversized = await fetch(`${base}/api/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: 'x'.repeat(1_000_001),
    });
    const adminOversizedBody = await adminOversized.json() as { error: string };
    assert.equal(adminOversized.status, 413);
    assert.equal(adminOversizedBody.error, 'payload_too_large');

    const usersAfter = await api(base, adminToken, 'GET', '/api/users');
    const vehiclesAfter = await api(base, adminToken, 'GET', '/api/vehicles');
    assert.equal(usersAfter.body.users.length, usersBefore.body.users.length);
    assert.equal(vehiclesAfter.body.vehicles.length, vehiclesBefore.body.vehicles.length);
    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    const actions = audit.body.auditRecords.map((row: { action: string }) => row.action);
    for (const action of [
      'user_create_rejected',
      'vehicle_create_rejected',
      'rule_create_rejected',
      'category_create_rejected',
      'event_create_rejected',
      'restore_rejected',
    ]) {
      assert.equal(actions.includes(action), true, action);
    }
  });
});

test('a crew restore with a JSON body is an audited 403', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const denied = await api(base, crewToken, 'POST', '/api/admin/restore', {});
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, 'forbidden');
    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    const row = audit.body.auditRecords.find((record: { action: string; entityId: string }) => record.action === 'restore_rejected' && record.entityId === 'restore');
    assert.ok(row);
    assert.equal(JSON.parse(row.afterJson).status, 403);
  });
});

test('a crew rule create with a bad body is an audited 403', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const before = await api(base, adminToken, 'GET', '/api/maintenance-rules');
    const denied = await api(base, crewToken, 'POST', '/api/maintenance-rules', { action: 'not-an-action' });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, 'forbidden');
    const after = await api(base, adminToken, 'GET', '/api/maintenance-rules');
    assert.equal(after.body.rules.length, before.body.rules.length);
    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    const row = audit.body.auditRecords.find((record: { action: string }) => record.action === 'rule_create_rejected');
    assert.ok(row);
    assert.equal(JSON.parse(row.afterJson).status, 403);
  });
});

const ROUTE_ACCESS: {
  method: string;
  pathname: string;
  access: 'admin' | 'crew';
  action?: string;
  entityType?: string;
  entity?: string;
}[] = [
  { method: 'POST', pathname: '/api/session', access: 'crew' },
  { method: 'DELETE', pathname: '/api/session', access: 'crew' },
  { method: 'POST', pathname: '/api/me/password', access: 'crew' },
  { method: 'POST', pathname: '/api/vehicles', access: 'admin', action: 'vehicle_create_rejected', entityType: 'vehicle', entity: 'vehicles' },
  { method: 'PATCH', pathname: '/api/vehicles/:id', access: 'admin', action: 'vehicle_year_correction_rejected', entityType: 'vehicle', entity: 'id' },
  { method: 'POST', pathname: '/api/users', access: 'admin', action: 'user_create_rejected', entityType: 'user', entity: 'users' },
  { method: 'POST', pathname: '/api/component-categories', access: 'admin', action: 'category_create_rejected', entityType: 'component_category', entity: 'categories' },
  { method: 'POST', pathname: '/api/parts/:id/tracking', access: 'admin', action: 'part_tracking_rejected', entityType: 'part', entity: 'id' },
  { method: 'POST', pathname: '/api/parts', access: 'admin', action: 'part_create_rejected', entityType: 'part', entity: 'catalog' },
  { method: 'POST', pathname: '/api/parts/:id/approve', access: 'admin', action: 'catalog_approve_rejected', entityType: 'part', entity: 'id' },
  { method: 'POST', pathname: '/api/kits', access: 'admin', action: 'kit_receive_rejected', entityType: 'kit', entity: 'catalog' },
  { method: 'POST', pathname: '/api/kits/:id/open', access: 'crew' },
  { method: 'POST', pathname: '/api/stock-movements', access: 'admin', action: 'stock_movement_rejected', entityType: 'part', entity: 'stock' },
  { method: 'PATCH', pathname: '/api/parts/:id', access: 'admin', action: 'part_update_rejected', entityType: 'part', entity: 'id' },
  { method: 'POST', pathname: '/api/components', access: 'admin', action: 'component_create_rejected', entityType: 'part', entity: 'catalog' },
  { method: 'POST', pathname: '/api/maintenance-rules', access: 'admin', action: 'rule_create_rejected', entityType: 'maintenance_rule', entity: 'rules' },
  { method: 'PATCH', pathname: '/api/maintenance-rules/:id', access: 'admin', action: 'rule_update_rejected', entityType: 'maintenance_rule', entity: 'id' },
  { method: 'POST', pathname: '/api/spec-values/:key/revisions', access: 'admin', action: 'spec_revision_rejected', entityType: 'spec_value', entity: 'id' },
  { method: 'POST', pathname: '/api/inspections', access: 'crew' },
  { method: 'POST', pathname: '/api/inspections/:id/resolve', access: 'admin', action: 'inspection_resolve_rejected', entityType: 'inspection', entity: 'id' },
  { method: 'POST', pathname: '/api/sessions', access: 'crew' },
  { method: 'POST', pathname: '/api/sessions/:id/corrections', access: 'admin', action: 'session_correction_rejected', entityType: 'session', entity: 'id' },
  { method: 'POST', pathname: '/api/events', access: 'admin', action: 'event_create_rejected', entityType: 'event', entity: 'events' },
  { method: 'POST', pathname: '/api/defects', access: 'crew' },
  { method: 'POST', pathname: '/api/defects/:id/resolve', access: 'admin', action: 'defect_resolve_rejected', entityType: 'defect', entity: 'id' },
  { method: 'POST', pathname: '/api/checklist-templates', access: 'admin', action: 'checklist_template_rejected', entityType: 'checklist_template', entity: 'templates' },
  { method: 'POST', pathname: '/api/checklist-templates/:id/items', access: 'admin', action: 'checklist_item_rejected', entityType: 'checklist_template', entity: 'id' },
  { method: 'POST', pathname: '/api/events/:id/checklist-runs', access: 'crew' },
  { method: 'POST', pathname: '/api/checklist-runs/:id/complete', access: 'crew' },
  { method: 'POST', pathname: '/api/checklist-runs/:id/abandon', access: 'admin', action: 'checklist_run_abandon_rejected', entityType: 'checklist_run', entity: 'id' },
  { method: 'POST', pathname: '/api/checklist-runs/:id/items/:itemId', access: 'crew' },
  { method: 'POST', pathname: '/api/maintenance-transactions', access: 'crew' },
  { method: 'POST', pathname: '/api/maintenance-transactions/:id/commit', access: 'crew' },
  { method: 'POST', pathname: '/api/maintenance-transactions/:id/abort', access: 'crew' },
  { method: 'POST', pathname: '/api/cars/:id/components', access: 'admin', action: 'node_create_rejected', entityType: 'vehicle_node', entity: 'components' },
  { method: 'POST', pathname: '/api/cars/:id/components/:nodeId/kind', access: 'admin', action: 'vehicle_node_kind_rejected', entityType: 'vehicle_node', entity: 'nodeId' },
  { method: 'POST', pathname: '/api/cars/:id/components/:nodeId/wear-type', access: 'admin', action: 'node_wear_type_rejected', entityType: 'vehicle_node', entity: 'nodeId' },
  { method: 'POST', pathname: '/api/cars/:id/components/:nodeId/measurement-unit', access: 'admin', action: 'measurement_unit_rejected', entityType: 'vehicle_node', entity: 'nodeId' },
  { method: 'POST', pathname: '/api/cars/:id/components/:nodeId/measurement-limits/carry-over', access: 'admin', action: 'measurement_limit_carry_rejected', entityType: 'vehicle_node', entity: 'nodeId' },
  { method: 'POST', pathname: '/api/cars/:id/components/:nodeId/measurement-limits', access: 'admin', action: 'measurement_limit_rejected', entityType: 'vehicle_node', entity: 'nodeId' },
  { method: 'POST', pathname: '/api/cars/:id/components/:nodeId/measurement-thresholds', access: 'admin', action: 'measurement_threshold_rejected', entityType: 'vehicle_node', entity: 'nodeId' },
  { method: 'POST', pathname: '/api/cars/:id/components/:nodeId/measurements/:readingId/corrections', access: 'admin', action: 'measurement_correct_rejected', entityType: 'measurement_reading', entity: 'readingId' },
  { method: 'POST', pathname: '/api/cars/:id/measurements/pit', access: 'crew' },
  { method: 'POST', pathname: '/api/cars/:id/measurements/check', access: 'crew' },
  { method: 'GET', pathname: '/api/admin/export', access: 'admin', action: 'backup_export_rejected', entityType: 'backup', entity: 'export' },
  { method: 'POST', pathname: '/api/admin/restore', access: 'admin', action: 'restore_rejected', entityType: 'backup', entity: 'restore' },
];

test('classified routes match buildRoutes and each admin route audits its own entity', async () => {
  const required = buildRoutes().filter((candidate) => candidate.method !== 'GET' || candidate.pathname.startsWith('/api/admin/'));
  assert.equal(ROUTE_ACCESS.length, required.length);
  for (const candidate of required) {
    const row = ROUTE_ACCESS.find((entry) => entry.method === candidate.method && entry.pathname === candidate.pathname);
    assert.ok(row, `${candidate.method} ${candidate.pathname} is not in the access table`);
    if (row.access === 'admin') {
      assert.ok(candidate.admin, `${candidate.pathname} is not marked admin`);
      assert.equal(candidate.admin.entityType, row.entityType, `${candidate.pathname} entityType`);
      assert.equal(candidate.admin.action, row.action, `${candidate.pathname} action`);
      assert.equal(candidate.admin.entity, row.entity, `${candidate.pathname} entity`);
    } else assert.equal(candidate.admin, undefined, `${candidate.pathname} is marked admin`);
  }
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const adminRows = required.filter((candidate) => candidate.admin);
    for (const candidate of adminRows) {
      const row = ROUTE_ACCESS.find((entry) => entry.method === candidate.method && entry.pathname === candidate.pathname);
      assert.ok(row?.action && row.entityType && row.entity);
      const pathname = candidate.pathname.replace(/:([A-Za-z]+)/g, 'missing');
      const before = await api(base, adminToken, 'GET', '/api/audit-records');
      const beforeIds = new Set((before.body.auditRecords as { id: string }[]).map((record) => record.id));
      const response = await fetch(`${base}${pathname}`, {
        method: candidate.method,
        headers: { authorization: `Bearer ${crewToken}`, ...(candidate.method === 'GET' ? {} : { 'content-type': 'application/json' }) },
        body: candidate.method === 'GET' ? undefined : '{}',
      });
      assert.equal(response.status, 403, `${candidate.method} ${candidate.pathname}`);
      await response.json();
      const after = await api(base, adminToken, 'GET', '/api/audit-records');
      const entityId = row.entity === 'id' || row.entity === 'nodeId' || row.entity === 'tagId' || row.entity === 'readingId' ? 'missing' : row.entity;
      const created = (after.body.auditRecords as { id: string; action: string; entityType: string; entityId: string }[])
        .filter((record) => !beforeIds.has(record.id));
      assert.equal(
        created.some((record) => record.action === row.action && record.entityType === row.entityType && record.entityId === entityId),
        true,
        `${candidate.method} ${candidate.pathname} expected ${row.action} ${row.entityType} ${entityId}`,
      );
    }
  });
});

function sampleVehicle() {
  return {
    name: 'Sample Courier',
    year: 1998,
    make: 'Sample',
    model: 'Courier',
    notes: 'Fictional sample vehicle',
  };
}

test('an administrator corrects a vehicle year and the audit stores before and after', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const admin = await api(base, adminToken, 'GET', '/api/me');
    const created = await api(base, adminToken, 'POST', '/api/vehicles', sampleVehicle());
    assert.equal(created.status, 201);
    const vehicleId = created.body.vehicle.id as string;
    assert.equal(created.body.vehicle.year, 1998);

    const corrected = await api(base, adminToken, 'PATCH', `/api/vehicles/${vehicleId}`, { year: 2001 });
    assert.equal(corrected.status, 200);
    assert.equal(corrected.body.vehicle.year, 2001);
    assert.equal(corrected.body.vehicle.name, 'Sample Courier');
    assert.equal(corrected.body.vehicle.make, 'Sample');
    assert.equal(corrected.body.vehicle.model, 'Courier');
    assert.equal(corrected.body.vehicle.notes, 'Fictional sample vehicle');

    const listed = await api(base, adminToken, 'GET', '/api/vehicles');
    const saved = listed.body.vehicles.find((vehicle: { id: string }) => vehicle.id === vehicleId);
    assert.equal(saved.year, 2001);

    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    const records = audit.body.auditRecords.filter(
      (record: { action: string; entityId: string }) => record.action === 'vehicle_year_corrected' && record.entityId === vehicleId,
    );
    assert.equal(records.length, 1);
    assert.equal(records[0].entityType, 'vehicle');
    assert.equal(records[0].actorUserId, admin.body.user.id);
    assert.deepEqual(JSON.parse(records[0].beforeJson), { year: 1998 });
    assert.deepEqual(JSON.parse(records[0].afterJson), { year: 2001 });
  });
});

test('a crew vehicle year correction is an audited 403', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const crew = await api(base, crewToken, 'GET', '/api/me');
    const created = await api(base, adminToken, 'POST', '/api/vehicles', sampleVehicle());
    assert.equal(created.status, 201);
    const vehicleId = created.body.vehicle.id as string;

    const denied = await api(base, crewToken, 'PATCH', `/api/vehicles/${vehicleId}`, { year: 2001 });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, 'forbidden');
    const empty = await api(base, crewToken, 'PATCH', `/api/vehicles/${vehicleId}`, {});
    assert.equal(empty.status, 403);
    assert.equal(empty.body.error, 'forbidden');

    const listed = await api(base, adminToken, 'GET', '/api/vehicles');
    const saved = listed.body.vehicles.find((vehicle: { id: string }) => vehicle.id === vehicleId);
    assert.equal(saved.year, 1998);

    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    const rejected = audit.body.auditRecords.filter(
      (record: { action: string; entityId: string; entityType: string; actorUserId: string; afterJson: string }) =>
        record.action === 'vehicle_year_correction_rejected' && record.entityId === vehicleId,
    );
    assert.equal(rejected.length, 2);
    for (const record of rejected) {
      assert.equal(record.entityType, 'vehicle');
      assert.equal(record.actorUserId, crew.body.user.id);
      assert.equal(JSON.parse(record.afterJson).status, 403);
    }
  });
});

test('a crew vehicle year correction with malformed JSON is an audited 403', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const created = await api(base, adminToken, 'POST', '/api/vehicles', sampleVehicle());
    assert.equal(created.status, 201);
    const vehicleId = created.body.vehicle.id as string;
    const response = await fetch(`${base}/api/vehicles/${vehicleId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${crewToken}` },
      body: '{',
    });
    const body = await response.json() as { error: string };
    assert.equal(response.status, 403);
    assert.equal(body.error, 'forbidden');

    const listed = await api(base, adminToken, 'GET', '/api/vehicles');
    const saved = listed.body.vehicles.find((vehicle: { id: string }) => vehicle.id === vehicleId);
    assert.equal(saved.year, 1998);
    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    const record = audit.body.auditRecords.find(
      (row: { action: string; entityId: string; entityType: string; afterJson: string }) =>
        row.action === 'vehicle_year_correction_rejected' && row.entityId === vehicleId,
    );
    assert.ok(record);
    assert.equal(record.entityType, 'vehicle');
    assert.equal(JSON.parse(record.afterJson).status, 403);
  });
});

test('a vehicle year correction rejects every field except year', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const created = await api(base, adminToken, 'POST', '/api/vehicles', sampleVehicle());
    assert.equal(created.status, 201);
    const vehicleId = created.body.vehicle.id as string;
    const extra = await api(base, adminToken, 'PATCH', `/api/vehicles/${vehicleId}`, { year: 2001, make: 'Other' });
    assert.equal(extra.status, 400);
    assert.equal(extra.body.error, 'validation');

    const listed = await api(base, adminToken, 'GET', '/api/vehicles');
    const saved = listed.body.vehicles.find((vehicle: { id: string; year: number; make: string }) => vehicle.id === vehicleId);
    assert.equal(saved.year, 1998);
    assert.equal(saved.make, 'Sample');
    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    assert.equal(
      audit.body.auditRecords.some((record: { action: string }) => record.action === 'vehicle_year_corrected'),
      false,
    );
  });
});

test('a vehicle year must be an integer from 1900 through next year', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const created = await api(base, adminToken, 'POST', '/api/vehicles', sampleVehicle());
    assert.equal(created.status, 201);
    const vehicleId = created.body.vehicle.id as string;
    const max = new Date().getFullYear() + 1;
    for (const year of [1899, 1998.5, max + 1, null, '2001']) {
      const denied = await api(base, adminToken, 'PATCH', `/api/vehicles/${vehicleId}`, { year });
      assert.equal(denied.status, 400, String(year));
      assert.equal(denied.body.error, 'validation', String(year));
    }
    const missing = await api(base, adminToken, 'PATCH', `/api/vehicles/${vehicleId}`, {});
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error, 'validation');

    const low = await api(base, adminToken, 'PATCH', `/api/vehicles/${vehicleId}`, { year: 1900 });
    assert.equal(low.status, 200);
    assert.equal(low.body.vehicle.year, 1900);
    const high = await api(base, adminToken, 'PATCH', `/api/vehicles/${vehicleId}`, { year: max });
    assert.equal(high.status, 200);
    assert.equal(high.body.vehicle.year, max);
    const listed = await api(base, adminToken, 'GET', '/api/vehicles');
    const saved = listed.body.vehicles.find((vehicle: { id: string }) => vehicle.id === vehicleId);
    assert.equal(saved.year, max);
    assert.equal(saved.make, 'Sample');
    assert.equal(saved.model, 'Courier');
  });
});

test('a same-year correction returns 409 with no update, no audit, and no updated_at change', async () => {
  await withServer(async ({ db, base }) => {
    const adminToken = await login(base, 'admin');
    const created = await api(base, adminToken, 'POST', '/api/vehicles', sampleVehicle());
    assert.equal(created.status, 201);
    const vehicleId = created.body.vehicle.id as string;
    const sentinel = '1991-06-15T00:00:00.000Z';
    db.run(`UPDATE vehicles SET updated_at = ? WHERE id = ?`, [sentinel, vehicleId]);
    const auditsBefore = (
      db.one(`SELECT COUNT(*) AS c FROM audit_records`) as { c: number }
    ).c;
    db.exec(`
      CREATE TEMP TRIGGER qa_forbid_same_year_update
      BEFORE UPDATE ON vehicles
      BEGIN
        SELECT RAISE(ABORT, 'qa same year update');
      END;
    `);
    try {
      const same = await api(base, adminToken, 'PATCH', `/api/vehicles/${vehicleId}`, { year: 1998 });
      assert.equal(same.status, 409);
      assert.equal(same.body.error, 'conflict');
      const row = db.one(`SELECT year, updated_at FROM vehicles WHERE id = ?`, [vehicleId]) as { year: number; updated_at: string };
      assert.equal(row.year, 1998);
      assert.equal(row.updated_at, sentinel);
      const auditsAfter = (
        db.one(`SELECT COUNT(*) AS c FROM audit_records`) as { c: number }
      ).c;
      assert.equal(auditsAfter, auditsBefore);
      assert.equal(
        (db.one(
          `SELECT COUNT(*) AS c FROM audit_records WHERE action = 'vehicle_year_corrected' AND entity_id = ?`,
          [vehicleId],
        ) as { c: number }).c,
        0,
      );
    } finally {
      db.exec('DROP TRIGGER IF EXISTS qa_forbid_same_year_update');
    }
  });
});

test('a year correction rolls back when the audit insert fails', async () => {
  await withServer(async ({ db, base }) => {
    const adminToken = await login(base, 'admin');
    const created = await api(base, adminToken, 'POST', '/api/vehicles', sampleVehicle());
    assert.equal(created.status, 201);
    const vehicleId = created.body.vehicle.id as string;
    const sentinel = '1991-06-15T00:00:00.000Z';
    db.run(`UPDATE vehicles SET updated_at = ? WHERE id = ?`, [sentinel, vehicleId]);
    db.exec(`
      CREATE TEMP TRIGGER qa_fail_vehicle_year_audit
      BEFORE INSERT ON audit_records
      WHEN NEW.action = 'vehicle_year_corrected'
      BEGIN
        SELECT RAISE(ABORT, 'qa year audit abort');
      END;
    `);
    try {
      const response = await api(base, adminToken, 'PATCH', `/api/vehicles/${vehicleId}`, { year: 2001 });
      assert.equal(response.status, 500);
      assert.deepEqual(response.body, { error: 'server_error', message: 'The server could not complete that request.' });
      assert.equal(JSON.stringify(response.body).includes('qa year audit abort'), false);
      const row = db.one(`SELECT year, updated_at FROM vehicles WHERE id = ?`, [vehicleId]) as { year: number; updated_at: string };
      assert.equal(row.year, 1998);
      assert.equal(row.updated_at, sentinel);
      assert.equal(
        (db.one(
          `SELECT COUNT(*) AS c FROM audit_records WHERE action = 'vehicle_year_corrected' AND entity_id = ?`,
          [vehicleId],
        ) as { c: number }).c,
        0,
      );
    } finally {
      db.exec('DROP TRIGGER IF EXISTS qa_fail_vehicle_year_audit');
    }
  });
});

test('a year correction rolls back when the vehicle update fails', async () => {
  await withServer(async ({ db, base }) => {
    const adminToken = await login(base, 'admin');
    const created = await api(base, adminToken, 'POST', '/api/vehicles', sampleVehicle());
    assert.equal(created.status, 201);
    const vehicleId = created.body.vehicle.id as string;
    const sentinel = '1991-06-15T00:00:00.000Z';
    db.run(`UPDATE vehicles SET updated_at = ? WHERE id = ?`, [sentinel, vehicleId]);
    db.exec(`
      CREATE TEMP TRIGGER qa_fail_vehicle_year_update
      BEFORE UPDATE ON vehicles
      BEGIN
        SELECT RAISE(ABORT, 'qa year update abort');
      END;
    `);
    try {
      const response = await api(base, adminToken, 'PATCH', `/api/vehicles/${vehicleId}`, { year: 2001 });
      assert.equal(response.status, 500);
      assert.deepEqual(response.body, { error: 'server_error', message: 'The server could not complete that request.' });
      assert.equal(JSON.stringify(response.body).includes('qa year update abort'), false);
      const row = db.one(`SELECT year, updated_at FROM vehicles WHERE id = ?`, [vehicleId]) as { year: number; updated_at: string };
      assert.equal(row.year, 1998);
      assert.equal(row.updated_at, sentinel);
      assert.equal(
        (db.one(
          `SELECT COUNT(*) AS c FROM audit_records WHERE action = 'vehicle_year_corrected' AND entity_id = ?`,
          [vehicleId],
        ) as { c: number }).c,
        0,
      );
    } finally {
      db.exec('DROP TRIGGER IF EXISTS qa_fail_vehicle_year_update');
    }
  });
});

test('correcting one vehicle leaves another vehicle year and updated_at unchanged', async () => {
  await withServer(async ({ db, base }) => {
    const adminToken = await login(base, 'admin');
    const first = await api(base, adminToken, 'POST', '/api/vehicles', sampleVehicle());
    const second = await api(base, adminToken, 'POST', '/api/vehicles', {
      name: 'Sample Wagon',
      year: 1972,
      make: 'Sample',
      model: 'Wagon',
      notes: 'Second fictional sample vehicle',
    });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    const firstId = first.body.vehicle.id as string;
    const secondId = second.body.vehicle.id as string;
    const sentinel = '1990-05-05T00:00:00.000Z';
    db.run(`UPDATE vehicles SET updated_at = ? WHERE id = ?`, [sentinel, secondId]);
    const corrected = await api(base, adminToken, 'PATCH', `/api/vehicles/${firstId}`, { year: 2001 });
    assert.equal(corrected.status, 200);
    assert.equal(corrected.body.vehicle.id, firstId);
    assert.equal(corrected.body.vehicle.year, 2001);
    const firstRow = db.one(`SELECT year FROM vehicles WHERE id = ?`, [firstId]) as { year: number };
    const secondRow = db.one(`SELECT year, updated_at FROM vehicles WHERE id = ?`, [secondId]) as { year: number; updated_at: string };
    assert.equal(firstRow.year, 2001);
    assert.equal(secondRow.year, 1972);
    assert.equal(secondRow.updated_at, sentinel);
  });
});

test('a crew year correction is refused before the body is validated', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const created = await api(base, adminToken, 'POST', '/api/vehicles', sampleVehicle());
    assert.equal(created.status, 201);
    const vehicleId = created.body.vehicle.id as string;

    const extra = await api(base, crewToken, 'PATCH', `/api/vehicles/${vehicleId}`, { make: 'x' });
    assert.equal(extra.status, 403);
    assert.equal(extra.body.error, 'forbidden');
    const array = await api(base, crewToken, 'PATCH', `/api/vehicles/${vehicleId}`, [1]);
    assert.equal(array.status, 403);
    assert.equal(array.body.error, 'forbidden');

    const listed = await api(base, adminToken, 'GET', '/api/vehicles');
    const saved = listed.body.vehicles.find((vehicle: { id: string; year: number; make: string }) => vehicle.id === vehicleId);
    assert.equal(saved.year, 1998);
    assert.equal(saved.make, 'Sample');
    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    const rejected = audit.body.auditRecords.filter(
      (record: { action: string; entityId: string; entityType: string }) =>
        record.action === 'vehicle_year_correction_rejected' && record.entityId === vehicleId,
    );
    assert.equal(rejected.length, 2);
    for (const record of rejected) assert.equal(record.entityType, 'vehicle');
  });
});

test('a crew year correction for an unknown vehicle is an audited 403', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const missingId = 'sample-missing-vehicle';
    const denied = await api(base, crewToken, 'PATCH', `/api/vehicles/${missingId}`, { year: 2001 });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, 'forbidden');
    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    const record = audit.body.auditRecords.find(
      (row: { action: string; entityId: string; entityType: string }) =>
        row.action === 'vehicle_year_correction_rejected' && row.entityId === missingId,
    );
    assert.ok(record);
    assert.equal(record.entityType, 'vehicle');
    assert.equal(
      audit.body.auditRecords.some((row: { action: string; entityId: string }) => row.action === 'vehicle_year_corrected' && row.entityId === missingId),
      false,
    );
  });
});

test('an unknown vehicle year correction is 404', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const missingId = '00000000-0000-4000-8000-000000000000';
    const missing = await api(base, adminToken, 'PATCH', `/api/vehicles/${missingId}`, { year: 2001 });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, 'not_found');
    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    assert.equal(
      audit.body.auditRecords.some(
        (record: { action: string; entityId: string }) => record.action === 'vehicle_year_corrected' && record.entityId === missingId,
      ),
      false,
    );
  });
});

test('a crew empty body on the newly guarded admin routes is an audited 403', async () => {
  const cases = [
    { method: 'POST', pathname: '/api/spec-values/lug-nut/revisions', action: 'spec_revision_rejected', entityId: 'lug-nut' },
    { method: 'POST', pathname: '/api/checklist-templates', action: 'checklist_template_rejected', entityId: 'templates' },
    { method: 'POST', pathname: '/api/checklist-templates/missing/items', action: 'checklist_item_rejected', entityId: 'missing' },
    { method: 'POST', pathname: '/api/defects/missing/resolve', action: 'defect_resolve_rejected', entityId: 'missing' },
    { method: 'POST', pathname: '/api/sessions/missing/corrections', action: 'session_correction_rejected', entityId: 'missing' },
  ];
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    for (const item of cases) {
      const denied = await api(base, crewToken, item.method, item.pathname, {});
      assert.equal(denied.status, 403, item.pathname);
      assert.equal(denied.body.error, 'forbidden', item.pathname);
    }
    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    for (const item of cases) {
      assert.equal(
        audit.body.auditRecords.some((record: { action: string; entityId: string }) => record.action === item.action && record.entityId === item.entityId),
        true,
        `${item.action} ${item.entityId}`,
      );
    }
  });
});

test('crew cannot list users', async () => {
  await withServer(async ({ base }) => {
    const crewToken = await login(base, 'crew');
    const denied = await api(base, crewToken, 'GET', '/api/users');
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, 'forbidden');
  });
});

test('a crew users request with malformed JSON is an audited 403', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const response = await fetch(`${base}/api/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${crewToken}` },
      body: '{',
    });
    const body = await response.json() as { error: string };
    assert.equal(response.status, 403);
    assert.equal(body.error, 'forbidden');
    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    const row = audit.body.auditRecords.find((record: { action: string; entityId: string }) => record.action === 'user_create_rejected' && record.entityId === 'users');
    assert.ok(row);
    assert.equal(JSON.parse(row.afterJson).status, 403);
  });
});

test('every admin route refuses crew and writes an audit', async () => {
  const adminRoutes = buildRoutes().filter((candidate) => candidate.admin);
  assert.ok(adminRoutes.length > 0);
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    for (const candidate of adminRoutes) {
      const pathname = candidate.pathname.replace(/:([A-Za-z]+)/g, 'missing');
      const response = await fetch(`${base}${pathname}`, {
        method: candidate.method,
        headers: { authorization: `Bearer ${crewToken}`, ...(candidate.method === 'GET' ? {} : { 'content-type': 'application/json' }) },
        body: candidate.method === 'GET' ? undefined : '{}',
      });
      const body = await response.json() as { error?: string };
      assert.equal(response.status, 403, `${candidate.method} ${candidate.pathname}`);
      assert.equal(body.error, 'forbidden', `${candidate.method} ${candidate.pathname}`);
    }
    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    for (const candidate of adminRoutes) {
      const action = candidate.admin?.action;
      assert.ok(action);
      assert.equal(
        audit.body.auditRecords.some((record: { action: string }) => record.action === action),
        true,
        action,
      );
    }
  });
});

test('only an administrator can close a critical defect', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const vehicleId = (await api(base, adminToken, 'GET', '/api/vehicles')).body.vehicles[0].id as string;
    const defect = await api(base, crewToken, 'POST', '/api/defects', {
      vehicleId,
      locationNote: 'LF wheel',
      severity: 'critical',
      notes: 'Play at the wheel',
    });
    assert.equal(defect.status, 201);
    const blocked = await api(base, crewToken, 'GET', `/api/vehicles/${vehicleId}/assessment`);
    assert.equal(blocked.body.readiness.blocksReady, true);
    const denied = await api(base, crewToken, 'POST', `/api/defects/${defect.body.defect.id}/resolve`, {
      resolutionNotes: 'crew tried to close it',
    });
    assert.equal(denied.status, 403);
    const stillBlocked = await api(base, adminToken, 'GET', `/api/vehicles/${vehicleId}/assessment`);
    assert.equal(stillBlocked.body.readiness.blocksReady, true);
    assert.equal(stillBlocked.body.readiness.reasons.some((reason: string) => /critical defect/i.test(reason)), true);
    const closed = await api(base, adminToken, 'POST', `/api/defects/${defect.body.defect.id}/resolve`, {
      resolutionNotes: 'Administrator closed it',
    });
    assert.equal(closed.status, 200);
    assert.equal(closed.body.defect.status, 'resolved');
    const audit = await api(base, adminToken, 'GET', '/api/audit-records');
    assert.equal(
      audit.body.auditRecords.some((row: { action: string; entityId: string }) => row.action === 'defect_resolved' && row.entityId === defect.body.defect.id),
      true,
    );
  });
});

test('negative stock is refused and a stud part number can be filled in later', async () => {
  await withServer(async ({ base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const created = await api(base, adminToken, 'POST', '/api/parts', {
      catalogNumber: 'LOOSE-NEG',
      description: 'Loose',
      unitOfMeasure: 'each',
      kitKind: 'none',
    });
    assert.equal(created.status, 201);
    const flagged = await api(base, adminToken, 'POST', '/api/stock-movements', {
      partId: created.body.part.id,
      movementType: 'adjust',
      quantityDelta: -1,
      authorizedNegativeException: true,
      exceptionReason: 'old path',
    });
    assert.equal(flagged.status, 400);
    assert.equal(flagged.body.error, 'negative_stock');
    const missingReason = await api(base, adminToken, 'POST', '/api/stock-movements', {
      partId: created.body.part.id,
      movementType: 'adjust',
      quantityDelta: -1,
    });
    assert.equal(missingReason.status, 400);
    assert.equal(missingReason.body.error, 'validation');
    const plain = await api(base, adminToken, 'POST', '/api/stock-movements', {
      partId: created.body.part.id,
      movementType: 'adjust',
      quantityDelta: -1,
      reason: 'Trying to go below zero',
    });
    assert.equal(plain.status, 409);
    assert.equal(plain.body.error, 'negative_stock');

    const stud = await api(base, adminToken, 'POST', '/api/parts', {
      catalogNumber: null,
      description: 'extended studs',
      unitOfMeasure: 'sealed set of 5',
      kitKind: 'sealed_stud_set',
    });
    assert.equal(stud.status, 201);
    assert.equal(stud.body.part.catalogNumber, null);
    const crewFill = await api(base, crewToken, 'PATCH', `/api/parts/${stud.body.part.id}`, { catalogNumber: 'crew-no' });
    assert.equal(crewFill.status, 403);
    const filled = await api(base, adminToken, 'PATCH', `/api/parts/${stud.body.part.id}`, { catalogNumber: 'filled-later' });
    assert.equal(filled.status, 200);
    assert.equal(filled.body.part.catalogNumber, 'filled-later');
  });
});

test('a stud install is refused until an administrator approves the catalog item', async () => {
  await withServer(async ({ db, base }) => {
    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const vehicleId = (await api(base, adminToken, 'GET', '/api/vehicles')).body.vehicles[0].id as string;
    const created = await api(base, adminToken, 'POST', '/api/parts', {
      catalogNumber: 'FIXTURE-HTTP',
      description: 'Wheel stud, test catalog item',
      unitOfMeasure: 'sealed set of 5',
      kitKind: 'sealed_stud_set',
    });
    assert.equal(created.status, 201);
    const partId = created.body.part.id as string;
    const listed = await api(base, adminToken, 'GET', '/api/parts');
    const listedPart = listed.body.parts.find((part: { id: string }) => part.id === partId);
    assert.equal(listedPart.catalogStatus, 'draft');
    const refusedKit = await api(base, adminToken, 'POST', '/api/kits', { partId, humanLabel: 'BAG-HTTP' });
    assert.equal(refusedKit.status, 409);
    assert.equal(refusedKit.body.error, 'catalog_not_approved');
    const crewEmpty = await api(base, crewToken, 'POST', `/api/parts/${partId}/approve`, {});
    assert.equal(crewEmpty.status, 403);
    const approvedFirst = await api(base, adminToken, 'POST', `/api/parts/${partId}/approve`, {
      approvalSource: 'Test fixture approval. Not a real source.',
    });
    assert.equal(approvedFirst.status, 200);
    const kit = await api(base, adminToken, 'POST', '/api/kits', { partId, humanLabel: 'BAG-HTTP' });
    assert.equal(kit.status, 201);
    const rule = await api(base, adminToken, 'POST', '/api/maintenance-rules', {
      name: 'HTTP stud bag',
      action: 'replace',
      partId,
      ruleKind: 'sealed_stud_set',
      lifeRequirement: 'none required',
      ruleStatus: 'active',
      procedureSource: 'Test fixture only. Not an approved service interval.',
      procedureRevision: 'test',
      sourceType: 'team policy',
      requiredSignoffs: ['work_completed'],
      safetyCritical: true,
    });
    assert.equal(rule.status, 201);
    const draft = await api(base, adminToken, 'POST', '/api/maintenance-transactions', {
      idempotencyKey: 'http-stud-install',
      vehicleId,
      ruleId: rule.body.rule.id,
      kind: 'initial_installation',
      payload: {
        kitId: kit.body.kit.id,
        wheel: 'LF',
        lapReading: null,
        engineHoursReading: null,
        performedAt: new Date().toISOString(),
        measurements: {},
        signoffs: ['work_completed'],
        notes: '',
      },
    });
    assert.equal(draft.status, 201);
    db.run(`UPDATE parts SET catalog_status = 'draft' WHERE id = ?`, [partId]);
    const blocked = await api(base, adminToken, 'POST', `/api/maintenance-transactions/${draft.body.transaction.id}/commit`);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error, 'catalog_not_approved');
    const crew = await api(base, crewToken, 'POST', `/api/parts/${partId}/approve`, {
      approvalSource: 'Test fixture approval. Not a real source.',
    });
    assert.equal(crew.status, 403);
    const crewAudit = await api(base, adminToken, 'GET', '/api/audit-records');
    assert.equal(
      crewAudit.body.auditRecords.some(
        (row: { action: string; entityId: string }) => row.action === 'catalog_approve_rejected' && row.entityId === partId,
      ),
      true,
    );
    const approved = await api(base, adminToken, 'POST', `/api/parts/${partId}/approve`, {
      approvalSource: 'Test fixture approval. Not a real source.',
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.part.catalogStatus, 'approved');
    const committed = await api(base, adminToken, 'POST', `/api/maintenance-transactions/${draft.body.transaction.id}/commit`);
    assert.equal(committed.status, 200);
    assert.equal(committed.body.transaction.status, 'committed');
  });
});
