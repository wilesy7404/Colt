# Race Team Maintenance

Phase 1 ledger for a one-car road-course team (2003 Nissan 350Z, NASA/SCCA). It is a local API and SQLite database with server-enforced roles, stable record IDs, sealed wheel-stud sets of five, all-or-nothing replacement commits, and a tested backup/restore path.

The old browser prototype is archived under `archive/prototype/` for reference. It is not the application, and the API does not serve that directory. `PROJECT_HANDOFF.md` is still the product requirements document.

## Stack

Default for this phase: Node.js 22 and its built-in SQLite (`node:sqlite`), with local usernames and passwords. There is nothing to install beyond Node, no separate database server, and no paid host. The schema is ordinary SQL and sign-in lives in `src/auth.ts`, so the database or login can be swapped later without rewriting the ledger.

The service is the source of truth. The page at `/` is a smoke check, not the race-day phone UI.

### Confirm before anything is deployed or costs money

Nothing in this repository is deployed. These are the choices to confirm before a host or a paid login is introduced:

1. **Recommended for now.** Keep this Node.js + SQLite process on a computer you already use, with the `admin` and `crew` passwords. Backups are the tested JSON export. Cost: none beyond that computer.
2. **Same program, your own always-on machine.** A shop PC you already own can serve phones on that network only after two steps. Change both `admin` and `crew` off the default passwords with `POST /api/me/password` while signed in, or run `npm run password -- <username>` and pass the new password on stdin. Then start with an explicit `HOST`, for example `HOST=0.0.0.0 npm start`. On every startup the process refuses a non-local bind while either default password still works. Those defaults are DEV ONLY - not for real data or networks. Still SQLite. Copy or export the database file yourself. No new hosting account.
3. **Defer.** A rented server, hosted Postgres, or a paid login service (Apple, Google, Auth0, Clerk, and similar) is a later decision. Those can cost money and are not required for the ledger, the roles, or the backup test.

Do not treat option 3 as selected.

## Run locally

Requires Node.js 22.18 or newer.

```bash
npm start
```

Then open `http://localhost:8080`.

The first launch creates `data/maintenance.sqlite`. It seeds:

- The vehicle identity only (2003 Nissan 350Z). Lap and engine-hour totals stay empty until a session is recorded. There is no maintenance history. The seed writes that year only when the vehicle table is empty. A database that already has a vehicle keeps the year stored on that row. There is no audited edit for an existing vehicle: `POST /api/vehicles` creates one and audits `vehicle_created`. It does not update a year.
- Two local users, if the user table is empty.

Default local passwords (DEV ONLY - not for real data or networks). The server log prints that label and a password only for an account that was actually created with the default on that launch:

| Role | Username | Password |
| --- | --- | --- |
| Administrator | `admin` | `local-dev-admin` |
| Race-day | `crew` | `local-dev-crew` |

Set `ADMIN_PASSWORD` and `CREW_PASSWORD` before the first launch to choose different passwords. `NODE_ENV=production` refuses to create the defaults. Changing the environment variables later does not rewrite an existing database. Delete `data/maintenance.sqlite` to start over. This build expects schema version 9. A version 2, 3, 4, 5, 6, 7, or 8 file is migrated in place inside one transaction and finishes at version 9. Version 3 is the schema that existed on the pre-merge rest-of-car branch and is migrated, not refused. Version 5 adds `rule_kind`. A migrated database cannot add a CHECK constraint with ALTER TABLE, so `rule_kind` is limited to `vehicle` or `sealed_stud_set` by BEFORE INSERT and BEFORE UPDATE triggers. A fresh database has that same CHECK in the table and the same triggers. Version 6 adds the rest-of-car catalog, usage log, defects, and checklists. Version 7 adds the inventory ledger: returns, scrap, serialized units, and set-level stud installs. Version 8 adds checklist closeout, fluid top-ups, and the defect opened when a safety check is failed or left unfinished. Version 9 lets a spec revision be stored with no user (`system_generated` 1 and a null `created_by_user_id`). Startup then appends the 2003 lug-torque source revision when the current row is still the 2004 p. 6-6 label and the value is still 80 ft-lb. That append does not change the torque value, and no migration changes a vehicle year. A failed migration leaves the file at the version it had before that step, with its rows unchanged. An unknown version is refused.

