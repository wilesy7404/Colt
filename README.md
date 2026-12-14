# Race Team Maintenance

Phase 1 ledger for a one-car road-course team (2004 Nissan 350Z, NASA/SCCA). It is a local API and SQLite database with server-enforced roles, stable record IDs, sealed wheel-stud sets of five, all-or-nothing replacement commits, and a tested backup/restore path.

The old browser prototype is archived under `archive/prototype/` for reference. It is not the application, and the API does not serve that directory. `PROJECT_HANDOFF.md` is still the product requirements document.

## Stack

Default for this phase: Node.js 22 and its built-in SQLite (`node:sqlite`), with local usernames and passwords. There is nothing to install beyond Node, no separate database server, and no paid host. The schema is ordinary SQL and sign-in lives in `src/auth.ts`, so the database or login can be swapped later without rewriting the ledger.

The service is the source of truth. The page at `/` is a smoke check, not the race-day phone UI.

### Confirm before anything is deployed or costs money

Nothing in this repository is deployed. These are the choices to confirm before a host or a paid login is introduced:

1. **Recommended for now.** Keep this Node.js + SQLite process on a computer you already use, with the `admin` and `crew` passwords. Backups are the tested JSON export. Cost: none beyond that computer.
2. **Same program, your own always-on machine.** A shop PC you already own can serve phones on that network only after two steps. Change both `admin` and `crew` off the default passwords (`POST /api/me/password` while signed in, or `npm run password -- <username> <new-password>`). Then start with an explicit `HOST`, for example `HOST=0.0.0.0 npm start`. On every startup the process refuses a non-local bind while either default password still works. Those defaults are DEV ONLY - not for real data or networks. Still SQLite. Copy or export the database file yourself. No new hosting account.
3. **Defer.** A rented server, hosted Postgres, or a paid login service (Apple, Google, Auth0, Clerk, and similar) is a later decision. Those can cost money and are not required for the ledger, the roles, or the backup test.

Do not treat option 3 as selected.

## Run locally

Requires Node.js 22.18 or newer.

```bash
npm start
```

Then open `http://localhost:8080`.

The first launch creates `data/maintenance.sqlite`. It seeds:

- The vehicle identity only (2004 Nissan 350Z). Lap and engine-hour totals stay empty until a session is recorded. There is no maintenance history.
- Two local users, if the user table is empty.

Default local passwords (DEV ONLY - not for real data or networks). The server log prints that label and a password only for an account that was actually created with the default on that launch:

| Role | Username | Password |
| --- | --- | --- |
| Administrator | `admin` | `local-dev-admin` |
| Race-day | `crew` | `local-dev-crew` |

Set `ADMIN_PASSWORD` and `CREW_PASSWORD` before the first launch to choose different passwords. `NODE_ENV=production` refuses to create the defaults. Changing the environment variables later does not rewrite an existing database. Delete `data/maintenance.sqlite` to start over. This build expects schema version 4. A version 3 database is migrated to version 4 in one transaction, and that migration rolls back if it fails. There is no v2-to-v3 migration. This build will not guess a migration from any older file.

`PORT` defaults to `8080`. `HOST` defaults to `127.0.0.1` (it does not listen on every interface). `DB_PATH` overrides the database file.

Change a password after launch with `POST /api/me/password` (`currentPassword` and `newPassword`) or locally with `npm run password -- <username> <new-password>`. The command does not print the new password. Failed sign-ins are rate limited in memory (5 failures, then HTTP 429 for 15 minutes). That limit resets when the process restarts.

## Tests

```bash
npm test
```

GitHub Actions runs that same command on Node.js 22 (`.github/workflows/test.yml`).

## What this milestone includes

