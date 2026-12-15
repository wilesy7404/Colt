# Component tree

Status: the running schema is version 10 (`SCHEMA_VERSION` in `src/db.ts`). Version 7 is the inventory ledger. Version 8 is checklist closeout, fluid top-ups, and safety-check defects. Version 9 is the component tree. Version 10 adds wear readings, limits, and thresholds. `POST /api/cars/:id/components/:nodeId/wear-type` is administrator-only. A version 8 or version 9 file stays where it is until `npm run migrate`. Stop the server before migrating. Version 2 through 7 files still auto-upgrade to version 8 on start, and the real file's version is unconfirmed, so run the dry-run first. WAL side files (`-wal`/`-shm`) may change even on a read-only open, so judge unchanged by the main file and by its logical content. The seeded `engine.oil` node has `category_id` `engine-oil` when that category row exists.

The car is a 2003 Nissan 350Z. A later 3D view can tap a system and expand it. This document is the data and API contract for that tree. It does not choose a renderer, mesh, or coordinate. The software still does not certify the car.

## What already exists

These stay separate, as in `PROJECT_HANDOFF.md` and the inventory spec:

| Record | Table | Meaning |
| --- | --- | --- |
| Catalog item | `parts` | The kind of part. A part number is not a physical unit and not a kit. |
| Physical instance | `components` | One physical component. `kit_id` is immutable. |
| Sealed stud bag | `kits` | One labeled set. `sealed_set_size` is 5. Status moves `sealed` → `consumed` or `scrapped`. |
| Serialized unit or future container | `stock_units` | One id. Serialized units are implemented. Bulk containers are not. |
| On-car history | `installations`, `removals` | Append-oriented history. One active installation per `(vehicle_id, position)`. |
| Ledger | `stock_movements` | Append-only quantities. On-hand is the sum. A `consume` requires a committed maintenance transaction. |
| Install or removal event | `stock_events` | Append-only. Not a second ledger. |
| Job | `maintenance_transactions` | `draft` does not consume stock or write a service baseline. `committed` is immutable. |
| Top-up | `top_ups` | Bulk volume. Not an installation. Does not move a baseline. |
| Defect | `defects` | Not deleted. `reported_by_user_id` is null only when `system_generated` is 1, and then only then. |
| Checklist | `checklist_template_items`, `checklist_run_items` | Optional `category_id` and `component_id`. |
| Audit | `audit_records` | Append-only. Migration actions store a null actor and `systemGenerated: true` in the JSON, as version 8 does for an abandoned duplicate run. |

`components` is the physical-instance table. The tree must not reuse that name. This design calls a tree row a **node** (`vehicle_nodes`).

Flat keys today are `component_categories.id` from `src/category-seed.ts`: `brake-pads`, `brake-rotors`, `brake-fluid`, `engine-oil`, `transmission-fluid`, `differential-oil`, `coolant`, `tires`, `suspension`, `engine-drivetrain`. Groups are `brakes`, `fluids`, `tires`, `suspension`, `engine_drivetrain`. `filter` and `spare` exist only as allowed tracking classes. They are not seeded rows. Wheel studs are not a category. They are a `sealed_stud_set` part and a `kits` row, assessed per corner `LF`, `RF`, `LR`, `RR`.

`src/stud-rules.ts` treats a rule as a sealed stud set when `rule_kind` is `sealed_stud_set`, or when the linked part's `kit_kind` is not `none`. A missing part is treated as a stud rule. Triggers `components_reject_stud_pieces`, `components_match_kit`, and `components_require_kit_for_sealed_parts` refuse per-stud rows and mixed sets. Positions matching `LF-n` (and the other corners) are stud slots and are rejected on non-stud work.

Readiness stays on `assessVehicle` and `worstStatus` in `src/status.ts` (`failed_inspection` > `overdue` > `due` > `unknown` > `approaching` > `not_due`). Unknown is not healthy. `GET /api/cars/:id/component-status` is a flat corner view of active installations and installed sets. The tree does not replace that calculation.

## Version 9 is the component tree

The component-tree schema is version 9, the same version named in section 4. Container tracking is not that schema and does not take a schema number. The closest container facts are:

- `docs/specs/inventory.md` §5.3 and §8: one bulk container is one stock unit, states `sealed`, `opened`, `empty`, and a receive creates one sealed container. Capacity may be null. Null is unknown, not a fill volume.
- `stock_units` has allowed those states since version 7.
- The service does not use them for fluid. `receiveSerializedUnit` inserts only `tracking_class = 'serialized'`. A bulk top-up rejects a component id (`src/component-work.ts`). README states the gap: a committed fill records volume on the part ledger and does not record which container it came from.

**Assumption, corrected against master.** Before the component-tree schema, `SCHEMA_VERSION` was `'8'`. The container behavior above is still unimplemented in the service. It does not take a schema number. The component-tree migration is version **9**. It leaves container links null.

## 1. Schema

**Recommendation: an adjacency list only.** `parent_id` is the source of truth. Subtree and cycle checks use a recursive walk. That walk already rejects a cycle under Node's `node:sqlite`.

| Option | Fit |
| --- | --- |
| Adjacency list (`parent_id`) | One car, a few hundred nodes. Re-parent is one column change plus an audit row. Cycle and depth are a walk in the same transaction. |
| Closure table | Fast subtree reads. Re-parent rewrites every ancestor row of the subtree and can drift from `parent_id`. |
| Both | Adjacency stays authoritative and the closure table is a cache rebuilt in the same transaction. More machinery than this ledger needs. |

A closure table can be added later as a cache. It must not become a second parent.

`vehicle_nodes`:

| Column | Rule |
| --- | --- |
| `id` | Stable text id. Immutable. Never a catalog number. |
| `vehicle_id` | Required. Nodes belong to one car. The parent must be the same vehicle. |
| `parent_id` | Null only for a root. Same table. |
| `stable_key` | Required. Unique per vehicle. Immutable after insert (trigger on update). The name the 3D view taps. Independent of `display_name`. A pair uses two keys, `<key>.l` and `<key>.r`, lowercase. SAMPLE only: `SAMPLE-single-item.l` and `SAMPLE-single-item.r`. Those keys are not in the migration map. |
| `kind` | Required on insert. Exactly one of `system`, `assembly`, `slot`, `fluid`, `hub`, `brake`, `sealed_stud_set`, `other`. Set when the node is created. An administrator may later set `other`, or any other value in that list, through `POST /api/cars/:id/components/:nodeId/kind`. |
| `position` | Null, or one of `LF`, `RF`, `LR`, `RR`, `L`, `R`. Not a stud index. `LF-1` style slots stay on installation history and are not nodes. |
| `display_name` | Editable label. Admin only. Audited. |
| `category_id` | Optional link to today's `component_categories` row. |
| `catalog_node_id` | Optional. The OEM catalog row this car's node refers to. Null on a part the catalog does not have. |
| `fitment` | `oem_fitted`, `replaced`, `added`, `removed`, `not_fitted`, or `unknown`. Default `unknown`. Section 8. |
| `wear_type` | `measured`, `mileage`, `inspection`, or `unset`. Default `unset`. Administrator only. Section 13. |
| `replaced_by_node_id` | Required when `fitment` is `replaced`. The node now on the car. |
| `retired_at` | Null while the node is live. |
| `created_at` | Server time. |
| Identity revisions | Section 7. Brand, part number, and OEM number are append-only. A stored OEM number has a source. |
| Tag | Not a column on the node. Section 9. A tag points at a physical component, kit, or stock unit. |

There is no status column and no installed-part column. Both are read from existing rows so they cannot drift. `fitment` is stored. Tag counts sit beside the rollup and are not an input to it (section 10).

`position` is enforced by a table CHECK, and the service repeats it before the write:

```sql
CHECK (position IS NULL OR position IN ('LF', 'RF', 'LR', 'RR', 'L', 'R'))
```

`kind` is required. A NULL kind fails this CHECK. In SQLite a CHECK that evaluates to NULL passes, so the kind list uses `IS NOT NULL` rather than a comparison that can be unknown:

```sql
CHECK (
  kind IS NOT NULL
  AND kind IN (
    'system', 'assembly', 'slot', 'fluid', 'hub', 'brake', 'sealed_stud_set', 'other'
  )
)
```

`kind` drives the corner rule. `hub`, `sealed_stud_set`, and `brake` require a corner code. `position IN (...)` is NULL when `position` is NULL, and that NULL would pass the CHECK, so the corner code is also required to be not null:

```sql
CHECK (
  kind NOT IN ('hub', 'sealed_stud_set', 'brake')
  OR (position IS NOT NULL AND position IN ('LF', 'RF', 'LR', 'RR'))
)
```

A key suffix is also a table CHECK. `substr(stable_key, -2)` is case-sensitive. SQLite `LIKE` is case-insensitive for ASCII, so this does not use `LIKE`. `GLOB '*.l'` is the case-exact alternative; the CHECK uses `substr`. `IS` and `IS NOT` are NULL-safe. `position = 'L'` is NULL when `position` is NULL, and a NULL CHECK passes, so a `.l` key with a NULL position would slip through. `position IS 'L'` is false in that case.

```sql
CHECK (substr(stable_key, -2) != '.l' OR position IS 'L')
CHECK (substr(stable_key, -2) != '.r' OR position IS 'R')
CHECK (position IS NOT 'L' OR substr(stable_key, -2) = '.l')
CHECK (position IS NOT 'R' OR substr(stable_key, -2) = '.r')
```