The first launch seeds one wheel-stud rule and one lug-nut torque value. The rule source is `Colton decision 2026-10-25 (relayed by Sarg)`, citing `docs/research/wheel-studs.md`. Its `rule_kind` is `sealed_stud_set`. It has no part yet, so it cannot be installed until an administrator links it to a stud part. Its life is explicitly `none required`, so status comes from inspections and failures rather than a numeric interval. A rule whose life is empty or not stated still computes as unknown. The torque value is stored as `80` with unit `ft-lb`, decision label `Colton decision 2026-10-25`. The current source is `2003 Nissan 350Z Owner's Manual p. 6-5 (In case of emergency, Installing the spare tire), 80 ft-lb (108 N·m), value unchanged; corroborated in two third-party copies (carmanualsonline.info, andysautosport.com), neither Nissan-hosted; Colton Wiles's 2026-10-25 approval was given against the 2004 p. 6-6 citation.` The superseded prior source stays on revision `v1`: `2004 Nissan 350Z owner's manual p. 6-6 (third-party copy on carmanualsonline.info, not Nissan-hosted), 80 ft-lb (108 N·m); value approved by Colton Wiles on 2026-10-25`. A display figure of 108 N·m is derived with the factor 1.3558179483314004 and is not stored as a second spec. The 2026-10-25 approval was of the value, against the 2004 page. The 2003 page is the current citation for that same value. Torque-wrench method, hardware, and recheck notes in the research doc are proposed and are not stored as approved policy. No other intervals are seeded. A sealed stud set may be created with an empty part number; an administrator fills that number in later.

`PORT` defaults to `8080`. `HOST` defaults to `127.0.0.1` (it does not listen on every interface). Loopback is `127.0.0.1`, `::1`, or `localhost`. `DB_PATH` overrides the database file.

Change a password after launch with `POST /api/me/password` (`currentPassword` and `newPassword`). That keeps the session that sent the request and revokes the account's other sessions. Locally, run `npm run password -- <username>` and pass the new password on stdin. The command refuses a password argument, does not print the new password, and records the audit actor as empty with `via: cli`. Failed sign-ins are rate limited in memory (5 failures, then HTTP 429 for 15 minutes). That limit resets when the process restarts.

## Tests

```bash
npm test
```

GitHub Actions runs that same command on Node.js 22 (`.github/workflows/test.yml`).

## What this milestone includes

