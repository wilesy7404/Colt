import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createUser } from '../src/auth.ts';
import { AppError } from '../src/errors.ts';
import { newId } from '../src/db.ts';
import { approveCatalogItem, createKit, createPart, onHand, sealedCount } from '../src/inventory.ts';
import {
  abortTransaction,
  commitTransaction,
  createDraftTransaction,
  createRule,
  effectCounts,
  getRule,
  getTransaction,
  listInstallations,
  listRemovals,
  recordInspection,
  recordSession,
} from '../src/maintenance.ts';
import { actor, studFixture, studPayload, tempDb } from './helpers.ts';

test('a draft, an abort, and an incomplete commit do not consume stock or set a baseline', () => {
  const db = tempDb();
  const { admin, vehicle, rule, kit, part } = studFixture(db, 'incomplete');
  const before = effectCounts(db);
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'draft-only',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, admin.id),
  });
  assert.equal(draft.status, 'draft');
  assert.equal(onHand(db, part.id), 1);
  assert.deepEqual(effectCounts(db), before);

  const missingSignoff = createDraftTransaction(db, admin, {
    idempotencyKey: 'missing-signoff',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, admin.id, { signoffs: [] }),
  });
  assert.throws(() => commitTransaction(db, admin, missingSignoff.id), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 422);
    return true;
  });
  assert.equal(onHand(db, part.id), 1);
  assert.equal(sealedCount(db, part.id), 1);
  assert.equal(effectCounts(db).baselines, 0);
  assert.equal(effectCounts(db).consumes, 0);
  assert.equal(effectCounts(db).installations, 0);

  const missingReading = createDraftTransaction(db, admin, {
    idempotencyKey: 'missing-reading',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, admin.id, { lapReading: null }),
  });
  assert.throws(() => commitTransaction(db, admin, missingReading.id), (error: unknown) => error instanceof AppError && error.status === 422);
  assert.equal(effectCounts(db).baselines, 0);
  assert.equal(onHand(db, part.id), 1);

  const aborted = createDraftTransaction(db, admin, {
    idempotencyKey: 'abort-me',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, admin.id),
  });
  abortTransaction(db, admin, aborted.id);
  assert.equal(effectCounts(db).baselines, 0);
  assert.equal(onHand(db, part.id), 1);
  db.close();
});

test('a committed stud bag is one installation for the corner and a second commit does not consume twice', () => {
  const db = tempDb();
  const { admin, vehicle, rule, kit, part } = studFixture(db, 'commit');
  const intervalBefore = getRule(db, rule.id).lap_interval;
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'install-lf',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, admin.id),
  });
  const committed = commitTransaction(db, admin, draft.id);
  assert.equal(committed.transaction.status, 'committed');
  assert.equal(committed.alreadyCommitted, false);
  const signoffs = committed.transaction.recordedSignoffs as { userId: string; label: string; signedAt: string }[];
  assert.equal(signoffs.length, 1);
  assert.equal(signoffs[0].userId, admin.id);
  assert.equal(signoffs[0].label, 'work_completed');
  assert.ok(Math.abs(Date.parse(signoffs[0].signedAt) - Date.now()) < 60_000);
  assert.equal(onHand(db, part.id), 0);
  assert.equal(effectCounts(db).baselines, 1);
  assert.equal(effectCounts(db).consumes, 1);
  assert.equal(effectCounts(db).installations, 1);
  const installed = db.one(
    `SELECT position, component_id, kit_id FROM installations WHERE status = 'active'`,
  ) as { position: string; component_id: string | null; kit_id: string | null };
  assert.equal(installed.position, 'LF');
  assert.equal(installed.component_id, null);
  assert.equal(installed.kit_id, kit.id);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM installations WHERE position GLOB 'L[FR]-[1-5]' OR position GLOB 'R[FR]-[1-5]'`) as { c: number }).c, 0);
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM components`) as { c: number }).c, 0);
  assert.equal(getRule(db, rule.id).lap_interval, intervalBefore);

  const again = commitTransaction(db, admin, draft.id);
  assert.equal(again.alreadyCommitted, true);
  assert.equal(effectCounts(db).consumes, 1);
  assert.equal(onHand(db, part.id), 0);
  db.close();
});