A key ending in `.l` requires position `L`. A key ending in `.r` requires position `R`. Position `L` or `R` is allowed only on the matching suffix. The service repeats these CHECKs before the write and returns 400. A kind change that would fail a CHECK is refused with 400, and it writes nothing. The same route is refused with 409, and writes nothing, when the node has an active installation or an installed kit. That 409 check and the kind write run inside one `BEGIN IMMEDIATE` transaction (`withTransaction`, `src/db.ts:1918-1919`). That refusal writes no `vehicle_node_events` row and no success audit. Measurement limits, readings, and series do not depend on `kind`. When the change is allowed, the route writes a `kind` event on `vehicle_node_events` (before, after, the signed-in administrator, server time) and an audit row `vehicle_node_kind_changed` with before and after. A race-day attempt is `vehicle_node_kind_rejected`, an audited 403, entity `params.nodeId`. Both actions are in the section 14 access table.

**Test plan.** A hub, brake, or `sealed_stud_set` node with NULL `position` is rejected. A `stable_key` ending in `.l` or `.r` with NULL `position` is rejected. Each case fails the CHECK and is also a service 400. The parity test runs both layers against a fresh database and against a database migrated to version 9.

**Cycle and depth.** The service rejects a cycle, a cross-vehicle parent, and a too-deep subtree before it writes, and returns a 409. A `BEFORE INSERT` and `BEFORE UPDATE OF parent_id` trigger repeats the walk and aborts the statement. The client is not part of the check. Depth counts the moved node and its descendants, not only the node itself. **Recommended cap: 8.** `Suspension > LF > coilover > spring` is depth 4. The cap is a guard against a bad parent, not a claim about the car. Confirm the number before implementation.

**Re-parent.** Admin only, inside one transaction: cycle check, depth check, same vehicle, new parent is not retired, then update `parent_id`, then one `audit_records` row with the old and new parent. Re-parent does not move `installations.position`, does not write a stock movement, and does not write a service baseline.

**Retire.** Set `retired_at` once. A second write is refused (`BEFORE UPDATE OF retired_at` when the old value is not null). The row stays. The stable key is not reused. Hard-delete is refused by trigger, matching `components_no_delete`. Refuse retire while a child is still live, an active installation points at the node, or section 2's open-defect rule fails. Retired nodes stay on the history endpoints. They leave the default rollup only when they have no open defect and no failed or unfinished safety item. `vehicle_id` is immutable. `parent_id` must be the same vehicle and must not be a retired node. `CHECK (parent_id IS NULL OR parent_id != id)`. Depth counts the moved subtree and the walk stops at the cap. Re-parent runs inside `withTransaction`, which is `BEGIN IMMEDIATE` (`src/db.ts:1889-1890`). Restore checks cycles and depth in application code after the load, because `dropTriggers` runs before the inserts (`src/backup.ts:148-152`). Details are in section 14.

## 2. Links and rollup

A node points at existing rows. It does not copy them.

| Attachment | How |
| --- | --- |
| Checklist template item and run item | Add nullable `vehicle_node_id`. Keep `category_id` and `component_id`. Starting a run copies the node id the way it already copies `component_id`. |
| Defect | Add nullable `vehicle_node_id`. Keep `component_id` and `category_id`. Checklist close still opens one `critical` defect per failed or unfinished safety item, with `system_generated` 1 and a null reporter. The closer stays on the checklist event and the audit row. The defect is not copied onto every child. |
| Inspection | Add nullable `vehicle_node_id`. Existing `component_id` and `kit_id` stay. |
| Serialized install | The active `installations` row for that node. The component id and `physical_mark` are the instance and the mark. Empty mark means the serial is unknown. |
| Sealed stud kit | One node per hub, `kind = sealed_stud_set`, position one corner. The active installation's `kit_id` is the set. Five studs are not five nodes. `components_reject_stud_pieces` stays. A broken stud still replaces that hub's whole set through the existing stud transaction. |
| Bulk fluid | The node `kind` is `fluid` and `category_id` names the fluid category. Volume history is `top_ups` plus the part ledger. Container id stays null until the container step exists, then it is `stock_units.id`. A top-up still does not take a component id and still does not move a baseline. |
| Counted part | Install and removal rows when the job recorded a component id. A counted consume with no component id has no serial. The history shows the part and the quantity from the committed transaction. It does not invent a component id. |

`GET /api/cars/:id/component-status` stays the flat corner view. Its status words and `blocksReadiness` flag do not change. The tree adds `nodeId` on an entry when the installation has one.

**Rollup is computed on read.** Nothing is cached, so nothing is invalidated. The tree is small. A later cache must be deleted for the node and its ancestors inside the same transaction as the defect, checklist, inspection, or commit that changed an input. A missing cache row is recomputed. The stored value is one of the four words below. There is no boolean healthy flag.

Own status is the worst linked fact. Rollup is the worst of the node's own status and the rollup of each counted child. The order matches `worstStatus` in `src/status.ts:104-116`, where `unknown` (rank 3) outranks `approaching` (rank 2):

`needs_action` > `no_data` > `watch` > `ok`

`failed_inspection`, `overdue`, and `due` map to `needs_action`. `unknown` maps to `no_data`. `approaching` maps to `watch`. A `not_due` result on an active rule can make the node `ok` only when `wear_type` is not `measured`. On a measured node that rule word is one input. It cannot make the node `ok` by itself. The wear readout in section 13 also has to be `ok`. `no_data` is never shown as `ok`. A parent with any counted `no_data` child is at least `no_data`, even when another child is only `watch`. This design proposes no spec values and no intervals. Specs and intervals stay empty until they are collected with Colton in a later session. Tests use clearly labeled `SAMPLE` values only.

For `wear_type` `unset`, `mileage`, or `inspection`, the wear readout is never `ok`. The node's overall status can be `ok` only from an approved, active maintenance rule whose interval result is `not_due`, which is how `assessVehicle` already treats an active rule. With no linked rule, the node is `no_data`. The payload copies `reasons` and `label` from the assessment item. An unapproved rule uses the same text as `src/assessment.ts:84-94`: reason "This rule is not approved. Proposed and other unapproved rules are unknown, not healthy.", and label `PROPOSED — not an approved interval` or `ILLUSTRATIVE DRAFT — not an approved interval`. A passing inspection does not by itself make the node `ok`.

A `measured` node's wear readout comes from its readings (section 13). When a rule is also linked, the node's overall status is the worst of that wear readout and the rule word. The wear readout is `ok` only when all of these hold: `new_value` and `min_usable_value` are set, the part's red and amber thresholds are set, a day max age is set, at least two fresh readings exist (not superseded, not stale, odometer span greater than 0), and there is no breach. Missing or stale wear is never `ok`. A breach is `needs_action` even when the reading is also stale.

**Fitment and open defects.** A node is left out of the rollup and out of the tag and wear counts only when its fitment is `removed`, `replaced`, or `not_fitted`, or `retired_at` is set, **and** it has no open defect and no safety checklist item in `fail`, `pending`, or `not_checked` on an active run. Setting that fitment or retiring the node is refused with 409 while any of those are present. The refusal is audited and writes no change. If a defect or a failed safety item is recorded later, the node stays in the parent's worst-of walk until they are clear. `GET` still returns the node and its defects either way. A defect is never dropped by fitment. This matches the car lamp: `summarizeReadiness` already blocks on open critical defects and failed safety items (`src/status.ts:118-129`). Hiding those nodes would show a healthier tree than the car.

Recommended map from today's records. This map is a decision until it is confirmed:

| Today's fact | Node word |
| --- | --- |
| `failed_inspection`, `due`, `overdue` | `needs_action` |
| Open defect `critical` or `safety_critical` | `needs_action` |
| Active-run safety item `fail`, `pending`, or `not_checked` | `needs_action` |
| `approaching` | `watch` |
| Open defect `needs_review` | `watch` |
| Active-run non-safety item `pending` or `not_checked` | `watch` |
| `unknown`, no installation, no required inspection, life not stated, rule not `active` | `no_data` |

A stud corner with no set stays `no_data`, which is how a missing set is already unknown rather than healthy. Car readiness is still the assessment object. Rollup `ok` is not a ready lamp and not a certification.

## 3. Per-node history

History is the existing append-only rows, filtered by `vehicle_node_id` or by the component, kit, or part already linked to the node. The tree does not copy the ledger into a second history table.

The read model unions, in time order, ordered by each row's own sequence column when it has one (`event_seq` on `vehicle_node_events`) and otherwise by its stored timestamp:

- `installations` and `removals` (dates already on those rows)
- `inspections`
- `top_ups` for a fluid node
- the `maintenance_transactions` row that committed them
- `stock_events` and `stock_movements` for that transaction, kit, or stock unit
- `measurement_readings`, including superseded rows, marked so a chart can keep them
- `node_identity_revisions`
- `tag_events`
- `defects`, open and resolved
- `vehicle_node_events` for create, re-parent, fitment, retire, `wear_type`, and `kind`

Triggers already block delete on those tables, and block update on `stock_movements`, `stock_events`, `top_ups`, and `audit_records`. Installation status may still move from `active` to `superseded` inside a commit. That update stays. Node create, rename, re-parent, and retire write `audit_records` only.

A service baseline is still inserted only for a committed, validated replacement or initial installation, under `baselines_require_committed`. A draft, an abort, a failed check, an inspection, a session, a top-up, and any node edit leave stock and baselines as they were. `consume_requires_committed` stays. Incomplete work does not consume stock.

A migration or other system action stores `actor_user_id` null. Domain rows that already have the pair of checks (`defects`, `checklist_run_events`) keep them: a system row has `system_generated` 1 and a null user, and a human row has the signed-in user and `system_generated` 0. The API keeps showing a null reporter as `system`. A system action is never stored as a real user id.

## 4. Migration path

The running schema is version 9 (`src/db.ts`). The tree upgrade is version 9. It accepts a version 8 file only through `npm run migrate`, after a backup copy. Stop the server before migrating. Startup does not apply version 9. Version 2 through 7 files still auto-upgrade to version 8 on start, and the real file's version is unconfirmed, so run `npm run migrate -- --dry-run` first. WAL side files (`-wal`/`-shm`) may change even on a read-only open, so judge unchanged by the main file and by its logical content. Container tracking is not given a schema number on this design.

