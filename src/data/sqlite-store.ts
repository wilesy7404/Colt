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

  constructor(db: DatabaseSync) {
    this.#db = db;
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
  }
}

export function openSqlite(dbPath: string, options?: { readOnly?: boolean }): SqliteStore {
  return new SqliteStore(new DatabaseSync(dbPath, { readOnly: options?.readOnly === true }));
}