- Tables and relationships for vehicles, users, parts, sealed kits, stock movements, components, installations, removals, maintenance rules, inspections, sessions, events, defects, maintenance transactions, service baselines, and audit records. Domain records use stable text IDs.
- Part number, component ID, and kit/stock ID are different records. Component history is append-only. A component's kit ID cannot be changed, so studs cannot be moved from one sealed set to another.
- Wheel studs are a `sealed_stud_set` part. The database requires exactly five studs per set. Opening a set records five component IDs and does not consume stock. A set is consumed only inside a committed maintenance transaction.
- Maintenance rules store lap, engine-hour, and calendar intervals separately, plus a required source and revision. No intervals are seeded. An illustrative draft cannot be marked active.
- Missing readings, missing baselines, and missing rules are reported as **unknown**. Unknown is not treated as healthy. A failed inspection or an open critical defect blocks a "no known blockers" result. A failed stud inspection that names no component applies to every corner and blocks the car. A pass that names no component does not clear a failure. The API does not certify the car.
- Administrator and race-day roles are checked on the server. A race-day user can record sessions, inspections, defects, completed work, and checklist results, and can complete a checklist run. That user cannot create or edit rules, manage users, create parts or kits, adjust stock, configure events or vehicles, export or restore a backup, read the audit log, close a critical defect, or abandon a checklist run.
- Sealed stud-set rules are assessed per corner, and an inspection counts only for the stud set currently installed at that corner. A result on a removed set does not fail or clear the replacement. A pass at one corner does not clear a fail at another. A corner with no recorded set is unknown, and a corner with no inspection stays unknown when the rule requires one, rather than healthy. Unknown blocks the car. One overdue corner makes the car overdue even if another corner was just serviced. Other rules are assessed for the vehicle.
- A replacement or initial installation of a five-stud set commits in one database transaction: validation, installations, removals, stock consumption, the service baseline, sign-offs, and the audit row succeed or roll back together. Sign-offs record the signed-in user and a server timestamp. A client-supplied signer id or time is not accepted. An administrator may name a different active signer only by setting an explicit verified sign-off (`adminVerified: true`), and an inactive signer is rejected. The technician is the signed-in user. At most one active component is allowed per position. Installing over an occupied corner requires a replacement that records the removal in that same transaction. A draft, an abort, a missing sign-off, or a missing required reading leaves stock and baselines unchanged. Committing the same transaction again does not consume the set twice. An inspection or a session does not reset an interval.
- JSON backup export and restore (`GET /api/admin/export`, `POST /api/admin/restore`, or `npm run backup:export -- <file>` / `npm run backup:restore -- <file>`). `npm test` covers a checksum mismatch, a round trip of every table, and restores rejected for an integrity failure, a missing table, a wrong schema version, or malformed JSON. Each rejected restore leaves the existing database unchanged. A successful restore replaces audit history and sessions with the snapshot, then writes one restore audit row in that same transaction. Copying the SQLite file is not what the automated test covers.

## API sketch

Sign in:

```bash
curl -s -X POST http://localhost:8080/api/session \
  -H 'content-type: application/json' \
  -d '{"username":"admin","password":"local-dev-admin"}'
```

Send `Authorization: Bearer <token>` on later requests. Useful routes include `/api/health`, `/api/vehicles`, `/api/vehicles/:id/assessment`, `/api/cars/:id/component-status`, `/api/component-categories`, `/api/parts`, `/api/parts/:id/tracking`, `/api/components`, `/api/kits`, `/api/kits/:id/open`, `/api/maintenance-rules`, `/api/maintenance-transactions`, `/api/inspections`, `/api/sessions`, `/api/sessions/:id/corrections`, `/api/events`, `/api/events/:id/checklist-runs`, `/api/checklist-templates`, `/api/checklist-runs/:id/complete`, `/api/checklist-runs/:id/abandon`, `/api/checklist-runs/:id/items/:itemId`, `/api/top-ups`, `/api/defects`, and `/api/admin/export`.

`GET /api/cars/:id/component-status` is read-only. The id is the vehicle id. An administrator or a race-day user can read it. It does not write rows. `certifiesSafety` is false. `readiness` is the same car readiness as `/api/vehicles/:id/assessment`. `areas` groups active installations, and each installed set those components belong to, by corner `LF`, `RF`, `LR`, or `RR` when the position is that corner or starts with it. Anything else is `corner: null`. A corner with no installation is omitted. A rule with no installation is not turned into a component. A top-up is not an installation and does not appear here.

Each entry has `id` (component id, or kit id for a set), `kind` (`component` or `installed_set`), `name` (part description, or the kit label for a set), `corner`, `position` (null for a set), `partId`, `componentId`, `kitId`, `status`, `blocksReadiness`, `defects`, and `latestResult`. `status` is one of `not_due`, `approaching`, `due`, `overdue`, `failed_inspection`, or `unknown`, taken from the existing assessment for that position or installed set. If nothing matches, the status is `unknown`. Unknown is not healthy. `blocksReadiness` is true when that status is `due`, `overdue`, `failed_inspection`, or `unknown`, or when an open defect on that component is `critical` or `safety_critical`. `approaching`, `not_due`, and `needs_review` do not by themselves block. `defects` lists open defects that name the component, or for a set a component in that set: `id`, `severity`, and `text` (the defect notes, or the location note when the notes are empty). A defect with no component id is not copied onto every part. `latestResult` is the later of the newest inspection of that component (for a set, also a failed inspection of its part that names no component) and an item on the active checklist run whose category is the part's category. It is `{ source, id, result, at }`. `at` is the inspection time or the checklist sign time, and it is null when the checklist item has not been signed. This category match does not mean the checklist inspected that specific component.