One `withTransaction`, same shape as the version 7 upgrade (`upgradeFrom7` in `src/db.ts`). `schema_meta.schema_version` and `PRAGMA user_version` change together at the end, in `finishMigration`. A `failAt` injection throws before that write. SQLite rolls the transaction back. Tests assert the prior version, the absent new table, and unchanged prior rows, then migrate successfully. An unknown version is refused.

Parity: the existing `assertMigratedMatchesFresh` comparison of table, trigger, and index SQL against a fresh database, plus `integrity_check` and `foreign_key_check`. Also assert every pre-migration primary key is still present and that existing column values are unchanged.

No data loss means those rows stay. The upgrade does not rerun the version 7 `LF-1`…`LF-5` collapse. It does not invent intervals, dates, quantities, or part numbers.

The version 9 seed is the section 13 tree, including the other side of every L row (`RF` and `RR`), one copy per vehicle. `fitment` is `unknown`. `wear_type` is `unset`. No OEM number, brand, limit, or threshold is inserted. Category rows such as `brake-pads` and `engine-oil` stay category rows. They are not tree nodes. The seeded `engine.oil` node has `category_id` `engine-oil` when that category row is present.

**Install position to node.** Every position string used by master's tests and seeds is listed. A string that is not in this table aborts the upgrade. The column is not left null.

| Position | Node | Where master uses it |
| --- | --- | --- |
| `LF` | `front-hub.lf.stud-set` | Stud install and baseline. `test/transactions.test.ts`, `test/migration.test.ts` (`position = 'LF'`), `src/maintenance.ts` wheel `LF`. |
| `RF` | `front-hub.rf.stud-set` | `test/backup.test.ts` baseline `position: 'RF'`. Corner constant `RF`. |
| `LR` | `rear-hub.lr.stud-set` | Corner constant `LR` in `src/assessment.ts` and `src/maintenance.ts`. |
| `RR` | `rear-hub.rr.stud-set` | Corner constant `RR`. |
| `LF-pads` | `front-brakes.lf.pads` | `test/car.test.ts`, `test/component-status.test.ts`, `test/lifecycle.test.ts`, `test/catalog-approval.test.ts`, `test/checklist-close-defects.test.ts`. |
| `RF-pads` | `front-brakes.rf.pads` | `test/car.test.ts` (`position: 'RF-pads'`). |
| `engine` | `engine.oil` | Only when the part's category is `engine-oil`. Oil service and top-up in `test/lifecycle.test.ts`, `test/component-status.test.ts`, `test/backup.test.ts`, `test/catalog-approval.test.ts`. Any other category at position `engine` aborts. |
`installations.position` is free text today, with one active row per `(vehicle_id, position)` (`src/schema.sql:303` and the unique index at `src/schema.sql:319-320`). The rows in the table above are the only corner strings the migration map ships. Every other node, including a corner-positioned node that is not a hub, brake, or stud set, uses its `stable_key` as `installations.position`. `front-suspension.lf.coilover` is one of those. Its node position is `LF`, and its install string is `front-suspension.lf.coilover`, so it does not collide with the stud set at `LF`. The same rule covers `SAMPLE-single-item.l`: the install string is that stable key, not `L`.

Those SAMPLE pair rows are not in the migration map. They are not loaded. Later, an administrator creates `SAMPLE-single-item.l` and `SAMPLE-single-item.r`. The original `SAMPLE-single-item` is retired, or kept as their parent assembly. History stays on the original node. That is the generic step from one seeded node to a pair. It names no real part.

`LF-1` through `LF-5`, and the same slots on `RF`, `LR`, and `RR`, are the pre-version-7 stud pieces (`src/db.ts` matches `L[FR]-[1-5]` and `R[FR]-[1-5]`). They are not nodes. Version 9 aborts only when an **active** installation still uses one of those slots. A historical row stays. Its `vehicle_node_id` is null and `legacy_position` is 1. That flag is the record that the position was seen and left unlinked. It is not a silent null.

A dry run, before the upgrade writes, lists every distinct `installations.position` that is not in the table. It also lists section 13 slots that have no matching position string in the database. Master never stores rear pads, rotors, or calipers. The report names `LR-pads`, `RR-pads`, `LF-rotors`, `RF-rotors`, `LR-rotors`, `RR-rotors`, and `LF-caliper`, `RF-caliper`, `LR-caliper`, `RR-caliper`, with a count of zero when they are absent. An active install on any string that is not in the table aborts. A historical row that is not a legacy stud slot and is not in the table also stays, with `legacy_position` 1, and the dry run names it.

Columns added, all nullable except the flag: `installations.vehicle_node_id` and `installations.legacy_position` (`INTEGER NOT NULL DEFAULT 0`), and `vehicle_node_id` on `removals`, `inspections`, `defects`, `checklist_template_items`, `checklist_run_items`, `top_ups`, and `stock_events`. New tables: `catalog_nodes`, `vehicle_nodes`, `node_identity_revisions`, `vehicle_node_events`, `tags`, `tag_events`, `tag_counters`, `measurement_readings`, `measurement_limits`, `measurement_thresholds`. `installations` is rebuilt, the same way version 8 rebuilds a table, so `legacy_position` is in the table SQL and not only an `ALTER`. The parity check (`assertMigratedMatchesFresh`, `test/migration.test.ts:437-443`) includes that column on both a fresh database and an upgraded one, and it checks that a historical stud slot is `legacy_position` 1 while every other installation is 0. Every new trigger name is added to `TRIGGER_NAMES` (`src/db.ts:11-55`) so `dropTriggers` (`src/db.ts:1905-1908`) and restore drop them.

Backfill sets `vehicle_node_id` only from an explicit position map (section 14). It does not `UPDATE` `maintenance_transactions.status`. `transactions_committed_immutable` is `BEFORE UPDATE OF status` (`src/triggers.sql:172-178`), so a write to another table does not fire it. A rebuild that copies `maintenance_transactions` drops that trigger first, the way version 8 does (`src/db.ts:581-583`), copies each row with the same status, then recreates the trigger.

The position map is data in the migration, not a guess. An active installation whose position is not in the map aborts the upgrade. A historical legacy stud slot is the only row that keeps `vehicle_node_id` null, and it is marked `legacy_position` 1. Rebuild the altered tables so a fresh database and an upgraded one match in `sqlite_master`, which is what `assertMigratedMatchesFresh` compares (`test/migration.test.ts:437-443`).

Forced failure: copy the database file, throw from `failAt` inside the one transaction, and assert the file bytes equal the copy. Today's tests check version and rows (`test/migration.test.ts:547-550`), not bytes. The new test uses a rollback journal, not WAL (`openDatabase` sets WAL only for a normal file, `src/db.ts:63-65`). `openUnmigrated` does not. After the failed run the prior version is intact, then a clean migrate reaches version 9.

The four stud-set nodes are the hub children in section 13 (`front-hub.lf.stud-set` and the other three corners). They are not a separate `wheel-studs` root. No per-stud child is inserted. A kit is attached only when an active installation at that corner already has a `kit_id`.

Version 9 sets `kind` from the section 13 seed list. It does not read display names. `front-hub.lf`, `front-hub.rf`, `rear-hub.lr`, and `rear-hub.rr` are `hub`. Each `front-brakes` and `rear-brakes` corner node, and its rotor, pads, and caliper children, is `brake`. Each stud-set node is `sealed_stud_set`. Every other row in that seed list keeps the kind written on that row (`system`, `assembly`, `slot`, or `fluid`). `other` is only for a later administrator create. A row that is not in the list, or that would fail a position CHECK, rolls the migration back.

Version 9 does not append a `lug_nut_torque` revision and does not add `system_generated` to `spec_values`. The current row is the newest one, and master has no separate approval state that could keep a system-written row from becoming the live citation. Nothing else in this design writes a spec row without a person. The citation changes only through `POST /api/spec-values/:key/revisions`, which stores `created_by_user_id` (`src/provenance.ts:171-188`).

The sample tree in section 6 is not inserted by the migration. Category nodes created here get `fitment = unknown`. The upgrade does not mark them `oem_fitted`. It does not read `data/local/`.

## 5. API

Reads require a signed-in user, same as component-status. Writes that change the tree require `role = administrator`, checked on the server before the body is applied. A race-day call is an audited 403 and writes no node. That matches the crew refusals that are audited before body validation.

| Method | Path | Who |
| --- | --- | --- |
| `GET` | `/api/cars/:id/components?depth=` | Any signed-in user. `depth` defaults to 1. Larger than the cap is a 400. Retired nodes are omitted unless `includeRetired=1`. Each node includes own status, rollup, and the installed part, component, kit, or stock unit when one exists. `taggedCount` and `untaggedCount` are not in this payload; they come with tags. |
| `GET` | `/api/cars/:id/components/:nodeId` | The node, its rollup, and its children. |
| `GET` | `/api/cars/:id/components/:nodeId/history` | The union in section 3. |
| `GET` | `/api/defects?vehicleNodeId=` | Existing defect list, filtered. `GET` on the node returns the same rows. |
| `GET` | `/api/cars/:id/components/:nodeId/checklist-results` | Run items that name the node, newest first. |
| `POST` | `/api/cars/:id/components` | Admin. Create. Same `stable_key` and same payload returns the original row. A different payload for that key is a 409. |
| `POST` | `/api/cars/:id/components/:nodeId/reparent` | Admin. Body is the new parent id. |
| `POST` | `/api/cars/:id/components/:nodeId/retire` | Admin. |
| `GET` | `/api/tags/:tagId` | Any signed-in user. Lookup by the printed id. Unknown id is a 404. |
| `POST` | `/api/tags` | Admin. Server allocates the next id. The client does not choose it. |
| `POST` | `/api/tags/:tagId/assign` | Admin. First placement on one component, kit, or stock unit. |
| `POST` | `/api/tags/:tagId/move` | Admin. |
| `POST` | `/api/tags/:tagId/retire` | Admin. The id stays reserved. |
| `GET` | `/api/admin/tags/label-export.csv` | Admin. The Brady file in section 9. Role is checked before the file is built. |
| `POST` | `/api/cars/:id/components/:nodeId/identity` | Admin. Inserts one identity revision (section 7). |
| `POST` | `/api/cars/:id/components/:nodeId/fitment` | Admin. Sets fitment. `replaced` requires the successor id. |
| `POST` | `/api/cars/:id/components/:nodeId/kind` | Admin. Body is `{"kind": "..."}`. 400 when `kind` is not in the allowed list or the new kind would fail a CHECK. 403 for race-day, audited as `vehicle_node_kind_rejected`. 404 when an administrator names a node that does not exist. 409 when the node has an active installation or an installed kit. No write on 400, 403, or 409. |