test('a real commit rolls back when a baseline insert or the commit audit fails', () => {
  for (const kind of ['initial_installation', 'replacement'] as const) {
    for (const failure of ['baseline', 'audit'] as const) {
      const db = tempDb();
      const trigger = failure === 'baseline' ? 'qa_fail_baseline' : 'qa_fail_audit';
      try {
        const { admin, vehicle, rule, kit, part } = studFixture(db, `${kind}-${failure}`);
        const first = createDraftTransaction(db, admin, {
          idempotencyKey: `first-${kind}-${failure}`,
          vehicleId: vehicle.id,
          ruleId: rule.id,
          kind: 'initial_installation',
          payload: studPayload(kit, admin.id),
        });
        if (kind === 'replacement') {
          commitTransaction(db, admin, first.id);
          const secondKit = createKit(db, admin, {
            partId: part.id,
            humanLabel: `SET-next-${kind}-${failure}`,
            location: 'cabinet',
            notes: '',
          });
          const replacement = createDraftTransaction(db, admin, {
            idempotencyKey: `replace-${kind}-${failure}`,
            vehicleId: vehicle.id,
            ruleId: rule.id,
            kind: 'replacement',
            payload: {
              ...studPayload(secondKit, admin.id, { lapReading: 40, engineHoursReading: 2 }),
              removalReason: 'Injected failure check',
              disposition: 'retained_as_evidence',
            },
          });
          expectRollback(db, admin, replacement.id, rule.id, part.id, trigger, failure);
        } else {
          expectRollback(db, admin, first.id, rule.id, part.id, trigger, failure);
        }
      } finally {
        db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
        db.close();
      }
    }
  }
});

function expectRollback(
  db: ReturnType<typeof tempDb>,
  admin: ReturnType<typeof actor>,
  draftId: string,
  ruleId: string,
  partId: string,
  trigger: string,
  failure: 'baseline' | 'audit',
): void {
  const before = ledgerSnapshot(db, draftId, ruleId, partId);
  if (failure === 'baseline') {
    db.exec(
      `CREATE TEMP TRIGGER ${trigger} BEFORE INSERT ON service_baselines BEGIN SELECT RAISE(ABORT, 'injected baseline failure'); END;`,
    );
  } else {
    db.exec(
      `CREATE TEMP TRIGGER ${trigger} BEFORE INSERT ON audit_records WHEN NEW.action = 'transaction_committed' BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END;`,
    );
  }
  assert.throws(() => commitTransaction(db, admin, draftId));
  assert.deepEqual(ledgerSnapshot(db, draftId, ruleId, partId), before);
}

function ledgerSnapshot(db: ReturnType<typeof tempDb>, draftId: string, ruleId: string, partId: string) {
  const plain = (sql: string, params: unknown[] = []) =>
    db.many(sql, params).map((row) => ({ ...(row as object) }));
  return {
    stock: onHand(db, partId),
    kits: plain('SELECT id, status FROM kits ORDER BY id'),
    components: plain('SELECT id, status FROM components ORDER BY id'),
    installs: plain('SELECT id, status, position FROM installations ORDER BY id'),
    removals: plain('SELECT id, component_id FROM removals ORDER BY id'),
    baselines: plain('SELECT id, position, baseline_laps FROM service_baselines ORDER BY id'),
    audit: plain('SELECT action, entity_type, entity_id FROM audit_records').sort((a, b) =>
      JSON.stringify(a).localeCompare(JSON.stringify(b)),
    ),
    draft: {
      ...(db.one('SELECT status, validation_error FROM maintenance_transactions WHERE id = ?', [draftId]) as object),
    },
    interval: getRule(db, ruleId).lap_interval,
  };
}

