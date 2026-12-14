import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessVehicle } from '../src/assessment.ts';
import { createKit, openKit } from '../src/inventory.ts';
import {
  commitTransaction,
  createDraftTransaction,
  recordInspection,
  recordSession,
  resolveUnscopedFail,
} from '../src/maintenance.ts';
import { AppError } from '../src/errors.ts';
import { actor, api, login, studFixture, studPayload, tempDb, withServer } from './helpers.ts';

const CORNERS = ['LF', 'RF', 'LR', 'RR'] as const;

test('a replaced set stays unknown under inspect and inspect_and_replace until it is inspected', () => {
  for (const action of ['inspect', 'inspect_and_replace'] as const) {
    const db = tempDb();
    const { admin, vehicle, rule, kit, part } = studFixture(db, action);
    db.run(`UPDATE maintenance_rules SET action = ? WHERE id = ?`, [action, rule.id]);
    const oldIds = kit.components.map((component) => component.id);
    commitTransaction(
      db,
      admin,
      createDraftTransaction(db, admin, {
        idempotencyKey: `${action}-a`,
        vehicleId: vehicle.id,
        ruleId: rule.id,
        kind: 'initial_installation',
        payload: studPayload(kit, admin.id, { lapReading: 0, engineHoursReading: 0 }),
      }).id,
    );
    recordSession(db, admin, {
      vehicleId: vehicle.id,
      eventId: null,
      name: 'Practice',
      lapsCompleted: 20,
      engineHoursAdded: 1,
      meterNote: '',
      notes: '',
    });
    recordInspection(db, admin, {
      vehicleId: vehicle.id,
      eventId: null,
      sessionId: null,
      ruleId: rule.id,
      componentId: oldIds[0],
      inspectionKind: 'component',
      result: 'pass',
      measurements: {},
      notes: 'Set A passed',
      performedAt: '2020-03-01T00:00:00.000Z',
      maintenanceTransactionId: null,
    });
    const secondKit = openKit(
      db,
      admin,
      createKit(db, admin, { partId: part.id, humanLabel: `SET-${action}-b`, location: 'cabinet', notes: '' }).id,
    );
    commitTransaction(
      db,
      admin,
      createDraftTransaction(db, admin, {
        idempotencyKey: `${action}-b`,
        vehicleId: vehicle.id,
        ruleId: rule.id,
        kind: 'replacement',
        payload: {
          ...studPayload(secondKit, admin.id, { lapReading: 20, engineHoursReading: 1 }),
          studs: secondKit.components.map((component, index) => ({
            index: index + 1,
            componentId: component.id,
            oldComponentId: oldIds[index],
          })),
          removalReason: 'Replaced',
          disposition: 'scrapped',
        },
      }).id,
    );
    const replaced = Object.fromEntries(
      assessVehicle(db, vehicle.id).items.filter((item) => item.ruleId === rule.id).map((item) => [item.corner, item]),
    );
    assert.equal(replaced.LF.status, 'unknown');
    assert.notEqual(replaced.LF.status, 'not_due');
    assert.equal(replaced.LF.kitId, secondKit.id);
    recordInspection(db, admin, {
      vehicleId: vehicle.id,
      eventId: null,
      sessionId: null,
      ruleId: rule.id,
      componentId: secondKit.components[0].id,
      inspectionKind: 'component',
      result: 'pass',
      measurements: {},
      notes: 'Set B passed',
      performedAt: '2020-04-01T00:00:00.000Z',
      maintenanceTransactionId: null,
    });
    const inspected = Object.fromEntries(
      assessVehicle(db, vehicle.id).items.filter((item) => item.ruleId === rule.id).map((item) => [item.corner, item]),
    );
    assert.notEqual(inspected.LF.status, 'unknown');
    db.close();
  }
});

