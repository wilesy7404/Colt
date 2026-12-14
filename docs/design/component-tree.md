# Component tree

Status: design only. This file adds no tables, routes, seeds, or migrations. The running schema is version 8 (`SCHEMA_VERSION` in `src/db.ts`). Version 7 is the inventory ledger. Version 8 is checklist closeout, fluid top-ups, and safety-check defects.

The car is a 2004 Nissan 350Z. A later 3D view can tap a system and expand it. This document is the data and API contract for that tree. It does not choose a renderer, mesh, or coordinate. The software still does not certify the car.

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

## Planned v9 is not in the repo

No doc, comment, test, or schema version names a v9. The closest facts are:

- `docs/specs/inventory.md` §5.3 and §8: one bulk container is one stock unit, states `sealed`, `opened`, `empty`, and a receive creates one sealed container. Capacity may be null. Null is unknown, not a fill volume.
- `stock_units` has allowed those states since version 7.
- The service does not use them for fluid. `receiveSerializedUnit` inserts only `tracking_class = 'serialized'`. A bulk top-up rejects a component id (`src/component-work.ts`). README states the gap: a committed fill records volume on the part ledger and does not record which container it came from.

**Assumption, not a found plan.** "v9" here means the step that implements that spec on the existing `stock_units` table: a bulk receive creates one sealed container, opening is an audited state change with no consume, and a consume names that container and reduces `quantity_remaining`. It does not invent capacity, a unit conversion, or a part number. It might be service code only, if the version 7 table is enough, in which case it is not a new schema version. The tree migration runs after that step. If the container step is skipped, the tree still migrates from version 8 and leaves container links null.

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
| `stable_key` | Required. Unique per vehicle. Immutable after insert (trigger on update). The name the 3D view taps. Independent of `display_name`. |
| `kind` | `system`, `assembly`, `slot`, `fluid`, or `sealed_stud_set`. Immutable after insert. |
| `position` | Null, or `LF`, `RF`, `LR`, `RR`. Not a stud index. `LF-1` style slots stay on installation history and are not nodes. |
| `display_name` | Editable label. Admin only. Audited. |
| `category_id` | Optional link to today's `component_categories` row. |
| `retired_at` | Null while the node is live. |
| `created_at` | Server time. |

There is no status column and no installed-part column. Both are read from existing rows so they cannot drift.

**Cycle and depth.** The service rejects a cycle, a cross-vehicle parent, and a too-deep subtree before it writes, and returns a 409. A `BEFORE INSERT` and `BEFORE UPDATE OF parent_id` trigger repeats the walk and aborts the statement. The client is not part of the check. Depth counts the moved node and its descendants, not only the node itself. **Recommended cap: 8.** `Suspension > LF > coilover > spring` is depth 4. The cap is a guard against a bad parent, not a claim about the car. Confirm the number before implementation.

**Re-parent.** Admin only, inside one transaction: cycle check, depth check, same vehicle, new parent is not retired, then update `parent_id`, then one `audit_records` row with the old and new parent. Re-parent does not move `installations.position`, does not write a stock movement, and does not write a service baseline.

**Retire.** Set `retired_at`. The row stays. The stable key is not reused. Hard-delete is refused by trigger for every node, including a node with no history, matching `components_no_delete` and `stock_units_no_delete`. Refuse retire while a child is still live or an active installation points at the node. Those children are re-parented or retired first, and the part comes off through a committed maintenance transaction. Retired nodes stay on the history endpoints. The default tree omits them. A retired node is skipped in its parent's rollup so an old failure does not stick to the parent forever. Confirm that skip.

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

Own status is the worst linked fact. Rollup is the worst of the node's own status and the rollup of each live child:

`needs_action` > `watch` > `no_data` > `ok`

`no_data` is never shown as `ok`. A parent that is fine on its own and has a child with no data rolls up to `no_data`. A node with no linked facts is `no_data`.

Recommended map from today's records. This map is a decision until it is confirmed:

| Today's fact | Node word |
| --- | --- |
| `failed_inspection`, `due`, `overdue` | `needs_action` |
| Open defect `critical` or `safety_critical` | `needs_action` |
| Active-run safety item `fail`, `pending`, or `not_checked` | `needs_action` |
| `approaching` | `watch` |
| Open defect `needs_review` | `watch` |
| Active-run non-safety item `pending` or `not_checked` | `watch` |
| `unknown`, no installation, no required inspection, life not stated | `no_data` |
| `not_due` with a real baseline or a passing inspection, and no open defect | `ok` |