The response includes the existing assessment readiness object and `certifiesSafety: false`.

Race-day users keep the actions they have now: sessions, inspections, defects, checklist results, and maintenance drafts, commits, and aborts. They can set `vehicleNodeId` on a defect or checklist result only when that node already exists on that car. They cannot send a parent. A maintenance commit sets `vehicle_node_id` on the server from the position and category already on the job. A client node id is accepted only when it is that same node. Otherwise the transaction stays a draft and stock is unchanged.

## 6. Sample tree

Every row below is an example for Colton to approve. The label on every row is `SAMPLE`. Nothing here is an installed part, a date, an interval, a torque, a real part number, or a history line. This tree is not inserted by the migration. It does not say the car has coilovers, a particular spring, or the electrical and body layout below. Those branches exist so the nesting shape can be approved or crossed out. Section 8 is a separate fictional build that exercises fitment. It is not this car.

Existing category keys are marked so a reviewer can see which sample rows match section 4.

| Id | Parent | Stable key | Kind | Position | Display name |
| --- | --- | --- | --- | --- | --- |
| `SAMPLE-brakes` | | `brakes` | system | | Brakes |
| `SAMPLE-brake-pads` | `SAMPLE-brakes` | `brake-pads` | assembly | | Brake pads |
| `SAMPLE-brake-rotors` | `SAMPLE-brakes` | `brake-rotors` | assembly | | Brake rotors |
| `SAMPLE-pads-lf` | `SAMPLE-brake-pads` | `brake-pads.lf` | slot | LF | LF pads |
| `SAMPLE-rotors-lf` | `SAMPLE-brake-rotors` | `brake-rotors.lf` | slot | LF | LF rotor |
| `SAMPLE-fluids` | | `fluids` | system | | Fluids |
| `SAMPLE-engine-oil` | `SAMPLE-fluids` | `engine-oil` | fluid | | Engine oil |
| `SAMPLE-transmission-fluid` | `SAMPLE-fluids` | `transmission-fluid` | fluid | | Transmission fluid |
| `SAMPLE-differential-oil` | `SAMPLE-fluids` | `differential-oil` | fluid | | Differential oil |
| `SAMPLE-coolant` | `SAMPLE-fluids` | `coolant` | fluid | | Coolant |
| `SAMPLE-brake-fluid` | `SAMPLE-brakes` | `brake-fluid` | fluid | | Brake fluid |
| `SAMPLE-tires` | | `tires` | system | | Tires |
| `SAMPLE-tires-lf` | `SAMPLE-tires` | `tires.lf` | slot | LF | LF tire |
| `SAMPLE-suspension` | | `suspension` | system | | Suspension |
| `SAMPLE-susp-lf` | `SAMPLE-suspension` | `suspension.lf` | assembly | LF | LF corner |
| `SAMPLE-coilover-lf` | `SAMPLE-susp-lf` | `suspension.lf.coilover` | assembly | LF | LF coilover |
| `SAMPLE-spring-lf` | `SAMPLE-coilover-lf` | `suspension.lf.coilover.spring` | slot | LF | LF spring |
| `SAMPLE-topmount-lf` | `SAMPLE-coilover-lf` | `suspension.lf.coilover.top-mount` | slot | LF | LF top mount |
| `SAMPLE-engine` | | `engine-drivetrain` | system | | Engine and drivetrain |
| `SAMPLE-wheel-studs` | | `wheel-studs` | system | | Wheel studs |
| `SAMPLE-studs-lf` | `SAMPLE-wheel-studs` | `lf-stud-set` | sealed_stud_set | LF | LF stud set |
| `SAMPLE-electrical` | | `electrical` | system | | Electrical |
| `SAMPLE-safety` | | `safety` | system | | Safety |
| `SAMPLE-body` | | `body` | system | | Body |

The other three corners repeat the LF rows with `RF`, `LR`, and `RR`. They are the same kind of sample. Electrical, safety, and body have no children in this draft. Adding a child is an approval, not a guess. Brake fluid sits under brakes in this early sketch because that is its `group_key` today. Section 13 is the owner’s serviceable tree and replaces that parent, along with the coilover-spring-top-mount shape and the separate wheel-stud root.

## 7. Identity, OEM numbers, and verification

OEM catalogs are three levels. They map onto node kinds:

| Catalog level | Node `kind` | Part number |
| --- | --- | --- |
| System | `system` | None. The service rejects an OEM number on a system. |
| Diagram group | `assembly` | None unless that group is sold as one assembly. |
| Component callout | `slot`, `fluid`, or `sealed_stud_set` | The OEM number, when a source is stored with it. |

`catalog_nodes` holds that structure. Rows are not per car. They have no VIN, no fitment, and no tag. A catalog row is not deleted and its number is not overwritten when this car uses a different part. `vehicle_nodes.catalog_node_id` points at it.

`parts.catalog_number` stays the team stock number. It is a different column from the OEM number.

Identity is append-only in `node_identity_revisions`. The current brand, part number, origin, and OEM number are the latest row for that attribute. A correction inserts a new row. `BEFORE UPDATE` and `BEFORE DELETE` on that table abort. The same transaction writes `audit_records` with the previous value and the new value. The old brand stays on the earlier row.

Attributes are separate. A brand can be verified while the model or part number is still unverified.

| Attribute | What it holds |
| --- | --- |
| `origin` | `oem`, `aftermarket`, `fabricated`, or null. Null means the origin is unknown. |
| `brand` | Aftermarket or fabricator brand. Null when unknown. |
| `part_number` | Model or part number for an aftermarket or fabricated part. Null when unknown. |
| `oem_part_number` | Catalog callout. Null until a source is stored with it. |

Verification is stored separately on `brand`, on `part_number`, and on `oem_part_number`:

`unknown` | `unverified` | `verified_by_catalog` | `verified_by_physical_part` | `verified_by_owner`

`unknown` stores a null value. `unverified` stores a value that nobody has confirmed. The three `verified_by_*` values require a non-null value. An optional `owner_note` can sit on any revision. The note is not a brand and not a part number. A sentence such as "probably brand X" stays in the note. The service does not copy it into `brand` or `part_number`, and it does not infer `origin`.

`users.role` is only `administrator` or `race_day` (`src/schema.sql:28`). There is no owner role. `verified_by_owner` is an administrator action. `recorded_by_user_id` is that administrator. `stated_owner_text` is the name they type. It is not a user id. `recorded_at` is server time. A client-supplied user id or timestamp is dropped.

Every `verified_*` state requires `recorded_by_user_id` and `recorded_at`. `verified_by_catalog` also requires `oem_source_catalog` and `oem_source_url`. A new value never keeps a previous `verified_*` state: if `value_text` differs from the previous revision of that attribute, verification is `unverified` or `unknown`. Allowed steps are `unknown` to `unverified` when a value is stored, and `unverified` to one `verified_*` state when the value is unchanged. Going from one `verified_*` state to another is a new revision with the same value. A file load cannot set any `verified_*` value (section 11). Revisions carry `seq` and are ordered by `seq`, not `created_at`. `actor_user_id` is nullable and `system_generated` is 0 or 1, with both CHECKs from `defects` (`src/schema.sql:492-493`). Update and delete are refused.

OEM number rule, on the revision row and again in the service before the write: a non-null `oem_part_number` requires `oem_source_catalog`, `oem_source_url`, and `oem_retrieved_at`, all non-blank. `oem_retrieved_at` is the server time of that save. The catalog's own edition date is a different fact and stays null until someone enters it. Placeholders only: number `SAMPLE-OEM-000`, catalog name `SAMPLE catalog`, URL `https://example.invalid/sample-catalog`.

`origin = aftermarket` does not require a brand or a part number. Either one may be unknown. `origin = oem` leaves brand and aftermarket part number null. `origin = fabricated` leaves the OEM number null.

## 8. Fitment on this car

`fitment` is per vehicle node. It is not a delete of the catalog.

| Value | Meaning |
| --- | --- |
| `oem_fitted` | That catalog callout is on the car as the OEM part. `origin` is `oem`. |
| `replaced` | The catalog callout stays. It is not the part on the car. `replaced_by_node_id` points at the successor. |
| `added` | On the car, and there is no catalog callout. `catalog_node_id` is null. |
| `removed` | It was on this car and is off now. The catalog row stays. |
| `not_fitted` | A catalog item this car's trim never had. `catalog_node_id` is set. |
| `unknown` | Fitment is not confirmed. This is the default. |

`removed` and `not_fitted` are different. Stripping a fitted interior is `removed`. A part the trim never included is `not_fitted`. Neither one deletes the catalog group.

**(a) Aftermarket in place of OEM.** The OEM vehicle node remains, with `fitment = replaced` and a link to the successor. The successor is its own node. A coilover that stands in for a strut and a spring is `added` (no single callout) and both OEM nodes point at it. A 1:1 bushing swap is the same shape: the OEM bushing node is `replaced`, and the aftermarket bushing is the successor. The catalog number on the OEM node is unchanged.