- Tables and relationships for vehicles, users, parts, sealed kits, stock movements, components, installations, removals, maintenance rules, inspections, sessions, events, defects, maintenance transactions, service baselines, spec values, and audit records. Domain records use stable text IDs. Database access goes through `Store` (`src/data/sqlite-store.ts`). See `docs/migration-postgres.md` for a later Postgres move. Postgres is not implemented.
- Part number and kit/stock ID are different records. A sealed stud bag is one labeled set. It is not split into per-stud rows. A part must be approved before it can be received or consumed, including after an upgrade: new parts and migrated parts stay `draft` until an administrator approves them. Approval needs the part number and an approval source the administrator supplies. Editing an approved part's part number, tracking class, or category sets it back to `draft`. When version 7 converts matching `LF-1` through `LF-5` rows, the five stud-level removal rows stay next to the new set-level row.
- Wheel studs are a `sealed_stud_set` part. The bag stays sealed until a committed install puts that one set on a corner. A replacement removes and scraps the set already on that corner in the same commit. Stock cannot go negative, and there is no exception path.
- Maintenance rules store lap, engine-hour, and calendar intervals separately, plus a required source, revision, and source type. The seeded wheel-stud rule cites `docs/research/wheel-studs.md`. An illustrative draft cannot be marked active. Stock cannot go negative, and there is no exception path.
- Missing readings, missing baselines, and missing rules are reported as **unknown**. Unknown is not treated as healthy. A failed inspection or an open critical defect blocks a "no known blockers" result. A failed stud inspection that names no component applies to every corner and blocks the car. A pass that names no component does not clear a failure. A fail that names no component stays in force after a set is replaced, and a later pass on one set does not clear it either. An administrator can resolve that failure by citing a current pass at every corner, or the replaced sets it applied to. The server checks those references and records the resolver and server time. A race-day user cannot resolve it. This resolve action is a coordinator decision, pending owner review. The API does not certify the car.
- Administrator and race-day roles are checked on the server. A race-day user can record sessions, inspections, defects, and completed work. That user cannot create or edit rules, manage users, create parts or kits, adjust stock, configure events or vehicles, export or restore a backup, read the audit log, or close a critical defect.
- A rule is a sealed stud rule only when its `rule_kind` is `sealed_stud_set`, or when it is linked to a part whose kit kind is `sealed_stud_set`. A missing or unreadable part on a linked rule is treated as a stud rule. The source label is not used. Changing `rule_kind` is an administrator action and is audited. A race-day change is an audited 403. The seeded stud rule cannot be installed until an administrator links it to a part. Sealed stud-set rules are assessed per corner, and an inspection counts only for the stud set currently installed at that corner. A result on a removed set does not fail or clear the replacement. A pass at one corner does not clear a fail at another. A corner with no recorded set is unknown, and a corner with no inspection stays unknown when the rule requires one, rather than healthy. Unknown blocks the car. One overdue corner makes the car overdue even if another corner was just serviced. Other rules are assessed for the vehicle.
- A replacement or initial installation of one sealed bag commits in one database transaction: validation, the set installation, the removal, stock consumption, the service baseline, sign-offs, and the audit row succeed or roll back together. Sign-offs record the signed-in user and a server timestamp. A client-supplied signer id or time is not accepted. An administrator may name a different active signer only by setting an explicit verified sign-off (`adminVerified: true`), and an inactive signer is rejected. The technician is the signed-in user. At most one active set is allowed per corner. Installing over an occupied corner requires a replacement that records the removal in that same transaction. A draft, an abort, a missing sign-off, or a missing required reading leaves stock and baselines unchanged. Committing the same transaction again does not consume the set twice. An inspection or a session does not reset an interval.
- JSON backup export (`GET /api/admin/export` or `npm run backup:export -- <file>`). `POST /api/admin/restore` restores only into an empty store and refuses when any records already exist. `npm run backup:restore -- <file>` is the disaster-recovery command: it writes a pre-restore snapshot under `data/pre-restore/`, moves the current database file to a timestamped file under `data/archive/` and does not delete that archive, opens a fresh empty store, restores into it, and writes a restore audit row that points at the archive. The backup is validated before any write. A negative balance, a consume movement without a committed job, a scrapped unit still in stock, or broken or altered audit history is rejected. A failure at any disaster-recovery step leaves the original database file in place. This restore policy is a coordinator decision, pending owner review. Copying the SQLite file is not what the automated test covers.

## API sketch

Sign in:

```bash
curl -s -X POST http://localhost:8080/api/session \
  -H 'content-type: application/json' \
  -d '{"username":"admin","password":"local-dev-admin"}'
```

Send `Authorization: Bearer <token>` on later requests. Useful routes include `/api/health`, `/api/vehicles`, `/api/vehicles/:id/assessment`, `/api/component-categories`, `/api/parts`, `/api/parts/:id/tracking`, `/api/components`, `/api/kits`, `/api/kits/:id/open`, `/api/maintenance-rules`, `/api/spec-values`, `/api/maintenance-transactions`, `/api/inspections`, `/api/sessions`, `/api/sessions/:id/corrections`, `/api/events`, `/api/events/:id/checklist-runs`, `/api/checklist-templates`, `/api/checklist-runs/:id/items/:itemId`, `/api/defects`, and `/api/admin/export`.

`POST /api/sessions` requires `clientRequestId`. The same id and the same laps and engine hours return the original row and do not add usage twice. Laps and engine hours are stored as submitted. One is never derived from the other. A race-day user records a session. Only an administrator posts a correction, and that correction is a new row. Sessions are not deleted or edited.

Component categories are a seeded catalog for brakes (pads, rotors, fluid), fluids (engine oil, transmission, differential, coolant), tires, suspension, and engine and drivetrain. Each category maps to a tracking class from the inventory spec: `counted`, `bulk`, or `serialized`. Suspension and engine/drivetrain are `other`, so the administrator sets `counted`, `bulk`, or `serialized` on the part. The catalog stores no part numbers, brands, intervals, torques, or capacities. `POST /api/parts/:id/tracking` links a non-stud part. Wheel-stud sets keep the existing sealed-set rules and cannot be relabeled here. A stud rule is recognized by `rule_kind`, not by the wording of its source.

