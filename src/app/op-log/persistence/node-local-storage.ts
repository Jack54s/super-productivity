/**
 * Node-only localStorage shim backed by a JSON file with atomic writes.
 *
 * The sync layer persists its cursor (`lastServerSeq`) through localStorage;
 * losing it causes either a full re-download or skipped ops, so writes must be
 * durable before the sync call returns. Only the three methods the sync code
 * actually uses are implemented — see `super-sync.ts`, which already wraps
 * them in `getLastServerSeq` / `setLastServerSeq` / `removeLastServerSeq`.
 *
 * Atomicity: write to `<path>.tmp`, then rename over the target. A corrupt or
 * truncated file is treated as empty so the sync layer re-downloads rather
 * than silently skipping ops. Suitable for a handful of sync keys only —
 * never for task data (that lives in SQLite).
 *
 * This file must never be imported into the Angular browser bundle.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

/** The subset of the Web Storage API the sync layer depends on. */
export interface SyncKeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export class NodeLocalStorage implements SyncKeyValueStore {
  private readonly _path: string;
  private _data = new Map<string, string>();

  constructor(path: string) {
    this._path = path;
    if (existsSync(path)) {
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string') this._data.set(k, v);
        }
      } catch {
        // Corrupt cursor file → empty → full re-download, never skipped ops.
        this._data = new Map();
      }
    }
  }

  private _persist(): void {
    mkdirSync(dirname(this._path), { recursive: true });
    const tmp = `${this._path}.tmp`;
    const obj: Record<string, string> = {};
    for (const [k, v] of this._data) obj[k] = v;
    const fd = openSync(tmp, 'w');
    try {
      writeFileSync(fd, JSON.stringify(obj), 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this._path);
  }

  getItem(key: string): string | null {
    return this._data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this._data.set(key, String(value));
    this._persist();
  }

  removeItem(key: string): void {
    this._data.delete(key);
    this._persist();
  }
}
