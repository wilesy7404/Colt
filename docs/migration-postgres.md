# Moving the ledger from SQLite to Postgres

Phase 1 stays on a local SQLite file. This note is the map for a later Postgres store. It does not add a Postgres driver, a hosted database, or credentials.

## What stays the same

Route and domain code talk to the `Store` interface in `src/data/sqlite-store.ts`: `one`, `many`, `run`, `exec`, and `close`. That file is the only module that imports `node:sqlite`. A later `PostgresStore` would implement the same methods. SQL text can stay in the domain modules until a query needs a dialect change.

`withTransaction` in `src/db.ts` is the transaction boundary. A maintenance commit still performs validation, installations, removals, the stock consume, the service baseline, and the audit row in one transaction. Stock rows are ordinary inserts through `Store.run`. On-hand quantity is the sum of `quantity_delta`.

## Dialect

| SQLite today | Postgres later |
| --- | --- |
| `?` placeholders | `$1`, `$2`, … The store can bind either shape so callers keep passing an array. |
| `INTEGER` 0/1 for booleans | `BOOLEAN`. Map at the store boundary. |
| `REAL` for laps and hours | `DOUBLE PRECISION` or `NUMERIC`. Keep `NULL` for unknown. Do not coerce `NULL` to 0. |
| `TEXT` timestamps | `TIMESTAMPTZ`. Store UTC. |
| `INSERT` then `SELECT` | `INSERT … RETURNING` can replace the follow-up read inside the store. |
| `PRAGMA foreign_keys`, `journal_mode`, `busy_timeout` | Drop these. Postgres enforces foreign keys by default. |
| `PRAGMA foreign_key_check` | A constraint failure aborts the statement. The restore integrity queries that join rows still apply. |

`CHECK` constraints in `src/schema.sql` translate directly, including the `source_type` lists and the sealed-set size of 5.

## Triggers

SQLite triggers use `SELECT RAISE(ABORT, 'message')`. Postgres uses `RAISE EXCEPTION` inside a PL/pgSQL trigger function. The rules to keep:

- History tables and `spec_values` reject `DELETE`. `spec_values` also rejects `UPDATE`. A new torque revision is a new row with `supersedes_id`.
- A component's kit id cannot change, and a sealed-set component must match its kit's part.
- A service baseline and a `consume` stock row require a committed maintenance transaction.
- A stock insert cannot make the ledger sum negative. There is no exception path.

Trigger names in `TRIGGER_NAMES` are dropped and recreated around a restore. A Postgres restore would disable those triggers for the load, or load as a role that bypasses them, then enable them again before the integrity checks.

## Transactions

SQLite uses `BEGIN IMMEDIATE` so the writer takes the reserved lock before validation. Postgres `BEGIN` is enough: `SELECT … FOR UPDATE` on the kit row, or the default `READ COMMITTED` plus a unique constraint, covers the same race. The application still validates twice inside the transaction so a kit that changes after the first check is not consumed. That second check is an argument on `commitTransaction`, not a module-level hook.

Rollback must leave stock, baselines, and installations unchanged. The validation error saved after a rolled-back 422 is a separate write, with its own audit row, because the failed transaction is already gone.

## Idempotency

`maintenance_transactions.idempotency_key` is already `UNIQUE`. Replaying a committed key returns the existing transaction. Stock movements that the inventory ledger writes also store a unique `idempotency_key` on the stock insert. Replaying that key returns the original movement.

## Backup and restore

The JSON snapshot (`format: race-team-maintenance-backup`, sha256 over canonically sorted tables) is dialect-neutral. Table names in `BACKUP_TABLES` must stay equal to the user tables in the live schema.

The file archive is SQLite-specific. The API refuses to restore into a store that already has rows. The command-line path writes a pre-restore JSON file, renames the SQLite file (and its `-wal` / `-shm` sidecars) into `data/archive/`, opens a fresh empty store, restores into that file, and writes an audit row whose `after` JSON includes the archive path. A failure at any of those steps renames the archive back so the original file is intact. A successful restore does not delete the archived file.

A Postgres restore would load the same JSON into an empty database inside one transaction and write the same audit row. It would not rename a SQLite file.

## Vercel and other ephemeral hosts

The current process expects a durable file at `DB_PATH` (default `data/maintenance.sqlite`) plus local `data/pre-restore/` and `data/archive/` directories. A Vercel function filesystem is ephemeral and not shared across instances. A SQLite file and a local archive cannot be the hosted design. Hosted use needs a real database service, which this phase does not configure and does not pay for. There is no connection string in the repo.

## What this phase does not do

- No `pg` dependency, no pool, and no `DATABASE_URL`.
- No second implementation of the schema in another dialect.
