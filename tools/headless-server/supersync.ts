/**
 * Node-side SuperSync bridge for the headless server.
 *
 * It reuses the package's SuperSyncProvider (and therefore the production
 * request/retry/validation semantics) but supplies headless implementations for
 * browser localStorage, credentials and platform flags. Remote operations are
 * persisted into the same SQLite op-log and replayed through the same
 * bulkApplyOperations meta-reducer as hydration.
 */
import { Store } from '@ngrx/store';
import { NOOP_SYNC_LOGGER, planUploadLastServerSeqUpdate } from '@sp/sync-core';
import {
  SUPER_SYNC_DEFAULT_BASE_URL,
  SuperSyncProvider,
  type SuperSyncDeps,
} from '@sp/sync-providers/super-sync';
import type { NativeHttpExecutor } from '@sp/sync-providers/http';
import type { SyncOperation } from '@sp/sync-providers/provider-types';

import {
  DOWNLOAD_PAGE_SIZE,
  MAX_DOWNLOAD_ITERATIONS,
  MAX_OPS_PER_UPLOAD_REQUEST,
} from '../../src/app/op-log/core/operation-log.const';
import type { Operation } from '../../src/app/op-log/core/operation.types';
import type { OpLogDbAdapter } from '../../src/app/op-log/persistence/op-log-db-adapter';
import { NodeLocalStorage } from '../../src/app/op-log/persistence/node-local-storage';
import { OperationEncryptionService } from '../../src/app/op-log/sync/operation-encryption.service';
import { assertOpsEncryptedWhenExpected } from '../../src/app/op-log/sync/assert-ops-encryption-expected';
import { syncOpToOperation } from '../../src/app/op-log/sync/operation-sync.util';
import {
  validateCaptureClaimResponse,
  validateCaptureConnectCodeResponse,
  validateCaptureGrantsResponse,
  validateCaptureTokenResponse,
  validateDeleteAllDataResponse,
  validateDevicesResponse,
  validateOpDownloadResponse,
  validateOpUploadResponse,
  validateReplaceTokenResponse,
  validateRestorePointsResponse,
  validateRestoreSnapshotResponse,
  validateSnapshotUploadResponse,
} from '../../src/app/op-log/sync-providers/super-sync/response-validators';
import { combineAbortSignals, sleepWithAbort, throwIfAborted } from './abort';
import type { HeadlessSuperSyncConfig } from './config';
import { createCredentialStore } from './credential-store';
import {
  appendAndApplyRemoteOperations,
  loadUnsyncedLocalOperations,
  markLocalOpsRejected,
  markLocalOpsSynced,
} from './ops';

export interface HeadlessSyncResult {
  enabled: boolean;
  /** False only when the HTTP layer converts a thrown sync error into a result. */
  ok?: boolean;
  error?: string;
  uploadedOps: number;
  downloadedOps: number;
  appliedOps: number;
  lastServerSeq?: number;
}