test('a car-level failure stays in force after replacement until an administrator resolves it', async () => {
  await withServer(async ({ db, base }) => {
    db.run(`UPDATE maintenance_rules SET rule_status = 'retired' WHERE part_id IS NULL`);
    const { admin, vehicle, rule, kit, part } = studFixture(db, 'resolve');
    const installed = [{ corner: 'LF' as const, kit }];
    commitTransaction(
      db,
      admin,
      createDraftTransaction(db, admin, {
        idempotencyKey: 'resolve-LF',
        vehicleId: vehicle.id,
        ruleId: rule.id,
        kind: 'initial_installation',
        payload: studPayload(kit, admin.id, { wheel: 'LF', lapReading: 0, engineHoursReading: 0 }),
      }).id,
    );
    for (const corner of CORNERS.filter((item) => item !== 'LF')) {
      const opened = openKit(
        db,
        admin,
        createKit(db, admin, { partId: part.id, humanLabel: `SET-resolve-${corner}`, location: 'cabinet', notes: '' }).id,
      );
      commitTransaction(
        db,
        admin,
        createDraftTransaction(db, admin, {
          idempotencyKey: `resolve-${corner}`,
          vehicleId: vehicle.id,
          ruleId: rule.id,
          kind: 'initial_installation',
          payload: studPayload(opened, admin.id, { wheel: corner, lapReading: 0, engineHoursReading: 0 }),
        }).id,
      );
      installed.push({ corner, kit: opened });
    }
    recordSession(db, admin, {
      vehicleId: vehicle.id,
      eventId: null,
      name: 'Practice',
      lapsCompleted: 10,
      engineHoursAdded: 1,
      meterNote: '',
      notes: '',
    });
    const failure = recordInspection(db, admin, {
      vehicleId: vehicle.id,
      eventId: null,
      sessionId: null,
      ruleId: rule.id,
      componentId: null,
      inspectionKind: 'component',
      result: 'fail',
      measurements: {},
      notes: 'No corner was named',
      performedAt: '2020-03-01T00:00:00.000Z',
      maintenanceTransactionId: null,
    }) as { id: string };
    const blocked = assessVehicle(db, vehicle.id);
    assert.equal(blocked.readiness.blocksReady, true);
    assert.equal(blocked.readiness.status, 'failed_inspection');

    const oldIds = kit.components.map((component) => component.id);
    const replacement = openKit(
      db,
      admin,
      createKit(db, admin, { partId: part.id, humanLabel: 'SET-resolve-new-lf', location: 'cabinet', notes: '' }).id,
    );
    commitTransaction(
      db,
      admin,
      createDraftTransaction(db, admin, {
        idempotencyKey: 'resolve-replace-lf',
        vehicleId: vehicle.id,
        ruleId: rule.id,
        kind: 'replacement',
        payload: {
          ...studPayload(replacement, admin.id, { lapReading: 10, engineHoursReading: 1 }),
          studs: replacement.components.map((component, index) => ({
            index: index + 1,
            componentId: component.id,
            oldComponentId: oldIds[index],
          })),
          removalReason: 'Replaced',
          disposition: 'scrapped',
        },
      }).id,
    );
    assert.equal(assessVehicle(db, vehicle.id).readiness.status, 'failed_inspection');

    const adminToken = await login(base, 'admin');
    const crewToken = await login(base, 'crew');
    const crew = await api(base, crewToken, 'POST', `/api/inspections/${failure.id}/resolve`, { passInspectionIds: ['missing'] });
    assert.equal(crew.status, 403);
    assert.equal(
      (db.one(`SELECT COUNT(*) AS c FROM audit_records WHERE action = 'inspection_resolve_rejected' AND entity_id = ?`, [failure.id]) as { c: number }).c,
      1,
    );
    const missing = await api(base, adminToken, 'POST', `/api/inspections/${failure.id}/resolve`, {});
    assert.equal(missing.status, 422);
    assert.equal(assessVehicle(db, vehicle.id).readiness.blocksReady, true);

    const stale = recordInspection(db, admin, {
      vehicleId: vehicle.id,
      eventId: null,
      sessionId: null,
      ruleId: rule.id,
      componentId: oldIds[0],
      inspectionKind: 'component',
      result: 'pass',
      measurements: {},
      notes: 'Removed set',
      performedAt: '2020-04-01T00:00:00.000Z',
      maintenanceTransactionId: null,
    }) as { id: string };
    const staleResolve = await api(base, adminToken, 'POST', `/api/inspections/${failure.id}/resolve`, {
      passInspectionIds: [stale.id],
    });
    assert.equal(staleResolve.status, 422);
    assert.match(staleResolve.body.message, /removed set/i);
    assert.equal(assessVehicle(db, vehicle.id).readiness.status, 'failed_inspection');

    const current = installed.map((entry) => (entry.corner === 'LF' ? { ...entry, kit: replacement } : entry));
    const passIds = current.map((entry) => {
      const pass = recordInspection(db, admin, {
        vehicleId: vehicle.id,
        eventId: null,
        sessionId: null,
        ruleId: rule.id,
        componentId: entry.kit.components[0].id,
        inspectionKind: 'component',
        result: 'pass',
        measurements: {},
        notes: entry.corner,
        performedAt: '2020-05-01T00:00:00.000Z',
        maintenanceTransactionId: null,
      }) as { id: string };
      return pass.id;
    });
    assert.equal(assessVehicle(db, vehicle.id).readiness.blocksReady, true);
    const resolved = await api(base, adminToken, 'POST', `/api/inspections/${failure.id}/resolve`, { passInspectionIds: passIds });
    assert.equal(resolved.status, 200);
    const after = assessVehicle(db, vehicle.id);
    assert.notEqual(after.readiness.status, 'failed_inspection');
    assert.equal(after.readiness.blocksReady, false);
    const row = db.one(`SELECT resolved_by_user_id, resolved_at FROM inspection_resolutions WHERE inspection_id = ?`, [failure.id]) as {
      resolved_by_user_id: string;
      resolved_at: string;
    };
    assert.equal(row.resolved_by_user_id, admin.id);
    assert.ok(Math.abs(Date.parse(row.resolved_at) - Date.now()) < 60_000);
    assert.throws(
      () => resolveUnscopedFail(db, actor(db, 'crew'), failure.id, { passInspectionIds: passIds }),
      (error: unknown) => error instanceof AppError && error.status === 403,
    );
  });
});