`POST /api/sessions` requires `clientRequestId`. The same id and the same laps and engine hours return the original row and do not add usage twice. Laps and engine hours are stored as submitted. One is never derived from the other. A race-day user records a session. Only an administrator posts a correction, and that correction is a new row. Sessions are not deleted or edited.

Component categories are a seeded catalog for brakes (pads, rotors, fluid), fluids (engine oil, transmission, differential, coolant), tires, suspension, and engine and drivetrain. Each category maps to a tracking class from the inventory spec: `counted`, `bulk`, or `serialized`. Suspension and engine/drivetrain are `other`, so the administrator sets `counted`, `bulk`, or `serialized` on the part. The catalog stores no part numbers, brands, intervals, torques, or capacities. `POST /api/parts/:id/tracking` links a non-stud part. Wheel-stud sets keep the existing sealed-set rules and cannot be relabeled here. Once a part has a stock movement, a component, a kit, or a non-zero on-hand quantity, a later request that would change its tracking class is refused with HTTP 409 and an audit row. The part is unchanged. Confirming the same class is allowed. Set the class before the first stock movement.

A non-stud replacement or fill uses the same maintenance transaction as a stud job. Stock is consumed only when that transaction commits. Counted quantities must be whole numbers. Bulk fluid may be a partial volume. Serialized parts and counted parts that have a component id keep install and removal history. An active rule with every interval empty still records the service: `performedAt`, the signed-in user as the technician, and the part and quantity. It does not write a service baseline, and status stays unknown. When an administrator later stores an interval on that rule, status is computed from the most recent committed service for that position. Readings are not invented when no service was recorded. A `proposed` rule can store interval numbers only with a source and revision, and those numbers do not drive status. Only an administrator can set a rule to `active`.