export const SYNC_DISABLED_RESULT: HeadlessSyncResult = {
  enabled: false,
  uploadedOps: 0,
  downloadedOps: 0,
  appliedOps: 0,
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * `assertOpsEncryptedWhenExpected` only checks plaintext ops when encryption is
 * locally enabled. If the server sends an encrypted op while headless has no
 * key (config mismatch), decrypting is impossible and applying the ciphertext
 * verbatim would corrupt state — fail closed instead.
 */
const assertDecryptable = (
  ops: readonly SyncOperation[],
  encryptKey: string | undefined,
): void => {
  const encrypted = ops.find((op) => op.isPayloadEncrypted === true);
  if (encrypted && !encryptKey) {
    throw new Error(
      `Received encrypted op ${encrypted.id} (isPayloadEncrypted=true) but no ` +
        'SP_SUPERSYNC_ENCRYPTION_KEY is configured; refusing to apply ciphertext',
    );
  }
};

export class HeadlessSuperSync {
  private readonly _provider: SuperSyncProvider | null;
  private readonly _encryption = new OperationEncryptionService();
  /**
   * The provider is constructed once, but the HTTP signal is per request.
   * The headless lock serializes sync calls, so a single current-signal slot
   * is sufficient; `_withRequestSignal` restores it on nested calls.
   */
  private _requestSignal: AbortSignal | undefined;

  private constructor(
    private readonly _config: HeadlessSuperSyncConfig,
    private readonly _adapter: OpLogDbAdapter,
    private readonly _store: Store,
    private readonly _clientId: string,
    private readonly _credentialStore: Awaited<ReturnType<typeof createCredentialStore>>,
  ) {
    this._provider = this._config.enabled ? this._createProvider() : null;
  }

  /** Loads any provider-refreshed credentials before constructing the provider. */
  static async create(
    config: HeadlessSuperSyncConfig,
    adapter: OpLogDbAdapter,
    store: Store,
    clientId: string,
  ): Promise<HeadlessSuperSync> {
    const credentialStore = await createCredentialStore(config, adapter);
    return new HeadlessSuperSync(config, adapter, store, clientId, credentialStore);
  }

  get enabled(): boolean {
    return this._provider !== null;
  }

  private async _withRequestSignal<T>(
    signal: AbortSignal | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    const previous = this._requestSignal;
    this._requestSignal = signal;
    try {
      return await work();
    } finally {
      this._requestSignal = previous;
    }
  }

  /** Downloads SuperSync ops and applies them before the /tasks response. */
  async pull(signal?: AbortSignal): Promise<HeadlessSyncResult> {
    return await this._withRequestSignal(signal, () => this._pull(signal));
  }

  private async _pull(signal: AbortSignal | undefined): Promise<HeadlessSyncResult> {
    const provider = this._provider;
    if (!provider || !(await provider.isReady())) {
      if (provider) throw new Error('SuperSync is not configured');
      return { ...SYNC_DISABLED_RESULT };
    }

    const encryptKey = this._encryptKeyOrThrow();
    let sinceSeq = await provider.getLastServerSeq();
    // Never advance past the last seq actually downloaded. Advancing to
    // `latestSeq` while `hasMore` is true would make the remaining ops
    // permanently unreachable (cursor would skip them next pull).
    let checkpoint = sinceSeq;
    let lastResponseLatestSeq = sinceSeq;
    let fullyDownloaded = false;
    let downloadedOps = 0;
    let appliedOps = 0;

    for (let page = 0; page < MAX_DOWNLOAD_ITERATIONS; page++) {
      throwIfAborted(signal);
      const response = await provider.downloadOps(
        sinceSeq,
        this._clientId,
        DOWNLOAD_PAGE_SIZE,
      );

      if (response.gapDetected) {
        throw new Error(
          'SuperSync reported a sequence gap. Headless recovery is not implemented; ' +
            'do not use these tasks until the cursor is repaired.',
        );
      }

      let syncOps = response.ops.map((entry) => entry.op);
      assertOpsEncryptedWhenExpected(syncOps, this._config.isEncryptionEnabled);
      assertDecryptable(syncOps, encryptKey);
      if (encryptKey) {
        syncOps = await this._encryption.decryptOperations(syncOps, encryptKey);
      }

      const operations: Operation[] = syncOps.map(syncOpToOperation);
      downloadedOps += operations.length;
      throwIfAborted(signal);
      appliedOps += await appendAndApplyRemoteOperations(
        this._adapter,
        this._store,
        this._clientId,
        operations,
        signal,
      );

      const lastOpSeq = response.ops.at(-1)?.serverSeq;
      lastResponseLatestSeq = response.latestSeq;
      if (lastOpSeq !== undefined) {
        checkpoint = Math.max(checkpoint, lastOpSeq);
      }

      if (!response.hasMore) {
        fullyDownloaded = true;
        break;
      }
      if (lastOpSeq === undefined || lastOpSeq <= sinceSeq) {
        throw new Error('SuperSync returned a non-progressing download page');
      }
      sinceSeq = lastOpSeq;
    }

    // `latestSeq` is only safe as a checkpoint once the server says there is
    // nothing more to download. Otherwise ops beyond the last fetched page
    // would be skipped forever.
    if (fullyDownloaded) {
      checkpoint = Math.max(checkpoint, lastResponseLatestSeq);
    }
    throwIfAborted(signal);
    await provider.setLastServerSeq(checkpoint);
    return {
      enabled: true,
      uploadedOps: 0,
      downloadedOps,
      appliedOps,
      lastServerSeq: checkpoint,
    };
  }

  /** Uploads this device's pending local ops. */
  async uploadPending(signal?: AbortSignal): Promise<HeadlessSyncResult> {
    return await this._withRequestSignal(signal, () => this._uploadPending(signal));
  }

  private async _uploadPending(
    signal: AbortSignal | undefined,
  ): Promise<HeadlessSyncResult> {
    const provider = this._provider;
    if (!provider || !(await provider.isReady())) {
      if (provider) throw new Error('SuperSync is not configured');
      return { ...SYNC_DISABLED_RESULT };
    }

    const entries = await loadUnsyncedLocalOperations(this._adapter);
    if (entries.length === 0) {
      return {
        enabled: true,
        uploadedOps: 0,
        downloadedOps: 0,
        appliedOps: 0,
        lastServerSeq: await provider.getLastServerSeq(),
      };
    }

    const encryptKey = this._encryptKeyOrThrow();
    let uploadedOps = 0;
    let appliedOps = 0;
    let currentHighestSeq = await provider.getLastServerSeq();
    const rejectedIds: string[] = [];

    // The server caps an upload at SUPER_SYNC_MAX_OPS_PER_UPLOAD and the app
    // intentionally uploads in smaller chunks. A single oversized request
    // would be rejected forever once pending ops exceed the cap.
    for (let offset = 0; offset < entries.length; offset += MAX_OPS_PER_UPLOAD_REQUEST) {
      throwIfAborted(signal);
      const chunk = entries.slice(offset, offset + MAX_OPS_PER_UPLOAD_REQUEST);
      let syncOps: SyncOperation[] = chunk.map((entry) => ({
        id: entry.op.id,
        clientId: entry.op.clientId,
        actionType: entry.op.actionType,
        opType: entry.op.opType,
        entityType: entry.op.entityType,
        ...(entry.op.entityId ? { entityId: entry.op.entityId } : {}),
        ...(entry.op.entityIds ? { entityIds: entry.op.entityIds } : {}),
        payload: entry.op.payload,
        vectorClock: entry.op.vectorClock,
        timestamp: entry.op.timestamp,
        schemaVersion: entry.op.schemaVersion,
      }));
      if (encryptKey) {
        syncOps = await this._encryption.encryptOperations(syncOps, encryptKey);
      }

      const response = await provider.uploadOps(
        syncOps,
        this._clientId,
        currentHighestSeq,
      );

      const acceptedIds = response.results
        .filter((result) => result.accepted)
        .map((result) => result.opId);
      uploadedOps += await markLocalOpsSynced(this._adapter, acceptedIds);

      const chunkRejected = response.results
        .filter((result) => !result.accepted)
        .map((result) => result.opId);
      rejectedIds.push(...chunkRejected);
      // Mark permanently rejected ops so they stop being retried on every write.
      await markLocalOpsRejected(this._adapter, chunkRejected);

      const piggyback = response.newOps ?? [];
      if (piggyback.length > 0) {
        let piggybackOps = piggyback.map((entry) => entry.op);
        assertOpsEncryptedWhenExpected(piggybackOps, this._config.isEncryptionEnabled);
        assertDecryptable(piggybackOps, encryptKey);
        if (encryptKey) {
          piggybackOps = await this._encryption.decryptOperations(
            piggybackOps,
            encryptKey,
          );
        }
        throwIfAborted(signal);
        appliedOps += await appendAndApplyRemoteOperations(
          this._adapter,
          this._store,
          this._clientId,
          piggybackOps.map(syncOpToOperation),
          signal,
        );
      }

      const plan = planUploadLastServerSeqUpdate({
        currentHighestReceivedSeq: currentHighestSeq,
        responseLatestSeq: response.latestSeq,
        hasMorePiggyback: response.hasMorePiggyback === true,
        piggybackServerSeqs: piggyback.map((entry) => entry.serverSeq),
      });
      currentHighestSeq = plan.seqToStore;
      await provider.setLastServerSeq(currentHighestSeq);
    }

    if (rejectedIds.length > 0) {
      throw new Error(
        `${rejectedIds.length} local op(s) were permanently rejected by SuperSync ` +
          'and marked rejected; they need conflict resolution',
      );
    }

    return {
      enabled: true,
      uploadedOps,
      downloadedOps: 0,
      appliedOps,
      lastServerSeq: currentHighestSeq,
    };
  }

  /** Write path: upload first, then poll the remote head regardless of upload outcome. */
  async afterWrite(signal?: AbortSignal): Promise<HeadlessSyncResult> {
    return await this._withRequestSignal(signal, () => this._afterWrite(signal));
  }

  private async _afterWrite(
    signal: AbortSignal | undefined,
  ): Promise<HeadlessSyncResult> {
    if (!this._provider) return { ...SYNC_DISABLED_RESULT };

    let uploadResult: HeadlessSyncResult | undefined;
    let uploadError: unknown;
    try {
      uploadResult = await this._uploadPending(signal);
    } catch (error) {
      throwIfAborted(signal);
      uploadError = error;
    }

    throwIfAborted(signal);
    let pullResult: HeadlessSyncResult;
    try {
      pullResult = await this._pull(signal);
    } catch (error) {
      throwIfAborted(signal);
      if (uploadError) {
        throw new Error(
          `SuperSync upload failed (${errorMessage(uploadError)}); pull failed (${errorMessage(error)})`,
        );
      }
      throw error;
    }

    if (uploadError) throw uploadError;
    return {
      enabled: true,
      uploadedOps: uploadResult?.uploadedOps ?? 0,
      downloadedOps: pullResult.downloadedOps,
      appliedOps: (uploadResult?.appliedOps ?? 0) + pullResult.appliedOps,
      lastServerSeq: pullResult.lastServerSeq,
    };
  }

  private _encryptKeyOrThrow(): string | undefined {
    if (!this._config.isEncryptionEnabled) return undefined;
    if (!this._config.encryptKey) {
      throw new Error(
        'SuperSync encryption is enabled but SP_SUPERSYNC_ENCRYPTION_KEY is missing',
      );
    }
    return this._config.encryptKey;
  }

  private _createProvider(): SuperSyncProvider {
    const storageAdapter = new NodeLocalStorage(this._config.cursorPath);
    const credentialStore = this._credentialStore;

    const deps: SuperSyncDeps = {
      // The headless process has no UI; provider-level logs stay quiet. Sync
      // errors are surfaced to the HTTP caller instead.
      logger: NOOP_SYNC_LOGGER,
      platformInfo: {
        isNativePlatform: false,
        isAndroidWebView: false,
        isIosNative: false,
        isElectron: false,
      },
      // Wrap the provider fetch so its own 75s AbortSignal is combined with
      // the HTTP request signal. Without this the provider keeps downloading
      // after the client already got a 504, and the headless lock is released
      // while a background apply is still in flight.
      webFetch: (() => {
        const baseFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);
        const wrapped: typeof fetch = (input, init) => {
          const combined = combineAbortSignals(
            this._requestSignal,
            init?.signal ?? undefined,
          );
          if (!combined || combined === init?.signal) {
            return baseFetch(input, init);
          }
          return baseFetch(input, { ...init, signal: combined });
        };
        return wrapped;
      }) satisfies SuperSyncDeps['webFetch'],
      // Retry backoff must also be interruptible; otherwise a 504 can be
      // followed by 1s/2s of retry sleep before the sync call finally unwinds.
      webRequestRetryDelay: (ms: number) => sleepWithAbort(ms, this._requestSignal),
      nativeHttpExecutor: (async () => {
        throw new Error('Native HTTP executor is unavailable in headless mode');
      }) satisfies NativeHttpExecutor,
      credentialStore,
      storage: {
        getLastServerSeq: (key) => {
          const raw = storageAdapter.getItem(key);
          if (raw === null || raw === '') return null;
          const value = Number.parseInt(raw, 10);
          return Number.isFinite(value) ? value : null;
        },
        setLastServerSeq: (key, value) => storageAdapter.setItem(key, String(value)),
        removeLastServerSeq: (key) => storageAdapter.removeItem(key),
      },
      responseValidators: {
        validateOpUpload: validateOpUploadResponse,
        validateOpDownload: validateOpDownloadResponse,
        validateSnapshotUpload: validateSnapshotUploadResponse,
        validateRestorePoints: validateRestorePointsResponse,
        validateRestoreSnapshot: validateRestoreSnapshotResponse,
        validateDeleteAllData: validateDeleteAllDataResponse,
        validateDevices: validateDevicesResponse,
        validateReplaceToken: validateReplaceTokenResponse,
        validateCaptureClaim: validateCaptureClaimResponse,
        validateCaptureGrants: validateCaptureGrantsResponse,
        validateCaptureConnectCode: validateCaptureConnectCodeResponse,
        validateCaptureToken: validateCaptureTokenResponse,
      } as unknown as SuperSyncDeps['responseValidators'],
      defaultBaseUrl: this._config.baseUrl ?? SUPER_SYNC_DEFAULT_BASE_URL,
      ...(this._config.appVersion ? { appVersion: this._config.appVersion } : {}),
    };

    return new SuperSyncProvider(deps);
  }
}
