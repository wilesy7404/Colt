import { DatabaseSync } from 'node:sqlite';

export type RunResult = { changes: number; lastInsertRowid: number | bigint };

/**
 * The only module that imports node:sqlite.
 * Route and domain code talk to Store. A later Postgres store can implement the same methods.
 */
export interface Store {
  one<T extends object>(sql: string, params?: unknown[]): T | undefined;
  many<T extends object>(sql: string, params?: unknown[]): T[];
  run(sql: string, params?: unknown[]): RunResult;
  exec(sql: string): void;
  close(): void;
}

export class SqliteStore implements Store {
  #db: DatabaseSync;
  #path: string;

  constructor(db: DatabaseSync, dbPath: string) {
    this.#db = db;
    this.#path = dbPath;
  }

  one<T extends object>(sql: string, params: unknown[] = []): T | undefined {
    const row = this.#db.prepare(sql).get(...params);
    if (!row) return undefined;
    return { ...(row as object) } as T;
  }

  many<T extends object>(sql: string, params: unknown[] = []): T[] {
    return this.#db.prepare(sql).all(...params).map((row) => ({ ...(row as object) }) as T);
  }

  run(sql: string, params: unknown[] = []): RunResult {
    const result = this.#db.prepare(sql).run(...params);
    return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
  }

  exec(sql: string): void {
    this.#db.exec(sql);
  }

  close(): void {
    this.#db.close();
    if (process.env.NODE_ENV === 'test') sqliteCloseObserver?.(this.#path);
  }
}

type SqliteOpenObserver = (dbPath: string, readOnly: boolean) => void;
type SqliteCloseObserver = (dbPath: string) => void;

let sqliteOpenObserver: SqliteOpenObserver | undefined;
let sqliteCloseObserver: SqliteCloseObserver | undefined;

/** Records open mode for tests. Ignored unless NODE_ENV is test. */
export function setSqliteOpenObserverForTest(observer: SqliteOpenObserver | undefined): void {
  if (process.env.NODE_ENV !== 'test') return;
  sqliteOpenObserver = observer;
}

/** Records handle close for tests. Ignored unless NODE_ENV is test. */
export function setSqliteCloseObserverForTest(observer: SqliteCloseObserver | undefined): void {
  if (process.env.NODE_ENV !== 'test') return;
  sqliteCloseObserver = observer;
}

export function openSqlite(dbPath: string, options?: { readOnly?: boolean }): SqliteStore {
  const readOnly = options?.readOnly === true;
  if (process.env.NODE_ENV === 'test') sqliteOpenObserver?.(dbPath, readOnly);
  const store = new SqliteStore(new DatabaseSync(dbPath, { readOnly }), dbPath);
  // REPLACE is a delete plus an insert. Without this, DELETE triggers do not fire and append-only tables can be replaced.
  store.exec('PRAGMA recursive_triggers = ON');
  return store;
}