A stud corner with no set stays `no_data`, which is how a missing set is already unknown rather than healthy. Car readiness is still the assessment object. Rollup `ok` is not a ready lamp and not a certification.

## 3. Per-node history

History is the existing append-only rows, filtered by `vehicle_node_id` or by the component, kit, or part already linked to the node. The tree does not copy the ledger into a second history table.

The read model unions, in time order:

- `installations` and `removals` (dates already on those rows)
- `inspections`
- `top_ups` for a fluid node
- the `maintenance_transactions` row that committed them
- `stock_events` and `stock_movements` for that transaction, kit, or stock unit

Triggers already block delete on those tables, and block update on `stock_movements`, `stock_events`, `top_ups`, and `audit_records`. Installation status may still move from `active` to `superseded` inside a commit. That update stays. Node create, rename, re-parent, and retire write `audit_records` only.

A service baseline is still inserted only for a committed, validated replacement or initial installation, under `baselines_require_committed`. A draft, an abort, a failed check, an inspection, a session, a top-up, and any node edit leave stock and baselines as they were. `consume_requires_committed` stays. Incomplete work does not consume stock.

A migration or other system action stores `actor_user_id` null. Domain rows that already have the pair of checks (`defects`, `checklist_run_events`) keep them: a system row has `system_generated` 1 and a null user, and a human row has the signed-in user and `system_generated` 0. The API keeps showing a null reporter as `system`. A system action is never stored as a real user id.

## 4. Migration path

Order: version 8, then the container step (planning label v9), then the tree (the next schema version after that). If v9 does not exist, the tree upgrade accepts a version 8 file.

One `withTransaction`, same shape as the version 7 upgrade (`upgradeFrom7` in `src/db.ts`). `schema_meta.schema_version` and `PRAGMA user_version` change together at the end, in `finishMigration`. A `failAt` injection throws before that write. SQLite rolls the transaction back. Tests assert the prior version, the absent new table, and unchanged prior rows, then migrate successfully. An unknown version is refused.

Parity: the existing `assertMigratedMatchesFresh` comparison of table, trigger, and index SQL against a fresh database, plus `integrity_check` and `foreign_key_check`. Also assert every pre-migration primary key is still present and that existing column values are unchanged.

No data loss means those rows stay. The upgrade does not rerun the version 7 `LF-1`…`LF-5` collapse. It does not invent intervals, dates, quantities, or part numbers.

**Unambiguous map of today's keys**, one node per vehicle:

| Flat key | Node | Parent |
| --- | --- | --- |
| `brake-pads`, `brake-rotors`, `brake-fluid` | same id as `stable_key` | `brakes` |
| `engine-oil`, `transmission-fluid`, `differential-oil`, `coolant` | same id as `stable_key` | `fluids` |
| `tires`, `suspension`, `engine-drivetrain` | that category id is the root | none |

`tires` and `suspension` are both the group and the category id, so they are one root each, not a parent plus a duplicate child. `engine_drivetrain` (underscore) is the group name; the node key is the category id `engine-drivetrain`.

