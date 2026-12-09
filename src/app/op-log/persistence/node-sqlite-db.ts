/**
 * Node-only {@link SqliteDb} implementation backed by `node:sqlite`.
 *
 * Chosen over `better-sqlite3` deliberately: Node 22 ships a synchronous SQLite
 * binding, so the headless server adds no native dependency and no build
 * toolchain requirement. It is experimental in Node 22 (emits one warning that
 * the entry point can suppress), but the API used here — `DatabaseSync`,
 * `exec`, `prepare().run/get/all` — is stable enough for a self-hosted service.
 *
 * This file must never be imported into the Angular browser bundle. Only the
 * headless entry point references it.
 */
import { DatabaseSync } from 'node:sqlite';
import type { SqliteDb } from './sqlite-op-log-adapter';

export interface NodeSqliteDbOptions {
  /** File path, or ':memory:' for tests. */
  path: string;
  /** WAL mode plus a busy timeout are applied by default. */
  wal?: boolean;
  busyTimeoutMs?: number;
}

export class NodeSqliteDb implements SqliteDb {
  private readonly _db: DatabaseSync;

  constructor(opts: NodeSqliteDbOptions) {
    this._db = new DatabaseSync(opts.path);
    if (opts.wal !== false) {
      this._db.exec('PRAGMA journal_mode = WAL');
    }
    const timeout = opts.busyTimeoutMs ?? 5000;
    this._db.exec(`PRAGMA busy_timeout = ${timeout}`);
  }

  async run(
    sql: string,
    params: unknown[] = [],
  ): Promise<{ changes: number; lastId?: number }> {
    const result = this._db.prepare(sql).run(...(params as never[]));
    // node:sqlite widens both counters to bigint; the SqliteDb port uses number
    // (ops seq values are far below Number.MAX_SAFE_INTEGER in this app).
    return {
      changes: Number(result.changes),
      lastId:
        typeof result.lastInsertRowid === 'bigint'
          ? Number(result.lastInsertRowid)
          : (result.lastInsertRowid ?? undefined),
    };
  }

  async query(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
    return this._db.prepare(sql).all(...(params as never[])) as Record<string, unknown>[];
  }

  /** Run a single statement synchronously — used for DDL during startup. */
  exec(sql: string): void {
    this._db.exec(sql);
  }

  close(): void {
    this._db.close();
  }
}