test('database triggers reject a baseline or stock consumption without a committed transaction', () => {
  const db = tempDb();
  const { admin, vehicle, rule, kit } = studFixture(db, 'triggers');
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'trigger',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, admin.id),
  });
  assert.throws(() => {
    db.run(
      `INSERT INTO service_baselines (
        id, rule_id, vehicle_id, position, baseline_laps, baseline_engine_hours, baseline_date,
        established_by_transaction_id, created_at
      ) VALUES (?, ?, ?, 'LF', 0, 0, ?, ?, ?)`,
    [newId(), rule.id, vehicle.id, new Date().toISOString(), draft.id, new Date().toISOString()]);
  }, /committed maintenance transaction/);
  assert.throws(() => {
    db.run(
      `INSERT INTO stock_movements (
        id, part_id, kit_id, movement_type, quantity_delta, authorized_negative_exception, exception_reason,
        maintenance_transaction_id, notes, actor_user_id, created_at
      ) VALUES (?, ?, ?, 'consume', -1, 0, NULL, ?, 'nope', ?, ?)`,
    [newId(), kit.partId, kit.id, draft.id, admin.id, new Date().toISOString()]);
  }, /committed maintenance transaction/);
  assert.equal(effectCounts(db).baselines, 0);
  assert.equal(effectCounts(db).consumes, 0);
  db.close();
});