**(b) No OEM equivalent.** `fitment = added`, `catalog_node_id` null, no OEM node points at it. A SAMPLE added accessory is this case.

**(c) Removed or not fitted.** The group stays on the car's tree with that fitment. It is not a catalog delete.

**(d) Unknown brand, number, or origin.** `origin` null, `brand` null, `part_number` null, verification `unknown`, note optional. Pads known by color, or rotors whose OEM-versus-aftermarket origin is not confirmed, use the note. The value columns stay null.

**Rollup and counts.** Exclusion follows section 2. A removed, replaced, not-fitted, or retired node drops out of the walk only when it has no open defect and no unfinished or failed safety item. The payload still includes it and its defects. It is never `ok`. A parent does not become `ok` because a clean excluded child was omitted.

### Fictional SAMPLE build

This table is not the car. Every id starts with `SAMPLE`. Brands and numbers are placeholders. No VIN, no date, no torque. `verified_by_owner` names no person here; the server would store the signed-in user and server time.

| Node | Fitment | Origin | Brand | Brand check | Part number | Number check | Note |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `SAMPLE-strut-lf` | `replaced` → `SAMPLE-coilover-lf` | `oem` | | | OEM `SAMPLE-OEM-000` | `unverified` | Source `SAMPLE catalog`, `https://example.invalid/sample-catalog` |
| `SAMPLE-spring-lf` | `replaced` → `SAMPLE-coilover-lf` | `oem` | | | OEM `SAMPLE-OEM-001` | `unverified` | Same source |
| `SAMPLE-coilover-lf` | `added` | `aftermarket` | `SAMPLE-BRAND` | `verified_by_owner` | | `unknown` | Successor of the strut and the spring |
| `SAMPLE-bush-oem` | `replaced` → `SAMPLE-bush-am` | `oem` | | | OEM `SAMPLE-OEM-002` | `unverified` | Same source |
| `SAMPLE-bush-am` | on the car; fitment word open | `aftermarket` | `SAMPLE-BRAND-B` | `verified_by_catalog` | `SAMPLE-PN-000` | `unverified` | Brand checked, number not. OEM node stays `replaced` |
| `SAMPLE-added-accessory` | `added` | `aftermarket` | `SAMPLE-BRAND-C` | `unverified` | | `unknown` | No catalog node |
| `SAMPLE-interior` | `removed` | | | | | | Group stays. Excluded. Not `ok` |
| `SAMPLE-floor-mats` | `not_fitted` | | | | | | Catalog item, never on this car. Excluded. Not `ok` |
| `SAMPLE-pads-lf` | `unknown` | null | null | `unknown` | null | `unknown` | `SAMPLE: color only, yellow` |
| `SAMPLE-rotors-lf` | `unknown` | null | null | `unknown` | null | `unknown` | `SAMPLE: OEM or aftermarket not confirmed` |
| `SAMPLE-guess-brand` | `unknown` | null | null | `unknown` | null | `unknown` | `SAMPLE: probably brand X` |

Brand correction on `SAMPLE-coilover-lf`, both rows kept:

| Order | Attribute | Value | Verification |
| --- | --- | --- | --- |
| 1 | `brand` | `SAMPLE-BRAND-OLD` | `unverified` |
| 2 | `brand` | `SAMPLE-BRAND` | `verified_by_owner` |

The second row does not erase the first. Who and when on row 2 are the session user and server time, not fields in this file.

The bushing successor is on the car and is not `oem_fitted`. Its OEM partner carries `replaced`. Case (b) is a SAMPLE added accessory: `added`, and no `replaced` link. Open question: whether a 1:1 successor should use a fitment word of its own. This sample leaves that cell as "successor, on the car".

## 9. Tag IDs

A tag is our id, printed as a code on a Brady M211. The QR payload is that id and nothing else. No URL, because hosting is not chosen. The symbology is chosen in the Brady template. The payload is the same ASCII id either way.

**Format.** `DM-` plus six digits, for example `DM-000123`. SQLite has no regex in CHECK constraints here, so the check is `id GLOB 'DM-[0-9][0-9][0-9][0-9][0-9][0-9]' AND length(id) = 9`. `DM-000000` is never issued. **No check digit.** A scan is the lookup, and an unknown id is a 404.

`tag_counters` is one row. `next_value` only increases. `DELETE` on that table is refused. Allocate and insert happen in one transaction. A rollback returns the counter. A committed id is never issued again. Restore loads tags while triggers are dropped (`src/backup.ts:148`). The counter never decreases. After the load the stored value is the maximum of the counter already on that machine, the counter stored in the backup, and one past the highest tag id in the backup. Tagging stays blocked after every restore, and on a brand-new database before the first tag is issued, until an administrator confirms the last printed number or confirms that none have been printed. That step is audited. Only then may allocate resume.

`tags`: `id`, current subject (`component_id`, `kit_id`, or `stock_unit_id`, at most one), `retired_at`, `label_exported_at`. Unassigned tags have all three subjects null. Delete is refused. `id` cannot change.

One active tag per physical subject, in the database:

```sql
CREATE UNIQUE INDEX idx_tags_one_active_component
ON tags(component_id) WHERE component_id IS NOT NULL AND retired_at IS NULL;
```

The same partial unique index for `kit_id` and for `stock_unit_id`. A sealed stud bag is one kit, so one tag, not five. A move onto a subject that already has an active tag is a 409. The service does not retire the old tag by itself.

`tag_events` is append-only: `assigned`, `moved`, `retired`. No update and no delete. `actor_user_id` is nullable and `system_generated` uses both CHECKs from `src/schema.sql:492-493`. `assigned` has one destination and no source. `moved` has a source and a different destination. `retired` has a source and no destination. `retired_at` is write-once. Retire is irreversible.

One replace transaction, `BEGIN IMMEDIATE`: retire the tag on the subject and assign a different unassigned tag to that same subject. Both writes commit or neither does. Disposition on the removal (`src/schema.sql` allows `reused`, `failed`, `scrapped`, `inspected`, `retained_as_evidence`, `unknown`): `reused`, `inspected`, `failed`, `unknown`, and `retained_as_evidence` leave the tag on that component or kit. `scrapped` retires the tag in the same commit. The tag row is not deleted.