function installCorners(
  db: ReturnType<typeof tempDb>,
  admin: ReturnType<typeof actor>,
  vehicleId: string,
  ruleId: string,
  partId: string,
  opened: { id: string; components: { id: string }[] },
  performedAt: string,
) {
  const kits = [{ corner: 'LF' as const, kit: opened }];
  commitTransaction(
    db,
    admin,
    createDraftTransaction(db, admin, {
      idempotencyKey: `timing-LF-${performedAt}`,
      vehicleId,
      ruleId,
      kind: 'initial_installation',
      payload: studPayload(opened, admin.id, { wheel: 'LF', lapReading: 0, engineHoursReading: 0, performedAt }),
    }).id,
  );
  for (const corner of CORNERS.filter((item) => item !== 'LF')) {
    const kit = openKit(db, admin, createKit(db, admin, { partId, humanLabel: `SET-${corner}-${performedAt}`, location: 'cabinet', notes: '' }).id);
    commitTransaction(
      db,
      admin,
      createDraftTransaction(db, admin, {
        idempotencyKey: `timing-${corner}-${performedAt}`,
        vehicleId,
        ruleId,
        kind: 'initial_installation',
        payload: studPayload(kit, admin.id, { wheel: corner, lapReading: 0, engineHoursReading: 0, performedAt }),
      }).id,
    );
    kits.push({ corner, kit });
  }
  return kits;
}

