/**
 * Durable SuperSync credential store for headless mode.
 *
 * The renderer keeps credentials in the browser credential store. Headless has
 * no such store; an in-memory-only implementation lets the provider refresh or
 * rotate a token during a run, but the next boot silently reverts to the token
 * from the environment (often expired). Persist ONLY the token fields in
 * SQLite and treat the environment token as the baseline that identifies a
 * deliberate manual rotation.
 *
 * Security: `encryptKey`, `baseUrl` and `isEncryptionEnabled` are NEVER
 * persisted. The E2EE passphrase is expected to come from the environment (or
 * a secret manager); writing it into `meta` would put it into every DB backup.
 * These three fields are always taken from the current environment on each
 * boot, so rotating the key/URL in the environment takes effect immediately
 * and cannot be shadowed by a stale persisted config.
 */
import type { SyncCredentialStorePort } from '@sp/sync-providers/credential-store';
import type {
  PROVIDER_ID_SUPER_SYNC,
  SuperSyncPrivateCfg,
} from '@sp/sync-providers/super-sync';

import { STORE_NAMES } from '../../src/app/op-log/persistence/db-keys.const';
import type { OpLogDbAdapter } from '../../src/app/op-log/persistence/op-log-db-adapter';
import type { HeadlessSuperSyncConfig } from './config';

const CREDENTIALS_KEY = 'headless_supersync_credentials';

/** Only auth-token fields are durable; secret/config fields are env-only. */
interface StoredCredentials {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  /** Environment token this record was seeded from, for rotation detection. */
  envAccessToken: string;
}

/** Extracts only the durable auth fields; never includes encryptKey/baseUrl. */
const tokenFieldsOf = (
  cfg: SuperSyncPrivateCfg,
): Pick<StoredCredentials, 'accessToken' | 'refreshToken' | 'expiresAt'> => ({
  accessToken: cfg.accessToken,
  ...(cfg.refreshToken ? { refreshToken: cfg.refreshToken } : {}),
  ...(cfg.expiresAt !== undefined ? { expiresAt: cfg.expiresAt } : {}),
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readStoredCredentials = (
  raw: unknown,
  envAccessToken: string,
): StoredCredentials | undefined => {
  if (!isRecord(raw)) return undefined;
  // Old builds stored `{ config: { accessToken, encryptKey, baseUrl, ... } }`.
  // Read the token from there if present, but never carry the secret fields
  // forward; they must stay environment-only.
  const legacyConfig = isRecord(raw['config']) ? raw['config'] : undefined;
  const source = legacyConfig ?? raw;
  const accessToken =
    typeof source['accessToken'] === 'string' ? source['accessToken'] : undefined;
  if (accessToken === undefined) return undefined;
  const refreshToken =
    typeof source['refreshToken'] === 'string' ? source['refreshToken'] : undefined;
  const expiresAt =
    typeof source['expiresAt'] === 'number' ? source['expiresAt'] : undefined;
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    envAccessToken:
      typeof raw['envAccessToken'] === 'string' ? raw['envAccessToken'] : envAccessToken,
  };
};

const hasLegacySecretShape = (raw: unknown): boolean => {
  if (!isRecord(raw)) return false;
  return (
    isRecord(raw['config']) ||
    'encryptKey' in raw ||
    'baseUrl' in raw ||
    'isEncryptionEnabled' in raw
  );
};

export const createCredentialStore = async (
  cfg: HeadlessSuperSyncConfig,
  adapter: OpLogDbAdapter,
): Promise<
  SyncCredentialStorePort<typeof PROVIDER_ID_SUPER_SYNC, SuperSyncPrivateCfg>
> => {
  const envConfig: SuperSyncPrivateCfg = {
    accessToken: cfg.accessToken,
    ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
    ...(cfg.encryptKey ? { encryptKey: cfg.encryptKey } : {}),
    ...(cfg.refreshToken ? { refreshToken: cfg.refreshToken } : {}),
    ...(cfg.expiresAt !== undefined ? { expiresAt: cfg.expiresAt } : {}),
    isEncryptionEnabled: cfg.isEncryptionEnabled,
  };

  const rawPersisted = await adapter.get<unknown>(STORE_NAMES.META, CREDENTIALS_KEY);
  const persisted = readStoredCredentials(rawPersisted, cfg.accessToken);
  if (hasLegacySecretShape(rawPersisted)) {
    // Purge the old shape from SQLite/meta (and therefore from every DB
    // backup). Rewriting a token-only record preserves a usable token while
    // removing encryptKey/baseUrl that must never be persisted.
    await adapter.put(
      STORE_NAMES.META,
      persisted ?? { accessToken: '', envAccessToken: cfg.accessToken },
      CREDENTIALS_KEY,
    );
  }
  // Reuse the persisted TOKEN while the environment still carries the same
  // baseline token. A DIFFERENT env token is an explicit rotation and wins.
  // Non-token fields (key/baseUrl/encryption) always come from envConfig.
  const usePersisted =
    !!persisted?.accessToken &&
    (cfg.accessToken === '' || cfg.accessToken === persisted.envAccessToken);
  let current: SuperSyncPrivateCfg = usePersisted
    ? {
        ...envConfig,
        accessToken: persisted.accessToken,
        ...(persisted.refreshToken ? { refreshToken: persisted.refreshToken } : {}),
        ...(persisted.expiresAt !== undefined ? { expiresAt: persisted.expiresAt } : {}),
      }
    : envConfig;

  const persist = async (next: SuperSyncPrivateCfg): Promise<void> => {
    current = { ...envConfig, ...tokenFieldsOf(next) };
    await adapter.put(
      STORE_NAMES.META,
      {
        ...tokenFieldsOf(next),
        envAccessToken: cfg.accessToken,
      } satisfies StoredCredentials,
      CREDENTIALS_KEY,
    );
  };

  return {
    load: async () => ({ ...current }),
    setComplete: persist,
    updatePartial: async (updates) => persist({ ...current, ...updates }),
    upsertPartial: async (updates) => persist({ ...current, ...updates }),
    clear: async () => persist({ ...current, accessToken: '' }),
    invalidateInMemoryCache: () => undefined,
  };
};
