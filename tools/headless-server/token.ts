import { randomBytes } from 'node:crypto';
import { timingSafeEqualLenient } from '../../electron/crypto-utils';
import { STORE_NAMES } from '../../src/app/op-log/persistence/db-keys.const';
import type { OpLogDbAdapter } from '../../src/app/op-log/persistence/op-log-db-adapter';

const TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const TOKEN_LENGTH = 32;
const MAX_UNBIASED_BYTE = Math.floor(256 / TOKEN_ALPHABET.length) * TOKEN_ALPHABET.length;
const BEARER_SCHEME = 'bearer';
const HEADLESS_TOKEN_META_KEY = 'headless_rest_api_token';

interface StoredToken {
  token: string;
}

export interface ResolvedToken {
  token: string;
  /** True only when a brand-new token was generated during this start. */
  generated: boolean;
  /** True when SP_HEADLESS_TOKEN supplied the token. */
  fromEnv: boolean;
}

/** Unbiased alphanumeric token, identical to the Electron local REST API generator. */
export const generateHeadlessToken = (): string => {
  let token = '';
  while (token.length < TOKEN_LENGTH) {
    for (const byte of randomBytes(TOKEN_LENGTH)) {
      if (byte >= MAX_UNBIASED_BYTE) continue;
      token += TOKEN_ALPHABET[byte % TOKEN_ALPHABET.length];
      if (token.length === TOKEN_LENGTH) break;
    }
  }
  return token;
};

/**
 * RFC 7235 bearer parser. Mirrors `parseBearerToken` in electron/local-rest-api.ts:
 * scheme is case-insensitive, at least one separating space is required, and the
 * credential is the remainder verbatim.
 */
export const parseBearerToken = (header: string | undefined): string | undefined => {
  if (
    !header ||
    header.length <= BEARER_SCHEME.length ||
    header.slice(0, BEARER_SCHEME.length).toLowerCase() !== BEARER_SCHEME
  ) {
    return undefined;
  }
  let tokenStart = BEARER_SCHEME.length;
  while (tokenStart < header.length && header[tokenStart] === ' ') tokenStart++;
  if (tokenStart === BEARER_SCHEME.length || tokenStart === header.length)
    return undefined;
  return header.slice(tokenStart);
};

export const isTokenValid = (header: string | undefined, expected: string): boolean => {
  const provided = parseBearerToken(header);
  if (provided === undefined) return false;
  return timingSafeEqualLenient(
    Buffer.from(provided, 'utf8'),
    Buffer.from(expected, 'utf8'),
  );
};

/**
 * Token resolution order: SP_HEADLESS_TOKEN → `meta` row → generate and persist.
 * An env token is also persisted, so removing the env var later keeps the same
 * credential instead of silently generating a different one.
 */
export const resolveHeadlessToken = async (
  adapter: OpLogDbAdapter,
  configuredToken: string | undefined,
): Promise<ResolvedToken> => {
  const stored = await adapter.get<StoredToken>(
    STORE_NAMES.META,
    HEADLESS_TOKEN_META_KEY,
  );
  const persistedToken =
    typeof stored?.token === 'string' && stored.token.length > 0
      ? stored.token
      : undefined;

  if (configuredToken) {
    if (persistedToken !== configuredToken) {
      await adapter.put(
        STORE_NAMES.META,
        { token: configuredToken } satisfies StoredToken,
        HEADLESS_TOKEN_META_KEY,
      );
    }
    return { token: configuredToken, generated: false, fromEnv: true };
  }

  if (persistedToken) {
    return { token: persistedToken, generated: false, fromEnv: false };
  }

  const token = generateHeadlessToken();
  await adapter.put(
    STORE_NAMES.META,
    { token } satisfies StoredToken,
    HEADLESS_TOKEN_META_KEY,
  );
  return { token, generated: true, fromEnv: false };
};