test('sets removed before the failure cannot resolve it, and the rejection is audited', () => {
  const db = tempDb();
  db.run(`UPDATE maintenance_rules SET rule_status = 'retired' WHERE part_id IS NULL`);
  const { admin, vehicle, rule, kit, part } = studFixture(db, 'stale-sets');
  db.run(`UPDATE maintenance_rules SET action = 'inspect' WHERE id = ?`, [rule.id]);
  const installed = installCorners(db, admin, vehicle.id, rule.id, part.id, kit, '2020-01-01T00:00:00.000Z');
  const replacements = installed.map((entry) => {
    const next = openKit(
      db,
      admin,
      createKit(db, admin, { partId: part.id, humanLabel: `SET-early-${entry.corner}`, location: 'cabinet', notes: '' }).id,
    );
    const oldIds = entry.kit.components.map((component) => component.id);
    commitTransaction(
      db,
      admin,
      createDraftTransaction(db, admin, {
        idempotencyKey: `early-replace-${entry.corner}`,
        vehicleId: vehicle.id,
        ruleId: rule.id,
        kind: 'replacement',
        payload: {
          ...studPayload(next, admin.id, { wheel: entry.corner, lapReading: 0, engineHoursReading: 0, performedAt: '2020-02-01T00:00:00.000Z' }),
          studs: next.components.map((component, index) => ({
            index: index + 1,
            componentId: component.id,
            oldComponentId: oldIds[index],
          })),
          removalReason: 'Early',
          disposition: 'scrapped',
        },
      }).id,
    );
    return { corner: entry.corner, oldKit: entry.kit, kit: next };
  });
  const failure = recordInspection(db, admin, {
    vehicleId: vehicle.id,
    eventId: null,
    sessionId: null,
    ruleId: rule.id,
    componentId: null,
    inspectionKind: 'component',
    result: 'fail',
    measurements: {},
    notes: 'After the sets were already gone',
    performedAt: '2020-06-01T00:00:00.000Z',
    maintenanceTransactionId: null,
  }) as { id: string };
  assert.throws(
    () => resolveUnscopedFail(db, admin, failure.id, { replacedKitIds: replacements.map((entry) => entry.oldKit.id) }),
    (error: unknown) => error instanceof AppError && error.status === 422,
  );
  const audit = db.one(
    `SELECT after_json FROM audit_records WHERE action = 'inspection_resolve_rejected' AND entity_id = ?`,
    [failure.id],
  ) as { after_json: string };
  assert.match(audit.after_json, /removed before the failure/);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM inspection_resolutions`) as { c: number }).c, 0);
  assert.equal(assessVehicle(db, vehicle.id).readiness.status, 'failed_inspection');
  db.close();
});

test('a valid replaced-set resolve leaves the new sets unknown until they pass', () => {
  const db = tempDb();
  db.run(`UPDATE maintenance_rules SET rule_status = 'retired' WHERE part_id IS NULL`);
  const { admin, vehicle, rule, kit, part } = studFixture(db, 'valid-sets');
  db.run(`UPDATE maintenance_rules SET action = 'inspect' WHERE id = ?`, [rule.id]);
  const installed = installCorners(db, admin, vehicle.id, rule.id, part.id, kit, '2020-01-01T00:00:00.000Z');
  recordSession(db, admin, {
    vehicleId: vehicle.id,
    eventId: null,
    name: 'Practice',
    lapsCompleted: 10,
    engineHoursAdded: 1,
    meterNote: '',
    notes: '',
  });
  const failure = recordInspection(db, admin, {
    vehicleId: vehicle.id,
    eventId: null,
    sessionId: null,
    ruleId: rule.id,
    componentId: null,
    inspectionKind: 'component',
    result: 'fail',
    measurements: {},
    notes: 'While the sets were installed',
    performedAt: '2020-03-01T00:00:00.000Z',
    maintenanceTransactionId: null,
  }) as { id: string };
  const replacements = installed.map((entry) => {
    const next = openKit(
      db,
      admin,
      createKit(db, admin, { partId: part.id, humanLabel: `SET-after-${entry.corner}`, location: 'cabinet', notes: '' }).id,
    );
    const oldIds = entry.kit.components.map((component) => component.id);
    commitTransaction(
      db,
      admin,
      createDraftTransaction(db, admin, {
        idempotencyKey: `after-replace-${entry.corner}`,
        vehicleId: vehicle.id,
        ruleId: rule.id,
        kind: 'replacement',
        payload: {
          ...studPayload(next, admin.id, { wheel: entry.corner, lapReading: 10, engineHoursReading: 1, performedAt: '2020-04-01T00:00:00.000Z' }),
          studs: next.components.map((component, index) => ({
            index: index + 1,
            componentId: component.id,
            oldComponentId: oldIds[index],
          })),
          removalReason: 'After the failure',
          disposition: 'scrapped',
        },
      }).id,
    );
    return { corner: entry.corner, oldKit: entry.kit, kit: next };
  });
  resolveUnscopedFail(db, admin, failure.id, { replacedKitIds: replacements.map((entry) => entry.oldKit.id) });
  const unresolved = assessVehicle(db, vehicle.id);
  const byCorner = Object.fromEntries(unresolved.items.filter((item) => item.ruleId === rule.id).map((item) => [item.corner, item]));
  for (const corner of CORNERS) {
    assert.equal(byCorner[corner].status, 'unknown');
    assert.equal(byCorner[corner].kitId, replacements.find((entry) => entry.corner === corner)?.kit.id);
  }
  assert.equal(unresolved.readiness.blocksReady, true);
  for (const entry of replacements) {
    recordInspection(db, admin, {
      vehicleId: vehicle.id,
      eventId: null,
      sessionId: null,
      ruleId: rule.id,
      componentId: entry.kit.components[0].id,
      inspectionKind: 'component',
      result: 'pass',
      measurements: {},
      notes: entry.corner,
      performedAt: '2020-05-01T00:00:00.000Z',
      maintenanceTransactionId: null,
    });
  }
  const cleared = assessVehicle(db, vehicle.id);
  assert.equal(cleared.readiness.blocksReady, false);
  assert.notEqual(cleared.readiness.status, 'failed_inspection');
  db.close();
});