A non-stud replacement or fill uses the same maintenance transaction as a stud job. Stock is consumed only when that transaction commits. Counted quantities must be whole numbers. Bulk fluid may be a partial volume. Serialized parts and counted parts that have a component id keep install and removal history. An active rule with every interval empty still records the service: `performedAt`, the signed-in user as the technician, and the part and quantity. It does not write a service baseline, and status stays unknown. When an administrator later stores an interval on that rule, status is computed from the most recent committed service for that position. Readings are not invented when no service was recorded. A `proposed` rule can store interval numbers only with a source and revision, and those numbers do not drive status. Only an administrator can set a rule to `active`.

`POST /api/defects` accepts `categoryId` and severity `needs_review`, `critical`, or `safety_critical`. An open `critical` or `safety_critical` defect blocks readiness. Only an administrator can close either one. Defects are not deleted.

Checklist templates are administrator-defined. A race-day user starts a run for an event and records item results. The stored signer is the authenticated user. A client-supplied signer id is ignored. One checklist template has at most one in-progress run per car. Readiness uses only that active run. A failed safety-critical item on the active run blocks readiness, and so does a safety-critical item that is still pending or marked not checked. Each of those has its own reason. A pending or not-checked item that is not safety-critical is a warning only. Only an administrator can change a safety-critical fail to another result, including `not_checked`. A race-day attempt is refused, audited with `before` `{result: "fail"}`, and leaves the fail in place. When an administrator clears that fail, the audit row records the same `before` and the new result.

`POST /api/checklist-runs/:id/complete` finishes the active run. Completing is refused with HTTP 409 while any safety-critical item is pending or not checked, so the run stays active and the car stays blocked. `POST /api/checklist-runs/:id/abandon` is administrator-only. A race-day attempt is an audited 403. Complete and abandon are one transaction: status, an append-only lifecycle event, and the audit row. That event stores the signed-in user and `system_generated` 0. A client cannot set `system_generated`. A migration abandon of a duplicate in-progress run stores no user, `system_generated` 1, and the reason `migration: duplicate active run`. A defect the system opens on a human close, and a defect opened when the migration abandons a duplicate run, stores no reporter and `system_generated` 1. It links to the run and to that close's lifecycle event. The closer stays on the lifecycle event and the audit row. `POST /api/defects` stores the signed-in user and `system_generated` 0. API and component-status reads show a null reporter as `system`, and a person's reporter as that user's display name. An optional `idempotencyKey` makes a retry return the same close. If any safety-critical item is `fail`, that same transaction opens one `critical` defect per failed item, linked to the run, the item, and the item's component (null when the item has none, and not copied onto every part). An administrator abandon does the same for each safety-critical item that is still pending or `not_checked`, with the defect text `safety check not completed`. The audit row is system-generated and attributed to the signed-in closer. The defect blocks readiness until an administrator resolves it through `POST /api/defects/:id/resolve`. Closing the run does not resolve it. A non-critical fail does not open a critical defect. Completing a run is still refused while a safety-critical item is pending or not checked. If creating a defect fails, the close rolls back and the run stays in progress.

`POST /api/maintenance-transactions` with `kind: "top_up"` records a bulk fluid top-up. Stock is consumed only when that transaction commits. The row stores quantity and the part's unit. It is not an installation and it does not move a service baseline. `GET /api/top-ups` lists those rows. `GET /api/cars/:id/component-status` is a read-only view for admin and crew of active installations and installed sets, grouped by corner, with the existing status, whether that entry blocks readiness, open defects that name the component, the latest inspection or active-checklist result, and car readiness. `POST /api/parts/:id/tracking` refuses a tracking-class change with an audited 409 once the part has stock or movements.

A crew `POST /api/maintenance-rules` that includes `ruleKind` is audited and refused, the same way a crew `PATCH` is. Changing `rule_kind` away from `sealed_stud_set` on a sealed-stud rule, or on a rule linked to a sealed-stud part, is an audited 409. The refusal uses `rule_kind` or the linked part, not the source label. If that part row cannot be read, the change is refused.

Backup files contain password hashes. Keep them private. An export is the tested restore path. It is not an offsite backup service.

## How a stud-set replacement stays atomic

