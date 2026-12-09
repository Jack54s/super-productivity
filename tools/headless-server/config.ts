import { resolve } from 'node:path';

export interface HeadlessSuperSyncConfig {
  /** True when an access token was supplied. */
  enabled: boolean;
  accessToken: string;
  baseUrl: string | undefined;
  encryptKey: string | undefined;
  isEncryptionEnabled: boolean;
  refreshToken: string | undefined;
  expiresAt: number | undefined;
  /** Stable device id; generated and persisted when omitted. */
  clientId: string | undefined;
  cursorPath: string;
  appVersion: string | undefined;
}

export interface HeadlessServerConfig {
  /** Absolute path to the SQLite op-log database. */
  dbPath: string;
  host: string;
  port: number;
  /** Explicit token from the environment, or undefined to load/generate one. */
  token: string | undefined;
  superSync: HeadlessSuperSyncConfig;
}

const parsePort = (raw: string | undefined, fallback: number): number => {
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `SP_HEADLESS_PORT must be an integer between 1 and 65535, got "${raw}"`,
    );
  }
  const port = Number.parseInt(raw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `SP_HEADLESS_PORT must be an integer between 1 and 65535, got "${raw}"`,
    );
  }
  return port;
};

const parseBoolean = (
  raw: string | undefined,
  fallback: boolean,
  name: string,
): boolean => {
  if (raw === undefined || raw === '') return fallback;
  if (raw === '1' || raw.toLowerCase() === 'true') return true;
  if (raw === '0' || raw.toLowerCase() === 'false') return false;
  throw new Error(`${name} must be 0/1/true/false, got "${raw}"`);
};

const parseOptionalNumber = (
  raw: string | undefined,
  name: string,
): number | undefined => {
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`${name} must be a number, got "${raw}"`);
  }
  return value;
};

export const loadHeadlessConfig = (): HeadlessServerConfig => {
  const dbPath = process.env.SP_HEADLESS_DB_PATH
    ? resolve(process.env.SP_HEADLESS_DB_PATH)
    : resolve(process.cwd(), 'todo_task.db');

  const accessToken = process.env.SP_SUPERSYNC_ACCESS_TOKEN?.trim() || '';
  const encryptKey = process.env.SP_SUPERSYNC_ENCRYPTION_KEY || undefined;
  const isEncryptionEnabled = parseBoolean(
    process.env.SP_SUPERSYNC_IS_ENCRYPTION_ENABLED,
    !!encryptKey,
    'SP_SUPERSYNC_IS_ENCRYPTION_ENABLED',
  );

  return {
    dbPath,
    host: process.env.SP_HEADLESS_HOST ?? '127.0.0.1',
    port: parsePort(process.env.SP_HEADLESS_PORT, 8881),
    token: process.env.SP_HEADLESS_TOKEN || undefined,
    superSync: {
      enabled: accessToken.length > 0,
      accessToken,
      baseUrl: process.env.SP_SUPERSYNC_BASE_URL?.trim() || undefined,
      encryptKey,
      isEncryptionEnabled,
      refreshToken: process.env.SP_SUPERSYNC_REFRESH_TOKEN || undefined,
      expiresAt: parseOptionalNumber(
        process.env.SP_SUPERSYNC_EXPIRES_AT,
        'SP_SUPERSYNC_EXPIRES_AT',
      ),
      clientId: process.env.SP_SUPERSYNC_CLIENT_ID?.trim() || undefined,
      cursorPath: process.env.SP_SUPERSYNC_CURSOR_FILE
        ? resolve(process.env.SP_SUPERSYNC_CURSOR_FILE)
        : `${dbPath}.sync-cursor.json`,
      appVersion: process.env.SP_SUPERSYNC_APP_VERSION?.trim() || undefined,
    },
  };
};