New nullable `vehicle_node_id` values are filled only when one node matches (the item's `category_id`, or an active installation whose part category is that node). Anything else stays null. Checklist, defect, install, removal, and ledger text are not rewritten.

**Open on this step:** whether the upgrade also inserts four `sealed_stud_set` nodes (`lf-stud-set` and the other corners) under a `wheel-studs` root. The app already assesses those four corners. The alternative is to wait until the sample tree below is approved. Either way, zero stud children, and no kit is attached unless an active installation already has that corner's `kit_id`.

The sample tree in section 6 is not inserted by the migration.

## 5. API

Reads require a signed-in user, same as component-status. Writes that change the tree require `role = administrator`, checked on the server before the body is applied. A race-day call is an audited 403 and writes no node. That matches the crew refusals that are audited before body validation.

| Method | Path | Who |
| --- | --- | --- |
| `GET` | `/api/cars/:id/components?depth=` | Any signed-in user. `depth` defaults to 1. Larger than the cap is a 400. Retired nodes are omitted unless `includeRetired=1`. Each node includes own status, rollup, and the installed part, component, kit, or stock unit when one exists. |
| `GET` | `/api/cars/:id/components/:nodeId` | The node, its rollup, and its children. |
| `GET` | `/api/cars/:id/components/:nodeId/history` | The union in section 3. |
| `GET` | `/api/defects?vehicleNodeId=` | Existing defect list, filtered. `GET` on the node returns the same rows. |
| `GET` | `/api/cars/:id/components/:nodeId/checklist-results` | Run items that name the node, newest first. |
| `POST` | `/api/cars/:id/components` | Admin. Create. Same `stable_key` and same payload returns the original row. A different payload for that key is a 409. |
| `POST` | `/api/cars/:id/components/:nodeId/reparent` | Admin. Body is the new parent id. |
| `POST` | `/api/cars/:id/components/:nodeId/retire` | Admin. |

The response includes the existing assessment readiness object and `certifiesSafety: false`.

Race-day users keep the actions they have now: sessions, inspections, defects, checklist results, and maintenance drafts, commits, and aborts. They can set `vehicleNodeId` on a defect or checklist result only when that node already exists on that car. They cannot send a parent. A maintenance commit sets `vehicle_node_id` on the server from the position and category already on the job. A client node id is accepted only when it is that same node. Otherwise the transaction stays a draft and stock is unchanged.

## 6. Sample tree

Every row below is an example for Colton to approve. The label on every row is `SAMPLE`. Nothing here is an installed part, a date, an interval, a torque, a part number, or a history line. It is not inserted by the migration. It does not say the car has coilovers, a particular spring, or the electrical and body layout below. Those branches exist so the nesting shape can be approved or crossed out.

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

The other three corners repeat the LF rows with `RF`, `LR`, and `RR`. They are the same kind of sample. Electrical, safety, and body have no children in this draft. Adding a child is an approval, not a guess. Brake fluid sits under brakes because that is its `group_key` today. Moving it under fluids is a re-parent after approval, not a second parent.

## Open questions / decisions needed

1. **Container step.** Is "v9" a schema version, service code on today's `stock_units`, or a skip? Nothing in the repo names it.
2. **Tree schema number** once that choice is made.
3. **Max depth 8.** Confirm or replace the cap.
4. **Status map.** Confirm `approaching` and `needs_review` as `watch`, and safety-item pending as `needs_action`.
5. **Brake fluid's parent.** `brakes` (today's group) or `fluids`. One parent either way.
6. **Four stud-set nodes in the migration,** or only after this sample is approved.
7. **Which sample rows are real.** Coilover, spring, top mount, electrical, safety, and body are unapproved shapes. Corner slots for pads, rotors, and tires are the shape in `docs/test-plans/components-and-maintenance.md`, and that plan is still future work.
8. **Engine and drivetrain** are one category id today (`engine-drivetrain`). The sample keeps that single root. Splitting them is a new pair of roots, not a map of an existing key.
9. **Other systems** (steering, fuel, clutch, cooling hardware distinct from coolant) are not listed because this repo does not say they are on the car.
10. **Retired nodes left out of the parent rollup,** and retire refused while a child is live or an install is active.
11. **Default `depth=1`.**
12. **`component-status` stays** as its own route. Say if it should become a tree projection instead.
13. **Counted jobs with no component id.** The history shows part and quantity and an unknown serial. Confirm that is enough.
14. **Single parent.** A shared part (brake fluid, a hub that is both suspension and a stud carrier) has one parent. The other view is a filter, not a second `parent_id`.

## Limitations

- This branch is a design note. Schema version 8 is unchanged.
- Rollup `ok` and a green parent are not a statement that the car is safe to race.
- The sample tree is not the car's build and must not be loaded as if it were.
- No interval, torque, capacity, part number, brand, or maintenance date is in the sample. The seeded stud rule and lug-nut spec value stay where they are. This design does not add another.
- Bulk containers are specified and not implemented. Until that work lands, a fluid node has no container id.
- Adjacency cannot put one node under two parents. The chosen parent is a product decision.
- A parent stays `no_data` until every live child has real evidence. That is the rollup order, and it means a large branch will show `no_data` for a long time. That is honest, and it is a poor "all clear" lamp.
- The four tree words are a display projection. Readiness still uses `not_due`, `approaching`, `due`, `overdue`, `failed_inspection`, and `unknown`.
- Stud identity stays the sealed set of five. A stud number in a failure note stays in the note. It is not a child node.
- Race-day users cannot correct a wrong parent at the event. They can still record the work they can record today.
- There is no offline queue, no mesh map, and no Postgres migration in this design. The cycle trigger would need a PL/pgSQL equivalent later, as `docs/migration-postgres.md` already says for the current triggers.
- Ambiguous history is not backfilled. Those links stay null until a person attaches them.