A fluid top-up is a different record. `POST /api/maintenance-transactions` with `kind: "top_up"` stores a draft only. Commit writes one `top_ups` row (quantity and the part's unit) and consumes that volume in the same transaction. `GET /api/top-ups` lists those rows. A draft, an abort, a missing sign-off, or a failed commit does not consume stock and does not write a top-up row. A top-up is not an installation: it does not write an installations row, and it does not write or move a service baseline even when the rule has an interval and the payload includes readings. The unit must match the part's unit of measure. Counted parts, serialized parts, and wheel-stud sets cannot be topped up. The technician and any signer are the signed-in user unless an administrator records an explicit verified sign-off. A client-supplied signer or technician is not accepted.

`POST /api/defects` accepts `categoryId` and severity `needs_review`, `critical`, or `safety_critical`. An open `critical` or `safety_critical` defect blocks readiness. Only an administrator can close either one. Defects are not deleted.

Checklist templates are administrator-defined. A race-day user starts a run for an event and records item results. The stored signer is the authenticated user. A client-supplied signer id is ignored. One checklist template has at most one in-progress run per car. Readiness uses only that active run. A failed safety-critical item on the active run blocks readiness, and so does a safety-critical item that is still pending or marked not checked. Each of those has its own reason. A pending or not-checked item that is not safety-critical is a warning only.

`POST /api/checklist-runs/:id/complete` finishes the active run. The stricter rule is refusal: if any safety-critical item is still pending or not checked, completion is refused with HTTP 409, the refusal is audited, the run stays in progress, and the car stays blocked. Completion is not accepted with the car left blocked by those unchecked items. A recorded safety-critical fail does not by itself refuse completion. `POST /api/checklist-runs/:id/abandon` is administrator-only. A race-day attempt is HTTP 403, audited, and leaves the run in progress. Complete and abandon update the run, append a lifecycle event, and write the audit row in one transaction. Lifecycle events are append-only and runs are not deleted. The actor is the signed-in user. A client-supplied signer is ignored. An optional `idempotencyKey` makes a retry of the same close return the original result.

When that close includes any safety-critical item whose result is `fail`, the same transaction opens one `critical` defect per failed item. The defect uses the existing defect record. It stores the run id, the run item id, and the item's component id. If the item has no component, `component_id` is null. The defect is not copied onto every part. The audit row is system-generated and attributed to the signed-in user who closed the run. The open critical defect blocks readiness until an administrator resolves it through `POST /api/defects/:id/resolve`. Closing the run does not resolve it. A non-critical fail does not open a critical defect. If creating any of those defects fails, the close rolls back and the run stays in progress. Retrying the same idempotency key does not open a second defect for the same item.

A completed or abandoned run no longer blocks by its checklist items, and those items and lifecycle events stay. A safety-critical fail on the closed run keeps the car blocked through the critical defect opened above. Starting another run of the same checklist for that car is allowed after the close. The assessment disclaimer still says this is not a certification that the car is safe. Only an administrator can change a safety-critical fail to another result, including `not_checked`. A race-day attempt is refused, audited with `before` `{result: "fail"}`, and leaves the fail in place. When an administrator does clear that fail, the audit row records `before` `{result: "fail"}` and the new result.

Backup files contain password hashes. Keep them private. An export is the tested restore path. It is not an offsite backup service.

## How a stud-set replacement stays atomic

1. Create a draft maintenance transaction. That write does not touch stock or baselines.
2. Commit re-checks, inside the write transaction, the active rule, the opened set of five, component IDs, readings required by that rule, measurements, and sign-offs. The kit row is updated only when that update changes exactly one opened set.
3. If validation fails, the transaction stays a draft and stock, baselines, installations, and kit state are unchanged.
4. If validation passes, the same SQLite transaction marks it committed, writes installations and removals, consumes the set, inserts the service baseline, and writes the audit row. Database triggers reject a baseline or a stock consumption unless that transaction is already committed. A failure rolls the whole unit back.
5. The previous component rows stay in the database. A replacement supersedes the old installation and records a removal. It does not delete history, and it does not edit the rule's interval.

## Remaining limitations

- Offline reading and writing are not implemented. There is no sync queue, conflict handling, or cross-device sync.
- There is no native iPhone app. The smoke page is not a phone workflow for race day.
- Nothing here is a verified service interval, torque spec, procedure, or replacement recommendation. Those fields stay empty until an administrator enters a source and revision.
- No historical maintenance is loaded. Recorded lap and engine-hour totals count only sessions saved in this database. Life before that is unknown.
- This is not a production deployment. Authentication is a local username and password, not an identity provider. Session tokens last seven days.
- The JSON restore path is tested for a full-table round trip and for rejected snapshots. Restore replaces the database, including audit history and sessions, then adds one restore audit row. It does not merge with rows that were added after the export. Copying the SQLite file is possible, but that file copy is not what the automated test covers. There is no offsite or scheduled backup.
- Audit rows are written in the same transaction as the change they record, including user creation, sign-in (success and failure), sign-out, and password changes. Failed sign-in attempts are not stored with the password. The in-memory sign-in limit resets when the process restarts. The log is not a complete workshop management system.
- The process binds to `127.0.0.1` unless `HOST` is set. A non-local `HOST` is refused on every startup while either default password still matches. Those passwords are DEV ONLY - not for real data or networks.
- A version 3 database migrates to version 4 in one transaction. If that migration fails, the file stays at version 3. There is no v2-to-v3 migration. Delete `data/maintenance.sqlite` to move off any older file.
- `archive/prototype/` is reference material. The API does not serve it.
- Concurrent edits are not covered by an automated race test. The commit path re-checks kit and component state inside the write transaction, and the database allows only one active component per position.
- Purchasing, supplier lead times, and event forecasting are not implemented. Reorder status is only a comparison with an administrator-entered threshold, and an unset threshold stays unknown.
- The stud transaction that is tested installs or replaces one wheel's five studs from a single opened set. Non-stud parts can now be consumed in that same transaction. The inventory spec's sealed-kit bag (one label, no per-stud ids) and serialized on-hand counted as units are not built. Master's stud rows are unchanged.
- Known gap: bulk fluid has no container tracking. A committed fill or top-up records the volume taken from the part's ledger. It does not record which container that volume came from, and it does not track sealed, opened, or empty container state. Partial volume is still consumed only inside a committed transaction.
- A completed or abandoned checklist run no longer blocks through its own items. A safety-critical fail on that close becomes one open critical defect per failed item, linked to the run, the item, and that item's component (null when the item has none, and not copied onto every part). The defect blocks readiness until it is resolved through the normal defect flow. Closing the run does not clear it. A non-critical fail does not open a critical defect. Non-critical pending and not-checked warnings apply only to the active run.
- Completing a checklist run is refused while a safety-critical item is pending or not checked. The alternative, completing the run and leaving the car blocked by those items, is not what this build does.
- `GET /api/cars/:id/component-status` lists active installations and their installed sets. It does not list a part that was only topped up, and it does not invent a component for a rule that has nothing installed. Checklist results on that view are matched by category on the active run, not by a recorded component id.
- No numeric service interval is seeded for brakes, fluids, tires, suspension, or the engine and drivetrain. A proposed rule is not an approved interval.
- Timestamps on sessions use server time. Work transactions require an explicit `performedAt`.
- The software does not certify that the vehicle is safe to race.