**Brady CSV.** Generated from the database. It is not a file in git. Columns: `tag_id` (QR payload and the human line), `human_text` (the same id), `caption` (the node's display name, which may be blank). Default filter: `retired_at` is null and `label_exported_at` is null. `?reprint=1` includes tags already exported. Retired tags are omitted. Writing `label_exported_at` is an audit on the tag, not a fourth event kind. The admin confirms the export before that timestamp is set, so a failed download does not skip the tag next time.

Untagged is a normal state. It is not `needs_action`, `watch`, `no_data`, or `ok`. It does not change readiness. Doc placeholders use `SAMPLE-DM-000001`, which fails the production pattern, so a sample id cannot be loaded as a printed tag.

Assign, move, retire, and the CSV are administrator actions. A race-day user may `GET /api/tags/:tagId`. Whether race-day may assign a pre-printed tag during a job is open.

## 10. Counts beside the rollup

Each node will return `taggedCount` and `untaggedCount`, computed on read, same as status, once tags exist. This schema does not return those counts yet.

The count is over physical subjects installed on live nodes in the subtree: `components`, sealed `kits`, and `stock_units`. A node with no physical subject is neither tagged nor untagged. Tagged means an active tag (`retired_at` null). Untagged means a subject with no active tag.

Fitment `removed`, `not_fitted`, and `replaced` is skipped, same as the status walk. A parent sum adds its own subject, if it has one, to the children's counts. The sum is not a status. A system can be `ok` with many untagged parts, or `needs_action` with every part tagged.

Status rollup uses section 2: `needs_action` > `no_data` > `watch` > `ok`. `no_data` is never shown as `ok`. Tag counts do not change that word.

## 11. What is committed, and the local build file

No catalog numbers are committed by this design. A catalog file, if one is added later, has no VIN, no tag id, no fitment, and no statement that a number is on this car. Research notes that already cite a published number with a source stay research. They are not seeds.

The database holds this car. `*.sqlite*` is already gitignored. Also never committed, in seeds, fixtures, tests, or docs:

- VIN, trim, and build month, once the owner enters them
- Tag assignments and printed `DM-` ids
- Installations, removals, defects, sessions, and other history of the real car
- `verified_by_physical_part` and `verified_by_owner` results for the real car
- The brand and part number actually fitted

`docs/specs/inventory.md` already says the VIN is UNKNOWN. The `vehicles` table has year, make, and model, and no VIN column. Do not invent a VIN, a trim, or a build month. Catalog mapping depends on those three, and they are pending (open questions).

**Generic SAMPLE build.** The only build in git is section 8. Every row is `SAMPLE`. Fixtures and tests, when they are written, use those placeholders and `https://example.invalid/sample-catalog`. A fixture tag id uses the `SAMPLE-DM-` prefix.

**Local build.** The real sheet stays outside git.

- Path: `data/local/*.json`. The `.gitignore` line `data/local/` is committed before any loader code. This branch adds neither the line nor the loader. `data/archive/` and `data/pre-restore/` are already ignored.
- `prepareDatabase` in `src/bootstrap.ts` already seeds users, the vehicle identity, categories, and the stud rule. After that, the seeder looks for `data/local/*.json`. No file means it stops. It does not copy section 8 onto the car.
- One transaction. Match on `stable_key`. The same file a second time does not insert a second revision when the latest value already matches. A changed brand inserts a new revision and leaves the old one.
- The loader accepts `unknown` and `unverified` only. It rejects `verified_by_owner`, `verified_by_catalog`, and `verified_by_physical_part`. Those are API writes by a signed-in user.
- The loader rejects a payload whose path is not under `data/local/`. It does not log the VIN or the file body.
- Actor is null and the audit JSON says `systemGenerated: true`, the same shape as the version 8 migration abandon. It is not attributed to a user.

## 12. Minimum part page

The tree and the part page work with no OEM data. A node is complete with a display name, a position when it has one, an optional tag id, the rollup status, and its history, defects, and checklist results. Create, tag, inspect, and replace do not read brand, part number, or OEM number. Those three are optional enrichment. Empty enrichment is a blank field. It is not an error, a warning, `needs_action`, `watch`, or `no_data`.

Which systems appear first, and which extra fields the page shows, wait on the owner (open questions). Section 13 names the serviceable systems. It does not choose page order beyond that list.

## 13. Bare-bones serviceable tree (owner spec)

This is the serviceable tree, not a full catalog. Generic names only. No brand, no part number, and no statement of what is fitted on the car. Section 8 stays a fictional fitment drill. It is not this tree.

The other side of each L row repeats with the matching position. Front side L is `LF` and front side R is `RF`. Rear side L is `LR` and rear side R is `RR`, the same corner codes as hubs and stud sets. A SAMPLE paired non-corner item carries `L` or `R`, with stable keys `SAMPLE-single-item.l` and `SAMPLE-single-item.r`. Listing the pattern does not mean both are on the car. Those keys are not in the migration map. Hub, stud-set, and brake nodes use only `LF`, `RF`, `LR`, and `RR` (section 1).

| Stable key | Parent | Position | Kind | Name |
| --- | --- | --- | --- | --- |
| `engine` | | | system | Engine |
| `engine.oil` | `engine` | | fluid | Engine oil |
| `engine.oil-filter` | `engine` | | slot | Oil filter |
| `engine.belts` | `engine` | | slot | Belts |
| `engine.pulleys` | `engine` | | slot | Pulleys |
| `fuel` | | | system | Fuel |
| `fuel.tank` | `fuel` | | slot | Fuel tank |
| `fuel.pump` | `fuel` | | slot | Fuel pump |
| `exhaust` | | | assembly | Exhaust |
| `driveshaft` | | | slot | Driveshaft |
| `rear-diff` | | | system | Rear diff |
| `rear-diff.unit` | `rear-diff` | | slot | Rear diff |
| `rear-diff.fluid` | `rear-diff` | | fluid | Diff fluid |
| `rear-axle` | | | system | Rear axle |
| `rear-axle.lr` | `rear-axle` | `LR` | slot | Rear axle L |
| `rear-hub` | | | system | Rear hub |
| `rear-hub.lr` | `rear-hub` | `LR` | hub | Rear hub L |
| `rear-hub.lr.stud-set` | `rear-hub.lr` | `LR` | sealed_stud_set | Rear hub L stud set |
| `rear-suspension` | | | system | Rear suspension |
| `rear-suspension.lr` | `rear-suspension` | `LR` | assembly | Rear suspension L |
| `rear-suspension.lr.arms` | `rear-suspension.lr` | `LR` | slot | Arms |
| `rear-suspension.lr.coilover` | `rear-suspension.lr` | `LR` | slot | Coilover |
| `rear-brakes` | | | system | Rear brakes |
| `rear-brakes.lr` | `rear-brakes` | `LR` | brake | Rear brakes L |
| `rear-brakes.lr.rotor` | `rear-brakes.lr` | `LR` | brake | Rotor |
| `rear-brakes.lr.pads` | `rear-brakes.lr` | `LR` | brake | Pads |
| `rear-brakes.lr.caliper` | `rear-brakes.lr` | `LR` | brake | Caliper |
| `front-suspension` | | | system | Front suspension |
| `front-suspension.lf` | `front-suspension` | `LF` | assembly | Front suspension L |
| `front-suspension.lf.arms` | `front-suspension.lf` | `LF` | slot | Arms |
| `front-suspension.lf.coilover` | `front-suspension.lf` | `LF` | slot | Coilover |
| `front-hub` | | | system | Front hub |
| `front-hub.lf` | `front-hub` | `LF` | hub | Front hub L |
| `front-hub.lf.stud-set` | `front-hub.lf` | `LF` | sealed_stud_set | Front hub L stud set |
| `front-brakes` | | | system | Front brakes |
| `front-brakes.lf` | `front-brakes` | `LF` | brake | Front brakes L |
| `front-brakes.lf.rotor` | `front-brakes.lf` | `LF` | brake | Rotor |
| `front-brakes.lf.pads` | `front-brakes.lf` | `LF` | brake | Pads |
| `front-brakes.lf.caliper` | `front-brakes.lf` | `LF` | brake | Caliper |
| `fluids` | | | system | Fluids |
| `fluids.brake-fluid` | `fluids` | | fluid | Brake fluid |
| `fluids.coolant` | `fluids` | | fluid | Coolant |

Engine oil and diff fluid are taggable nodes under Engine and Rear diff. Brake fluid and coolant are the Fluids nodes. Further routine engine items are added only when the owner names them. A SAMPLE added accessory, if fitted, is an `added` child of Engine (section 8). It is not in the table.

Intake and exhaust manifolds are not nodes. Work on them is recorded on Engine. There is no front axle node. The tree does not track diff bushings. The owner stated that solid-mount bushings are never replaced. That is the owner's tree rule, not a factory spec. The coilover is one node (shock and spring), not a spring child and not a top mount. Exhaust is one assembly. What sits under it is open. The stud set on each hub stays one sealed set of five. It is not five stud nodes, and it is not a separate top-level system.

**What this replaces.** Section 6’s single suspension tree, coilover-plus-spring-plus-top-mount, brake-pad assembly, fluids list, combined engine-and-drivetrain root, and `wheel-studs` root are an earlier sketch. Section 13 is the tree to build. Brake fluid’s parent is Fluids, not Brakes. Section 8’s strut, spring, and bushing rows show the fitment rules only. They are not serviceable nodes in this spec. Catalog categories that this list does not name, including transmission fluid and tires, stay category rows. They are not nodes here.

### Wear type

Each node has `wear_type`: `measured`, `mileage`, `inspection`, or `unset`. The default is `unset`. Only an administrator can change it. The change is one `vehicle_node_events` row and one audit row, with server time and the signed-in administrator. Race-day cannot set it.

`measured` uses the measurement model below. `mileage` and `inspection` are reserved for parts that are not measured with a tool, such as hubs, wheel bearings, and axles. `vehicle_nodes.replace_at_miles` is nullable. An administrator may set it later, with server-stamped who and when, audited, and it is never seeded. This design does not define routes, screens, or wear math for `mileage` or `inspection`. The wear readout for `unset`, `mileage`, and `inspection` is never `ok`. The node's overall status can still be `ok` from an approved, active, not-due rule, and is `no_data` when no rule is linked (section 2). Bearings are not a separate node in section 13. They sit on the hub until the owner adds one. A `wear_type` change is a `vehicle_node_events` row of kind `wear_type`. Create is kind `create`. Retire is kind `retire`.

### Measurements

There is no stored wear percentage. `measurement_readings` is append-only. A row is the node, a measurement kind (examples: pad thickness, tread depth, rotor thickness), `value`, `unit` (thickness and depth examples use `mm`), `odometer_miles`, `measured_at`, `recorded_by_user_id`, and an optional `session_id` or `event_id`. The server writes the time and the signed-in user. A client-supplied user or time is dropped. Update and delete are refused. `seq` orders the series. `created_at` does not.

The unit lives on `measurement_limits`, which is already append-only. A separate unit table would be a second history that can disagree with the limits. One revision row holds the unit together with `new_value` and `min_usable_value`, either of which may be null. The current unit is the unit on the latest revision for that node and kind.

`POST /api/cars/:id/components/:nodeId/measurement-unit` is administrator-only. It is in the route list in section 14, with its own audit id. A race-day call is a 403 and is audited before the body is read. The route inserts a revision. It does not update an old row.

An administrator sets that unit before the first reading is accepted. A reading with no unit stored for its node and kind is refused and audited. A reading whose `unit` does not match the current unit is refused the same way. A later limit revision in the same series must repeat that unit. It cannot change it. Changing the unit inserts a revision with the new unit and null limits. That row is not a limit revision. A limit revision is refused when the current series has no unit. Old limit rows and old threshold rows stay on the earlier series and stop applying. A reading is judged only with the limits and thresholds of its own series. Readings already stored are not converted and are not moved into the new series.

`odometer_miles` on a new reading must be greater than or equal to the latest non-superseded reading on that vehicle. There is no other odometer source. Miles are not computed from laps or engine hours, and they are not read from the vehicle row. A lower value is refused. The refusal writes an audit row and no reading, the same shape as `refuse` in `src/ledger.ts:71-87`. The check runs in the service and in a `BEFORE INSERT` trigger.

An administrator can correct a mistyped reading. The correction is a new row with `supersedes_reading_id`, a required reason, and an audit record. Race-day cannot post it. The old row stays, is excluded from the math, and stays in history. The high-water check excludes the row being superseded, so the correction may use a lower odometer than that row. Later readings are checked against the latest non-superseded odometer. Nothing is deleted or edited in place.

`measurement_limits` and `measurement_thresholds` are append-only revisions, same rule as identity: a change inserts a row, and update and delete are refused. Limits hold `new_value` and `min_usable_value` per node and kind, with the administrator id and server time. Thresholds are per part (that node and kind), not a shared number for a kind. Both are never seeded. If either limit is null, percent remaining is not computed. Each threshold revision stores who and when. Null thresholds stay null.

**Stale.** A day max age is required before a measured part can be `ok`. It is per part, null until an administrator sets it, and never seeded. The latest non-superseded reading is stale when the days since `measured_at` exceed that max. A mile max age is an optional extra on the same revision. When it is set, the check is the miles between that reading's `odometer_miles` and the latest non-superseded odometer reading on the car. There is no other odometer source. A stale part is `no_data` with label `stale`, unless the same part is also in breach.

**Breach.** Any single non-superseded reading in the current series at or below `min_usable_value` is `needs_action` immediately, including while the part is still collecting data and including when that reading is also stale. Breach wins over stale. The rate is used only for miles left. It is not required to call the failure. A computed percent at or below 0 is `needs_action` whenever `min_usable_value` is set.

**Series.** A reading belongs to the series that started at the latest install event or unit-change event at or before that reading. Install and replacement both write `vehicle_node_events.event_type` `install` (a replacement is a new install). A measurement unit change writes `event_type` `unit_change`. Those two event types are the series boundaries. Boundary events are ordered by `event_seq`, a monotonic integer on `vehicle_node_events`. Text ids are not the tiebreak. The latest boundary is the one with the greatest `event_seq` among events whose server `created_at` is less than or equal to the reading's `created_at`. `seq` on a reading orders readings only. It does not place a reading in a series. Membership is that boundary event. It is not decided by whether the reading's unit equals some other unit. A unit change from a to b and back to a is three series. Limits and thresholds apply only inside the series they were entered on. A replacement is a new install and starts a new series. That boundary is intended. The part shows `no_data` until an administrator enters limits for the new part, or confirms that the previous limits carry over. Carry-over is never automatic.

Carry-over inserts new append-only `measurement_limits` and `measurement_thresholds` revisions in the new series. They copy the prior series' values and use the same unit as that prior series. The row records the signed-in administrator and server time. It is refused with 409, and writes nothing, after a unit change or when the prior series has no limits. A refused carry-over does not write a success audit. The success audit action is `measurement_limits_carried_over`. A race-day attempt stays `measurement_limit_carry_rejected`, an audited 403, before the body is read.

**Collecting data.** Recommended **N = 2**: one reading is a level, and a rate needs two readings whose odometers differ. Until the current series has at least two fresh readings and the odometer span is greater than 0, the part shows "collecting data", except a breach, which is already `needs_action`. Collecting data is `no_data` in the rollup. It is not `ok`. No readings at all is "NO DATA", also `no_data`.

After that gate, and only when both limits are set, show the inputs beside the results:

- Percent remaining = `(current − min_usable) / (new − min_usable)`, where current is the latest fresh value. If `new` equals `min_usable`, the percent is not computed.
- Wear rate per mile = `(first fresh value − latest fresh value) / (latest fresh miles − first fresh miles)`.
- Miles left, labeled **estimate from your readings**, = `(current − min_usable) / rate` when the rate is greater than 0. Otherwise the estimate is not computed.

Fresh means not superseded and not stale. Older readings remain available for a later chart. They stay in the series of the event at or before them.

**Entry.** `POST /api/cars/:id/measurements/pit` takes an idempotency key, one odometer, an optional session or event, and 1 to 3 readings. It does not have to cover every kind. `POST /api/cars/:id/measurements/check` is the full set: exactly one fresh reading for every kind that already has a limit revision in the current series on each node in the request. A limit revision is a row with a unit and both `new_value` and `min_usable_value`. A unit-only revision does not count. A missing kind rolls the check back. A node with no such limit revision cannot be in a full check. Both are one `BEGIN IMMEDIATE` transaction. Any refused reading rolls the whole batch back. The same idempotency key and the same payload return the original rows. A different payload for that key is 409. `GET /api/cars/:id/components/:nodeId/measurements` returns every series, including superseded rows. The unit route, limit revisions, and threshold revisions are administrator POSTs.

**Rollup.** For `wear_type = measured`, the system percent is the average of included parts that have a computed percent, shown as "N of M". That average is informational. It cannot raise or lower a status. M counts included serviceable parts whose type is `measured`. N counts those with a computed percent. Collecting data, no data, and stale are inside M and outside the average, and they are `no_data`, never `ok`. Parts with `mileage`, `inspection`, or `unset` are not averaged. With no data they still contribute `no_data` to the flag. The flag is the worst child. Red and amber are the per-part thresholds on that child's computed percent. A computed percent with null thresholds stays `no_data`. The node's word is the worst of the wear word and a linked rule, per section 2. A defect does not write a reading and a reading does not close a defect.

**Choices.** A fixture or a doc sample uses a `SAMPLE-` prefix on tag ids and part numbers. `NODE_ENV=production` refuses a tag id, catalog number, or node stable key that starts with `SAMPLE-`. `data/local/` is the real sheet and is not loaded as a sample. The only green word is `ok`. Stale is `no_data` with label `stale`. The column name `oem_retrieved_at` stays: it is the server time of the save, not the catalog's edition date. Section 3's history list includes readings, identity revisions, tag events, defects, and node events.

## 14. Review constraints

**History rows.** `node_identity_revisions`, `tag_events`, and `vehicle_node_events` store `actor_user_id` nullable and `system_generated` with both CHECKs on `defects` (`src/schema.sql:492-493`) and `checklist_run_events` (`src/schema.sql:586-587`). Triggers refuse `UPDATE` and `DELETE`. The `data/local` loader writes a null actor and `system_generated` 1. Fitment changes, re-parents, and kind changes insert `vehicle_node_events` (`fitment`, `reparent`, or `kind`) with `event_seq`. Latest is `ORDER BY event_seq`, not `created_at`.

**Backup.** New tables join `BACKUP_TABLES` and `INSERT_ORDER` (`src/backup.ts:10-76`). Parents first: `catalog_nodes`, then `vehicle_nodes`, then events, revisions, tags, readings, and limits. `validateSnapshot` rejects a backup whose `schemaVersion` is not the running version (`src/backup.ts:197-198`). A version 8 file will not restore after the upgrade. Take a new backup immediately after migrating. After the inserts, and before triggers return, the restore walks `parent_id` for cycles and depth, and bumps `tag_counters`, because `dropTriggers` has removed those checks (`src/backup.ts:154-166`).

**Routes.** `route()` stores `admin.action`, `entityType`, and `entity` (`src/app.ts:993-1007`). A crew call on an admin route is audited by `auditCrewForbidden` (`src/app.ts:1009-1019`). `adminEntityId` (`src/app.ts:972-976`) returns `params[admin.entity]` when that name is a path param, including `nodeId`, `tagId`, and `readingId`, and for `entity === 'id'` still falls back to `params.key`. The access-table test (`test/permissions.test.ts`, the expected route list near line 309 and the `entityId` check near line 346) compares each route's `entity` with that list and, for `id`, `nodeId`, `tagId`, and `readingId`, expects the id `missing`. Routes marked `rejectBeforeBody` check the role before the body is parsed (`src/app.ts:122-131`). Other admin routes still read the body before the handler (`src/app.ts:132-149`). The kind route's 409 check and its write run inside one `BEGIN IMMEDIATE` transaction. The label file is `GET /api/admin/tags/label-export.csv`.

| Method and path | action | entityType | entity param | audited id |
| --- | --- | --- | --- | --- |
| `POST /api/cars/:id/components` | `node_create_rejected` | `vehicle_node` | `components` | the literal `components` (no node yet) |
| `POST /api/cars/:id/components/:nodeId/reparent` | `node_reparent_rejected` | `vehicle_node` | `nodeId` | `params.nodeId` |
| `POST /api/cars/:id/components/:nodeId/retire` | `node_retire_rejected` | `vehicle_node` | `nodeId` | `params.nodeId` |
| `POST /api/cars/:id/components/:nodeId/identity` | `node_identity_rejected` | `vehicle_node` | `nodeId` | `params.nodeId` |
| `POST /api/cars/:id/components/:nodeId/fitment` | `node_fitment_rejected` | `vehicle_node` | `nodeId` | `params.nodeId` |
| `POST /api/cars/:id/components/:nodeId/wear-type` | `node_wear_type_rejected` | `vehicle_node` | `nodeId` | `params.nodeId` |
| `POST /api/cars/:id/components/:nodeId/kind` | `vehicle_node_kind_rejected` | `vehicle_node` | `nodeId` | `params.nodeId` |
| `POST /api/cars/:id/components/:nodeId/measurement-unit` | `measurement_unit_rejected` | `vehicle_node` | `nodeId` | `params.nodeId` |
| `POST /api/cars/:id/components/:nodeId/measurement-limits` | `measurement_limit_rejected` | `vehicle_node` | `nodeId` | `params.nodeId` |
| `POST /api/cars/:id/components/:nodeId/measurement-thresholds` | `measurement_threshold_rejected` | `vehicle_node` | `nodeId` | `params.nodeId` |
| `POST /api/cars/:id/components/:nodeId/measurement-limits/carry-over` | `measurement_limit_carry_rejected` | `vehicle_node` | `nodeId` | `params.nodeId` |
| `POST /api/cars/:id/components/:nodeId/measurements/:readingId/corrections` | `measurement_correct_rejected` | `measurement_reading` | `readingId` | `params.readingId` |
| `POST /api/tags` | `tag_create_rejected` | `tag` | `tags` | the literal `tags` |
| `POST /api/tags/:tagId/assign` | `tag_assign_rejected` | `tag` | `tagId` | `params.tagId` |
| `POST /api/tags/:tagId/move` | `tag_move_rejected` | `tag` | `tagId` | `params.tagId` |
| `POST /api/tags/:tagId/retire` | `tag_retire_rejected` | `tag` | `tagId` | `params.tagId` |
| `POST /api/tags/:tagId/replace` | `tag_replace_rejected` | `tag` | `tagId` | `params.tagId` |
| `GET /api/admin/tags/label-export.csv` | `tag_export_rejected` | `tag` | `tags` | the literal `tags` |
| `POST /api/cars/:id/measurements/pit` | race-day allowed | | | |
| `POST /api/cars/:id/measurements/check` | race-day allowed | | | |

Success on the kind route is a separate audit, `vehicle_node_kind_changed`, with before and after, entity `params.nodeId`. It is written only when the CHECK allows the new kind.

Pit and check still require a signed-in user before the body is parsed. A missing session is 401 and does not look up the node.

**Attaching rows that already exist.** The migration's position map is an explicit table from strings such as `LF-pads` to a node stable key. A position that is not in the map aborts the upgrade. It is not stored as null. A `sealed_stud_set` node accepts a link only when the rule's `rule_kind` is `sealed_stud_set` or the part's `kit_kind` is `sealed_stud_set` (`src/stud-rules.ts:4-8`). The commit resolves that node after the approval gates inside the same transaction. A refusal is audited and leaves the draft uncommitted. `defects.vehicle_node_id` can be set once, when it is null. After that, `BEFORE UPDATE OF vehicle_node_id` aborts. The first set is audited.

**Other notes.** Miles on a reading are not derived from `sessions.laps_completed`. `certifiesSafety` stays false on the tree payload, as it does on component status. The `.gitignore` line `data/local/` is committed before any loader. This branch does neither.

## Open questions / decisions needed

1. **Container step.** Is "v9" a schema version, service code on today's `stock_units`, or a skip? Nothing in the repo names it.
2. **Tree schema number** once that choice is made.
3. **Max depth 8.** Confirm or replace the cap.
4. **Status map.** Confirm `approaching` and `needs_review` as `watch`, and safety-item pending as `needs_action`.
5. **Brake fluid's parent.** Section 13 puts it under Fluids. Confirm that against today's `brakes` group key.
6. **Four stud-set nodes in the migration,** or only after this sample is approved.
7. **Which sample rows are real.** Section 6’s spring, top mount, electrical, safety, and body rows are not the section 13 tree. The coilover there is one node per side. Tires stay a category until the owner adds them.
8. **Engine and drivetrain** are one category id today (`engine-drivetrain`). Section 13 splits the serviceable tree into Engine, Fuel, Exhaust, Driveshaft, and Rear diff. That split is not a map of the old key.
9. **Other systems** (steering, fuel, clutch, cooling hardware distinct from coolant) are not listed because this repo does not say they are on the car.
10. **Retired nodes left out of the parent rollup,** and retire refused while a child is live or an install is active.
11. **Default `depth=1`.**
12. **`component-status` stays** as its own route. Say if it should become a tree projection instead.
13. **Counted jobs with no component id.** The history shows part and quantity and an unknown serial. Confirm that is enough.
14. **Single parent.** A shared part (brake fluid, a hub that is both suspension and a stud carrier) has one parent. The other view is a filter, not a second `parent_id`.
15. **VIN, trim, and build month are pending.** The inventory spec leaves the VIN UNKNOWN. Trim and build month are not columns. Catalog mapping depends on all three. They stay empty until the owner enters them, and they belong in the database or `data/local/`, not in git.
16. **1:1 successor fitment.** The sample leaves the aftermarket bushing as "on the car" and puts `replaced` on the OEM node. Confirm whether that successor needs its own fitment word.
17. **Check digit.** This design prints `DM-` plus six digits and no check digit. Confirm before labels are ordered.
18. **Race-day tag assign.** Lookup is allowed. Assign, move, and retire are admin. Confirm if a pre-printed tag may be stuck on during a race-day job.
19. **`data/local/` gitignore.** The line must land before loader code. This branch adds neither.
20. **Which systems come first.** Section 13 is the serviceable set, in the order listed. Page order beyond that list is still open.
21. **Which fields the part page shows.** The minimum is display name, position, optional tag, rollup status, history, defects, and checklist results. Wear percentage and the measured count are the section 13 additions. Anything else is pending. OEM, brand, and part number stay optional.
22. **Exhaust model.** Section 13 is one assembly node. What belongs under it is pending.
23. **Measurement kinds.** Pad thickness, tread depth, and rotor thickness are examples, not a seeded list. Which kind belongs on which node is pending.
24. **Wear thresholds.** Red and amber apply to a computed percent for `wear_type = measured`. They are administrator-set and audited. No number is seeded.
25. **Torque citation.** Value unchanged at 80 ft-lb (108 N·m). The 2003 Nissan 350Z Owner's Manual p. 6-5 citation (80 ft-lb, 108 N·m) was approved by Colton Wiles on 2026-12-14. It is recorded by follow-up PR #24, not yet merged: fresh databases seed it as revision 2, and an existing database receives it through `POST /api/spec-values/lug_nut_torque/revisions`. Citations change only through that admin route, with a real human approver. The car year is corrected to 2003 on master. This design does not write the citation. The page is a third-party copy, not a Nissan-hosted document.
26. **Collecting-data count.** N = 2 is the proposal. Confirm it.
27. **Mileage and inspection wear.** `wear_type` may be `mileage` or `inspection`. Replace-at miles and inspection checks for those types are future work. No routes or screens are specified for them. Which nodes leave `unset` is an administrator choice, not a seed.
28. **Threshold route.** Section 13 requires administrator threshold revisions and does not name the path. This build uses `POST /api/cars/:id/components/:nodeId/measurement-thresholds`.
29. **Day and mile max age.** They are columns on the limit revision. A day max of 0 and a mile max of 0 are refused. `newValue` below `minUsableValue` is refused. Red above amber is refused.
30. **Threshold scale.** Red and amber are compared with the ratio `(current − min_usable) / (new − min_usable)`, not a 0–100 number.
31. **Several kinds on one node.** The node's wear word is the worst kind. Its percent is the lowest kind percent only when every kind in the current series can be included in the average. Otherwise the node stays out of the parent average.
32. **Readings on a node that is not `measured`.** They are stored and do not make `unset`, `mileage`, or `inspection` read `ok`.
33. **A correction's series.** A correction stays in the series of the row it supersedes, including after a later install or unit change. If that row has no series, the correction is refused. Its odometer is checked against the previous and next readings of that kind by `seq`, not against the car's current high-water mark.
34. **Input sanity caps.** `odometerMiles` must be finite and from 0 through 1000000. A measurement `value` must be finite and from 0 through 10000. Red and amber, when set, are finite and satisfy `0 ≤ red ≤ amber ≤ 1`. These caps stop a typo from blocking later readings. They are not wear limits and they are not specifications. The computed percent used for status and rollup is clamped to [0, 1]. The stored reading is not changed.
35. **Maintenance installs.** A committed installation writes an `install` boundary when the position resolves to a live node. That is the series start section 13 describes.

## Limitations

- Schema version 9 is the component tree. A version 8 file stays at version 8 until `npm run migrate`. `data/local/` is not gitignored by the design note; the repository gitignore does ignore `data/local/`.
- Rollup `ok` and a green parent are not a statement that the car is safe to race. `removed`, `not_fitted`, and `replaced` are never shown as `ok`.
- The sample tree and the section 8 build are fictional. They must not be loaded as this car.
- Part numbers and brands in this file are placeholders (`SAMPLE-OEM-000`, `SAMPLE-BRAND`, `SAMPLE-PN-000`). No interval, torque, capacity, or maintenance date is in the sample. The seeded stud rule and lug-nut spec value stay where they are.
- A note that says "probably brand X" is not a brand. The service does not fill one in.
- Brand history is the revision row. A later edit does not remove the earlier brand.
- Bulk containers are specified and not implemented. Until that work lands, a fluid node has no container id.
- Adjacency cannot put one node under two parents. The chosen parent is a product decision.
- A parent stays `no_data` until every live child has real evidence. That is the rollup order, and it means a large branch will show `no_data` for a long time. That is honest, and it is a poor "all clear" lamp.
- The four tree words are a display projection. Readiness still uses `not_due`, `approaching`, `due`, `overdue`, `failed_inspection`, and `unknown`.
- Stud identity stays the sealed set of five. A stud number in a failure note stays in the note. It is not a child node.
- Race-day users cannot correct a wrong parent at the event. They can still record the work they can record today.
- There is no offline queue, no mesh map, and no Postgres migration in this design. The cycle trigger would need a PL/pgSQL equivalent later, as `docs/migration-postgres.md` already says for the current triggers.
- Ambiguous history is not backfilled. Those links stay null until a person attaches them.
- Untagged parts do not change status. Tag counts are a separate pair of numbers.
- The local build file is not implemented. Until `data/local/` is ignored, a real sheet placed there could be committed by mistake. Do not add that file.
- VIN, trim, and build month are unknown. The OEM map in section 7 is a shape, not a catalog for a confirmed car.
- The part page's extra fields are not chosen. Section 12 is the minimum that already works. Section 13 adds wear and the measured count on top of that minimum.
- Section 13 is a serviceable list, not the whole car. It omits manifolds, front axles, and diff bushings on purpose. It has no brands and no fitment for the real car.
- No wear percentage and no red or amber number appear in this doc. A measurement with no threshold stays `no_data`. The average cannot hide a worse child. `mileage` and `inspection` are placeholders. They are not calculated here.
- The car year is corrected to 2003 on master. Value unchanged at 80 ft-lb (108 N·m). The 2003 Nissan 350Z Owner's Manual p. 6-5 citation (80 ft-lb, 108 N·m) was approved by Colton Wiles on 2026-12-14. Follow-up PR #24, not yet merged, records it: fresh databases seed revision 2, and an existing database receives it through `POST /api/spec-values/lug_nut_torque/revisions`. Citations change only through that admin route, with a real human approver. The page is a third-party copy, not a Nissan-hosted document.
- This design proposes no spec values and no intervals. Specs and intervals stay empty until they are collected with Colton in a later session. Tests use clearly labeled `SAMPLE` values only.
- A version 8 backup does not restore onto version 9. Export a new backup after the upgrade. The `data/local/` ignore line is not in this commit. Do not add a real build file.
- Section 6 and the bushing rows in section 8 are earlier sketches. Where they disagree with section 13, section 13 is the tree.