1. Create a draft maintenance transaction. That write does not touch stock or baselines.
2. Commit re-checks, inside the write transaction, the active rule, the sealed bag, the corner, readings required by that rule, measurements, and sign-offs. The kit row is updated only when that update changes exactly one sealed bag.
3. If validation fails, the transaction stays a draft and stock, baselines, installations, and kit state are unchanged.
4. If validation passes, the same SQLite transaction marks it committed, writes installations and removals, consumes the set, inserts the service baseline, and writes the audit row. Database triggers reject a baseline or a stock consumption unless that transaction is already committed. A failure rolls the whole unit back.
5. A replacement supersedes the old installation and records one removal for that bag. It does not delete history, and it does not edit the rule's interval.

## Remaining limitations

- Offline reading and writing are not implemented. There is no sync queue, conflict handling, or cross-device sync.
- There is no native iPhone app. The smoke page is not a phone workflow for race day.
- Nothing here is a verified service interval or a certification. The seeded wheel-stud rule has life explicitly set to none required, so a missing number is not treated as an empty interval. A rule whose life is empty or not stated is unknown. The stored lug-nut torque is the owner's-manual figure with the attribution above, and the owner should confirm it.
- No historical maintenance is loaded. Recorded lap and engine-hour totals count only sessions saved in this database. Life before that is unknown.
- This is not a production deployment. Authentication is a local username and password, not an identity provider. Session tokens last seven days.
- The API will not restore over a store that already has records. The command-line restore archives the previous file and does not delete it. There is no offsite or scheduled backup. The local archive directories are gitignored. This policy is a coordinator decision, pending owner review.
- Audit rows are written in the same transaction as the change they record, including user creation, sign-in (success and failure), sign-out, and password changes. Failed sign-in attempts are not stored with the password. The in-memory sign-in limit resets when the process restarts. The log is not a complete workshop management system.
- The process binds to `127.0.0.1` unless `HOST` is set. Loopback means `127.0.0.1`, `::1`, or `localhost`. A non-loopback `HOST` is refused on every startup while either default password still matches. Those passwords are DEV ONLY - not for real data or networks.
- Schema versions 2 through 8 migrate to version 9 in place. Version 3 is migrated. Version 5 adds `rule_kind`. Version 6 adds the rest-of-car catalog, usage log, defects, and checklists. Version 7 adds the inventory ledger. Version 8 adds checklist closeout, fluid top-ups, and a critical defect for each safety-critical fail, pending item, or not-checked item on a run that the migration abandons because a newer run of the same checklist was already in progress. Version 9 adds a null actor on a spec revision. It does not rewrite a vehicle year. A database already seeded with 2004 keeps that year. A failed step leaves the file at the version it had before that step, with its rows unchanged. Delete `data/maintenance.sqlite` to move off a file older than version 2. The migration does not delete history rows and does not invent intervals. Identifying a stud rule by `rule_kind` or a linked stud part, and not by the source label, is a coordinator decision, pending owner review. A part must be approved before it can be received or consumed, including a part that arrived as `draft` in an upgrade. Editing an approved part's part number, tracking class, or category sets it back to `draft`. Matching `LF-1` through `LF-5` rows become one set row, and the five stud-level removals stay beside that row. Rows that do not share one known kit are not converted: the upgrade rolls back.
- `archive/prototype/` is historical reference material and still names a 2004 car. The API does not serve it.
- Concurrent edits are not covered by an automated race test. The commit path re-checks kit and component state inside the write transaction, and the database allows only one active component per position.
- Purchasing, supplier lead times, and event forecasting are not implemented. Reorder status is only a comparison with an administrator-entered threshold, and an unset threshold stays unknown.
- The stud transaction that is tested installs or replaces one corner's sealed bag. Partial bags and backdated corrections are not built out. Non-stud parts can be consumed in a maintenance transaction. Counted and bulk stock use the ledger. Serialized units are tracked one id at a time.
- Known gap: bulk fluid has no container tracking. A committed fill records the volume taken from the part's ledger. It does not record which container that volume came from, and it does not track sealed, opened, or empty container state. Partial volume is still consumed only inside a committed transaction.
- No numeric service interval is seeded for brakes, fluids, tires, suspension, or the engine and drivetrain. A proposed rule is not an approved interval.
- Timestamps on sessions use server time. Work transactions require an explicit `performedAt`.
- The software does not certify that the vehicle is safe to race.