test('replacement keeps the removed bag as one row and does not erase the first baseline', () => {
  const db = tempDb();
  const crew = actor(db, 'crew');
  const { admin, vehicle, rule, kit, part } = studFixture(db, 'first');
  const first = createDraftTransaction(db, crew, {
    idempotencyKey: 'first-wheel',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, crew.id, { lapReading: 0, engineHoursReading: 0 }),
  });
  commitTransaction(db, crew, first.id);

  const secondKit = createKit(db, admin, {
    partId: part.id,
    humanLabel: 'SET-second',
    location: 'cabinet',
    notes: '',
  });
  const replacement = createDraftTransaction(db, crew, {
    idempotencyKey: 'replace-wheel',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'replacement',
    payload: {
      ...studPayload(secondKit, crew.id, { lapReading: 40, engineHoursReading: 2 }),
      removalReason: 'Observed during inspection',
      disposition: 'retained_as_evidence',
      failureEvidenceNotes: 'Kept the removed set for inspection.',
    },
  });
  commitTransaction(db, crew, replacement.id);

  const installations = listInstallations(db) as { kit_id: string | null; status: string }[];
  assert.equal(installations.find((row) => row.kit_id === kit.id)?.status, 'superseded');
  assert.equal(installations.find((row) => row.kit_id === secondKit.id)?.status, 'active');
  assert.equal((db.one(`SELECT position FROM installations WHERE kit_id = ? AND status = 'active'`, [secondKit.id]) as { position: string }).position, 'LF');
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM installations WHERE position LIKE 'LF-%'`) as { c: number }).c, 0);
  const removal = listRemovals(db) as { kit_id: string | null; failure_evidence_notes: string }[];
  assert.equal(removal.length, 1);
  assert.equal(removal[0].kit_id, kit.id);
  assert.match(removal[0].failure_evidence_notes, /removed set/);
  assert.equal((db.one('SELECT status FROM kits WHERE id = ?', [kit.id]) as { status: string }).status, 'scrapped');
  assert.equal(effectCounts(db).baselines, 2);
  assert.equal(effectCounts(db).consumes, 2);
  assert.equal(onHand(db, part.id), 0);
  assert.equal(getRule(db, rule.id).lap_interval, 100);
  db.close();
});

test('inspections and sessions do not consume stock or reset a baseline', () => {
  const db = tempDb();
  const { admin, vehicle, rule, part } = studFixture(db, 'inspect');
  const before = effectCounts(db);
  recordInspection(db, admin, {
    vehicleId: vehicle.id,
    eventId: null,
    sessionId: null,
    ruleId: rule.id,
    componentId: null,
    inspectionKind: 'pre_event',
    result: 'unknown',
    measurements: {},
    notes: 'Could not finish',
    performedAt: new Date().toISOString(),
    maintenanceTransactionId: null,
  });
  recordSession(db, admin, {
    vehicleId: vehicle.id,
    eventId: null,
    name: 'Saturday practice',
    lapsCompleted: 12,
    engineHoursAdded: 0.5,
    meterNote: '',
    notes: '',
  });
  assert.deepEqual(effectCounts(db), before);
  assert.equal(onHand(db, part.id), 1);
  const vehicleRow = db.one('SELECT laps_total FROM vehicles WHERE id = ?', [vehicle.id]) as { laps_total: number };
  assert.equal(vehicleRow.laps_total, 12);
  db.close();
});

test('a second first-time install on an occupied corner changes nothing', () => {
  const db = tempDb();
  const { admin, vehicle, rule, kit, part } = studFixture(db, 'occupied');
  const first = createDraftTransaction(db, admin, {
    idempotencyKey: 'occupied-first',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, admin.id),
  });
  commitTransaction(db, admin, first.id);
  const secondKit = createKit(db, admin, { partId: part.id, humanLabel: 'SET-occupied-2', location: 'cabinet', notes: '' });
  const before = {
    installs: effectCounts(db).installations,
    baselines: effectCounts(db).baselines,
    stock: onHand(db, part.id),
    kitStatus: (db.one('SELECT status FROM kits WHERE id = ?', [secondKit.id]) as { status: string }).status,
  };
  const second = createDraftTransaction(db, admin, {
    idempotencyKey: 'occupied-second',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(secondKit, admin.id),
  });
  assert.throws(() => commitTransaction(db, admin, second.id), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 422);
    return true;
  });
  assert.equal(effectCounts(db).installations, before.installs);
  assert.equal(effectCounts(db).baselines, before.baselines);
  assert.equal(onHand(db, part.id), before.stock);
  assert.equal((db.one('SELECT status FROM kits WHERE id = ?', [secondKit.id]) as { status: string }).status, before.kitStatus);
  assert.equal(getTransaction(db, second.id).status, 'draft');
  assert.throws(() => {
    db.run(
      `INSERT INTO installations (
        id, component_id, kit_id, vehicle_id, position, installed_at, installed_by_user_id, measurements_json,
        procedure_source, procedure_revision, notes, status, maintenance_transaction_id, created_at
      ) VALUES (?, NULL, ?, ?, 'LF', ?, ?, '{}', '', '', '', 'active', ?, ?)`,
    [newId(), secondKit.id, vehicle.id, new Date().toISOString(), admin.id, first.id, new Date().toISOString()]);
  }, /UNIQUE/);
  assert.equal(effectCounts(db).installations, before.installs);
  db.close();
});

test('sign-off records the signer and server time, and an inactive signer is rejected', () => {
  const db = tempDb();
  const { admin, vehicle, rule, kit, part } = studFixture(db, 'signoff');
  const clientTime = '1999-01-01T00:00:00.000Z';
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'signoff-active',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, admin.id, {
      signoffs: [{ label: 'work_completed', userId: admin.id, signedAt: clientTime }],
    }),
  });
  const committed = commitTransaction(db, admin, draft.id);
  const recorded = committed.transaction.recordedSignoffs as { userId: string; label: string; signedAt: string }[];
  assert.equal(recorded[0].userId, admin.id);
  assert.equal(recorded[0].label, 'work_completed');
  assert.notEqual(recorded[0].signedAt, clientTime);
  assert.ok(Math.abs(Date.parse(recorded[0].signedAt) - Date.now()) < 60_000);

  const inactive = createUser(db, admin, {
    username: 'former',
    displayName: 'Former crew',
    role: 'race_day',
    password: 'long-enough',
  });
  db.run('UPDATE users SET active = 0 WHERE id = ?', [inactive.id]);
  const secondKit = createKit(db, admin, { partId: part.id, humanLabel: 'SET-signoff-2', location: 'cabinet', notes: '' });
  const before = effectCounts(db);
  const stock = onHand(db, part.id);
  const rejected = createDraftTransaction(db, admin, {
    idempotencyKey: 'signoff-inactive',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(secondKit, admin.id, {
      wheel: 'RF',
      signoffs: [{ label: 'work_completed', userId: inactive.id, adminVerified: true, signedAt: clientTime }],
    }),
  });
  assert.throws(() => commitTransaction(db, admin, rejected.id), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 422);
    return true;
  });
  assert.deepEqual(effectCounts(db), before);
  assert.equal(onHand(db, part.id), stock);
  assert.equal(getTransaction(db, rejected.id).status, 'draft');
  assert.deepEqual(getTransaction(db, rejected.id).recordedSignoffs, []);
  assert.match(String(getTransaction(db, rejected.id).validationError), /inactive user/i);
  const validationAudits = db.many(
    `SELECT after_json FROM audit_records WHERE action = 'transaction_validation_recorded' AND entity_id = ?`,
    [rejected.id],
  ) as { after_json: string }[];
  assert.equal(validationAudits.length, 1);
  assert.match(validationAudits[0].after_json, /inactive user/i);
  db.close();
});

test('a crew user cannot sign off as another user, and a self sign-off records server time', () => {
  const db = tempDb();
  const { admin, vehicle, rule, kit, part } = studFixture(db, 'crew-signer');
  const crew = actor(db, 'crew');
  const other = createUser(db, admin, {
    username: 'other',
    displayName: 'Other crew',
    role: 'race_day',
    password: 'long-enough',
  });
  const clientTime = '1999-01-01T00:00:00.000Z';
  const rejected = [
    studPayload(kit, crew.id, { signoffs: [{ label: 'work_completed', userId: admin.id, signedAt: clientTime }] }),
    studPayload(kit, crew.id, { signoffs: [{ label: 'work_completed', userId: other.id }] }),
    studPayload(kit, crew.id, {
      signoffs: [{ label: 'work_completed', userId: admin.id, adminVerified: true }],
    }),
    studPayload(kit, admin.id, { signoffs: ['work_completed'] }),
  ];
  for (const [index, payload] of rejected.entries()) {
    const draft = createDraftTransaction(db, crew, {
      idempotencyKey: `crew-reject-${index}`,
      vehicleId: vehicle.id,
      ruleId: rule.id,
      kind: 'initial_installation',
      payload,
    });
    const before = effectCounts(db);
    const stock = onHand(db, part.id);
    assert.throws(() => commitTransaction(db, crew, draft.id), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.status, 422);
      return true;
    });
    assert.deepEqual(effectCounts(db), before);
    assert.equal(onHand(db, part.id), stock);
    assert.equal(getTransaction(db, draft.id).status, 'draft');
    assert.deepEqual(getTransaction(db, draft.id).recordedSignoffs, []);
    const rejectedAudit = db.one(
      `SELECT actor_user_id, after_json FROM audit_records WHERE entity_id = ? AND action = 'signoff_rejected'`,
      [draft.id],
    ) as { actor_user_id: string; after_json: string };
    assert.equal(rejectedAudit.actor_user_id, crew.id);
    assert.match(rejectedAudit.after_json, /not accepted/);
  }
  const accepted = createDraftTransaction(db, crew, {
    idempotencyKey: 'crew-self',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, crew.id, {
      signoffs: [{ label: 'work_completed', userId: crew.id, signedAt: clientTime }],
    }),
  });
  const committed = commitTransaction(db, crew, accepted.id);
  const recorded = committed.transaction.recordedSignoffs as { userId: string; label: string; signedAt: string }[];
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].userId, crew.id);
  assert.equal(recorded[0].label, 'work_completed');
  assert.notEqual(recorded[0].signedAt, clientTime);
  assert.ok(Math.abs(Date.parse(recorded[0].signedAt) - Date.now()) < 60_000);
  assert.equal(onHand(db, part.id), 0);
  db.close();
});

test('an administrator can record only an explicitly verified active signer', () => {
  const db = tempDb();
  const { admin, vehicle, rule, kit, part } = studFixture(db, 'admin-verify');
  const crew = actor(db, 'crew');
  const unnamed = createDraftTransaction(db, admin, {
    idempotencyKey: 'admin-unverified',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, admin.id, { signoffs: [{ label: 'work_completed', userId: crew.id }] }),
  });
  assert.throws(() => commitTransaction(db, admin, unnamed.id), (error: unknown) => error instanceof AppError && error.status === 422);
  assert.equal(onHand(db, part.id), 1);
  assert.equal(getTransaction(db, unnamed.id).status, 'draft');

  const inactive = createUser(db, admin, {
    username: 'inactive-signer',
    displayName: 'Inactive',
    role: 'race_day',
    password: 'long-enough',
  });
  db.run('UPDATE users SET active = 0 WHERE id = ?', [inactive.id]);
  const inactiveDraft = createDraftTransaction(db, admin, {
    idempotencyKey: 'admin-inactive-verified',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, admin.id, {
      signoffs: [{ label: 'work_completed', userId: inactive.id, adminVerified: true }],
    }),
  });
  assert.throws(() => commitTransaction(db, admin, inactiveDraft.id), (error: unknown) => error instanceof AppError && error.status === 422);
  assert.equal(effectCounts(db).consumes, 0);

  const verified = createDraftTransaction(db, admin, {
    idempotencyKey: 'admin-verified',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, admin.id, {
      signoffs: [{ label: 'work_completed', userId: crew.id, adminVerified: true, signedAt: '1999-01-01T00:00:00.000Z' }],
    }),
  });
  const committed = commitTransaction(db, admin, verified.id);
  const recorded = committed.transaction.recordedSignoffs as { userId: string; signedAt: string }[];
  assert.equal(recorded[0].userId, crew.id);
  assert.notEqual(recorded[0].signedAt, '1999-01-01T00:00:00.000Z');
  assert.ok(Math.abs(Date.parse(recorded[0].signedAt) - Date.now()) < 60_000);
  const commitAudit = db.one(
    `SELECT after_json FROM audit_records WHERE entity_id = ? AND action = 'transaction_committed'`,
    [verified.id],
  ) as { after_json: string };
  assert.deepEqual(JSON.parse(commitAudit.after_json).adminAttributedSignoffs, [{ userId: crew.id, label: 'work_completed' }]);
  db.close();
});

test('a kit changed after validation is not consumed', () => {
  const db = tempDb();
  const { admin, vehicle, rule, kit, part } = studFixture(db, 'race');
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'kit-race',
    vehicleId: vehicle.id,
    ruleId: rule.id,
    kind: 'initial_installation',
    payload: studPayload(kit, admin.id),
  });
  const before = ledgerSnapshot(db, draft.id, rule.id, part.id);
  assert.throws(() => commitTransaction(db, admin, draft.id, {
    beforeEffects(database) {
      database.run(`UPDATE kits SET status = 'scrapped' WHERE id = ?`, [kit.id]);
    },
  }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 422);
    return true;
  });
  const after = ledgerSnapshot(db, draft.id, rule.id, part.id);
  assert.equal(after.stock, before.stock);
  assert.deepEqual(after.kits, before.kits);
  assert.deepEqual(after.components, before.components);
  assert.deepEqual(after.installs, before.installs);
  assert.deepEqual(after.removals, before.removals);
  assert.deepEqual(after.baselines, before.baselines);
  assert.equal(after.interval, before.interval);
  assert.equal((after.draft as { status: string }).status, 'draft');
  db.close();
});

test('a stud job refuses an invented interval unless life is none required', () => {
  const db = tempDb();
  const admin = actor(db, 'admin');
  const vehicleId = (db.one('SELECT id FROM vehicles') as { id: string }).id;
  const part = createPart(db, admin, {
    catalogNumber: 'FIXTURE-LIFE',
    description: 'Wheel stud, test catalog item',
    unitOfMeasure: 'sealed set of 5',
    category: 'wheel-stud',
    reorderThreshold: null,
    minimumQuantity: null,
    desiredQuantity: null,
    supplierName: '',
    purchasingNotes: '',
    kitKind: 'sealed_stud_set',
  });
  approveCatalogItem(db, admin, part.id, 'Test fixture approval. Not a real source.');
  const kit = createKit(db, admin, { partId: part.id, humanLabel: 'SET-LIFE', location: 'cabinet', notes: '' });
  const blank = {
    partId: part.id,
    category: 'wheel-stud',
    action: 'replace' as const,
    lapInterval: null,
    engineHourInterval: null,
    calendarIntervalDays: null,
    warningThresholdLaps: null,
    warningThresholdHours: null,
    warningThresholdDays: null,
    criticalThresholdLaps: null,
    criticalThresholdHours: null,
    criticalThresholdDays: null,
    requiredMeasurements: [],
    requiredSignoffs: ['work_completed'],
    procedureSource: 'Test fixture only. Not an approved service interval.',
    procedureRevision: 'test',
    sourceType: 'team policy',
    policyText: '',
    ruleKind: 'sealed_stud_set' as const,
    safetyCritical: true,
    ruleStatus: 'active' as const,
    illustrativeDraft: false,
  };
  const openLife = createRule(db, admin, { ...blank, name: 'Stud life not stated', lifeRequirement: 'not stated' });
  const refused = createDraftTransaction(db, admin, {
    idempotencyKey: 'invent-life',
    vehicleId,
    ruleId: openLife.id,
    kind: 'initial_installation',
    payload: studPayload(kit, admin.id),
  });
  assert.throws(() => commitTransaction(db, admin, refused.id), /Refusing to invent one/);
  assert.equal(getRule(db, openLife.id).lap_interval, null);
  assert.equal(getRule(db, openLife.id).engine_hour_interval, null);
  assert.equal(getRule(db, openLife.id).calendar_interval_days, null);
  assert.equal(effectCounts(db).installations, 0);
  assert.equal(effectCounts(db).baselines, 0);
  const noneRequired = createRule(db, admin, { ...blank, name: 'Stud life none required', lifeRequirement: 'none required' });
  const draft = createDraftTransaction(db, admin, {
    idempotencyKey: 'none-required-life',
    vehicleId,
    ruleId: noneRequired.id,
    kind: 'initial_installation',
    payload: studPayload(kit, admin.id, { lapReading: null, engineHoursReading: null }),
  });
  commitTransaction(db, admin, draft.id);
  assert.equal(getRule(db, noneRequired.id).lap_interval, null);
  assert.equal(getRule(db, noneRequired.id).engine_hour_interval, null);
  assert.equal(getRule(db, noneRequired.id).calendar_interval_days, null);
  const baseline = db.one(
    `SELECT baseline_laps, baseline_engine_hours, position FROM service_baselines WHERE rule_id = ?`,
    [noneRequired.id],
  ) as { baseline_laps: number | null; baseline_engine_hours: number | null; position: string };
  assert.equal(baseline.baseline_laps, null);
  assert.equal(baseline.baseline_engine_hours, null);
  assert.equal(baseline.position, 'LF');
  assert.equal((db.one(`SELECT COUNT(*) AS c FROM installations WHERE position LIKE 'LF-%'`) as { c: number }).c, 0);
  db.close();
});
