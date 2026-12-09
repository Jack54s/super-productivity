/**
 * Headless op-log write helpers.
 *
 * The headless server deliberately does not instantiate the renderer's
 * OperationLogEffects (they depend on snackbars, timers and Electron IPC).
 * These helpers keep the durable part of that path: a local operation is
 * appended together with the vector-clock increment, then replayed through the
 * same production bulk meta-reducer used by hydration and remote sync.
 */
import { Store } from '@ngrx/store';
import { CURRENT_SCHEMA_VERSION, SUPER_SYNC_CLIENT_ID_REGEX } from '@sp/shared-schema';

import {
  runWithBulkReplayFailureCollector,
  type BulkReplayReducerFailure,
} from '../../src/app/op-log/apply/bulk-replay-failure-collector';

import { MIN_CLIENT_ID_LENGTH } from '../../src/app/op-log/core/operation-log.const';

import { bulkApplyOperations } from '../../src/app/op-log/apply/bulk-hydration.action';
import {
  ActionType,
  EntityType,
  OpType,
  type Operation,
  type OperationLogEntry,
  isFullStateOpType,
} from '../../src/app/op-log/core/operation.types';
import {
  SINGLETON_KEY,
  STORE_NAMES,
} from '../../src/app/op-log/persistence/db-keys.const';
import type { OpLogDbAdapter } from '../../src/app/op-log/persistence/op-log-db-adapter';
import {
  decodeStoredEntry,
  getOpId,
  type StoredOperationLogEntry,
  type VectorClockEntry,
} from '../../src/app/op-log/persistence/operation-log-store-rows';
import { validateOperationPayload } from '../../src/app/op-log/validation/validate-operation-payload';
import { mergeVectorClocks } from '../../src/app/core/util/vector-clock';
import { incrementVectorClock } from '../../src/app/core/util/vector-clock';
import { uuidv7 } from '../../src/app/util/uuid-v7';
import { applyArchiveSideEffects } from './archive-side-effects';
import { throwIfAborted } from './abort';

export interface HeadlessLocalOperationInput {
  actionType: ActionType;
  opType: OpType;
  entityType: EntityType;
  entityId: string;
  entityIds?: string[];
  actionPayload: Record<string, unknown>;
}

// Must match the constraints enforced by `incrementVectorClock` and the
// SuperSync upload contract, otherwise startup succeeds and the first write
// throws (vector clock) or the server rejects every op (client id regex).
const isNonEmptyClientId = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length >= MIN_CLIENT_ID_LENGTH &&
  SUPER_SYNC_CLIENT_ID_REGEX.test(value);

/**
 * Gets (or creates) the stable client id used both for local op authorship and
 * for SuperSync's `excludeClient` download filter. Losing it would make the
 * server re-deliver this device's own ops forever.
 */
export const ensureHeadlessClientId = async (
  adapter: OpLogDbAdapter,
  configuredClientId: string | undefined,
): Promise<string> => {
  const stored = await adapter.get<unknown>(STORE_NAMES.CLIENT_ID, SINGLETON_KEY);
  const existing = isNonEmptyClientId(stored)
    ? stored
    : stored && typeof stored === 'object'
      ? Object.values(stored as Record<string, unknown>).find(isNonEmptyClientId)
      : undefined;

  if (configuredClientId && !isNonEmptyClientId(configuredClientId)) {
    throw new Error(
      `SP_SUPERSYNC_CLIENT_ID must be at least ${MIN_CLIENT_ID_LENGTH} characters ` +
        'and match the SuperSync client id format',
    );
  }

  const clientId = configuredClientId ?? existing ?? `H_${uuidv7()}`;
  if (clientId !== existing) {
    await adapter.put(STORE_NAMES.CLIENT_ID, clientId, SINGLETON_KEY);
  }
  return clientId;
};

export const loadHeadlessVectorClock = async (
  adapter: OpLogDbAdapter,
): Promise<Record<string, number>> => {
  const entry = await adapter.get<VectorClockEntry>(
    STORE_NAMES.VECTOR_CLOCK,
    SINGLETON_KEY,
  );
  return entry?.clock ?? {};
};

export const persistHeadlessVectorClock = async (
  adapter: OpLogDbAdapter,
  clock: Record<string, number>,
): Promise<void> => {
  await adapter.put(
    STORE_NAMES.VECTOR_CLOCK,
    { clock, lastUpdate: Date.now() },
    SINGLETON_KEY,
  );
};

/**
 * Atomically appends a local op and installs its incremented vector clock.
 * The store replay happens after the durable write; a replay failure is
 * recoverable by restarting the process and rehydrating from the op-log.
 */
export const appendLocalOperation = async (
  adapter: OpLogDbAdapter,
  clientId: string,
  input: HeadlessLocalOperationInput,
  signal?: AbortSignal,
): Promise<Operation> => {
  throwIfAborted(signal);
  const operation = await adapter.transaction(
    [STORE_NAMES.OPS, STORE_NAMES.VECTOR_CLOCK],
    'readwrite',
    async (tx) => {
      const clockEntry = await tx.get<VectorClockEntry>(
        STORE_NAMES.VECTOR_CLOCK,
        SINGLETON_KEY,
      );
      const vectorClock = incrementVectorClock(clockEntry?.clock ?? {}, clientId);
      const op: Operation = {
        id: uuidv7(),
        actionType: input.actionType,
        opType: input.opType,
        entityType: input.entityType,
        entityId: input.entityId,
        ...(input.entityIds ? { entityIds: input.entityIds } : {}),
        payload: { actionPayload: input.actionPayload, entityChanges: [] },
        clientId,
        vectorClock,
        timestamp: Date.now(),
        schemaVersion: CURRENT_SCHEMA_VERSION,
      };

      const validation = validateOperationPayload(op);
      if (!validation.success) {
        throw new Error(`Invalid headless operation: ${validation.error ?? 'unknown'}`);
      }

      // Check inside the transaction too: the HTTP 504 can fire between the
      // caller's last guard and this write. This does not make a write fully
      // idempotent (an abort after commit cannot be rolled back), but it
      // closes the avoidable window before the durable append.
      throwIfAborted(signal);
      await tx.add(STORE_NAMES.OPS, {
        op,
        appliedAt: Date.now(),
        source: 'local',
      });
      await tx.put(
        STORE_NAMES.VECTOR_CLOCK,
        { clock: vectorClock, lastUpdate: Date.now() },
        SINGLETON_KEY,
      );
      return op;
    },
  );
  return operation;
};

/**
 * Stores remote ops as PENDING, replays them through the production
 * meta-reducer, applies their archive side effects, and only then marks them
 * applied — mirroring OperationApplierService. If any step throws, the op
 * stays pending: it is not treated as a duplicate on the next pull (pending
 * rows are re-applied), so a crashed/failed apply is retried instead of being
 * silently lost while the cursor advances.
 *
 * Duplicate op ids from an already-applied delivery are skipped so a cursor
 * reset stays idempotent.
 */
export const appendAndApplyRemoteOperations = async (
  adapter: OpLogDbAdapter,
  store: Store,
  clientId: string,
  operations: Operation[],
  signal?: AbortSignal,
): Promise<number> => {
  if (operations.length === 0) return 0;
  throwIfAborted(signal);

  const stored = await adapter.getAll<Record<string, unknown>>(STORE_NAMES.OPS);
  // getOpId() expects the stored `op` field, not the whole row. Passing the
  // row produced `{ undefined }`, so every redelivered op was treated as new
  // and re-adding it hit the ops.op_id unique index (cursor-reset recovery was
  // broken).
  //
  // Only rows already marked `applied` are treated as done. A row left
  // `pending`/`archive_pending`/`failed` by a previous crashed or failed apply
  // MUST be re-processed when the op is delivered again; skipping it by id
  // would strand it forever while the cursor moves past it. This is the
  // headless equivalent of production's pending-remote-op recovery.
  const appliedIds = new Set<string>();
  const retryableSeqById = new Map<string, number>();
  const reducerCommittedIds = new Set<string>();
  for (const row of stored) {
    const entry = row as unknown as StoredOperationLogEntry;
    const op = entry.op;
    if (!op || typeof op !== 'object' || entry.source !== 'remote') continue;
    const id = getOpId(op);
    if (entry.applicationStatus === 'applied') {
      appliedIds.add(id);
    } else {
      retryableSeqById.set(id, entry.seq);
      // archive_pending means reducers already committed; only the archive
      // side effect needs retrying. pending/failed need a full reducer replay.
      if (entry.applicationStatus === 'archive_pending') {
        reducerCommittedIds.add(id);
      }
    }
  }

  const toProcess = operations.filter((op) => !appliedIds.has(op.id));
  if (toProcess.length === 0) return 0;

  // A full-state import replaces the whole store. Applying it while local
  // ops are still unsynced would silently destroy those local changes (there
  // is no production SyncImportFilter/conflict UI in headless). Fail closed.
  // Check only ops we are about to apply: a full-state row already applied was
  // already accepted, so re-delivery after a cursor reset must not re-reject.
  if (toProcess.some((op) => isFullStateOpType(op.opType))) {
    const pending = await loadUnsyncedLocalOperations(adapter);
    if (pending.length > 0) {
      throw new Error(
        `SuperSync sent a full-state op while ${pending.length} local op(s) are ` +
          'unresolved; refusing to overwrite them (conflict)',
      );
    }
  }

  let mergedClock = await loadHeadlessVectorClock(adapter);
  for (const op of toProcess) {
    mergedClock = mergeVectorClocks(mergedClock, op.vectorClock);
  }

  // Persist NEW ops as pending FIRST so a crash leaves a retryable row. Ops
  // already present as pending/archive_pending/failed reuse their row instead
  // of being inserted (ops.op_id is unique).
  const seqByOpId = await adapter.transaction(
    [STORE_NAMES.OPS, STORE_NAMES.VECTOR_CLOCK],
    'readwrite',
    async (tx) => {
      const seqs = new Map<string, number>(retryableSeqById);
      for (const op of toProcess) {
        if (!seqs.has(op.id)) {
          const seq = await tx.add(STORE_NAMES.OPS, {
            op,
            appliedAt: Date.now(),
            source: 'remote',
            syncedAt: Date.now(),
            applicationStatus: 'pending',
          });
          seqs.set(op.id, seq);
        }
      }
      await tx.put(
        STORE_NAMES.VECTOR_CLOCK,
        { clock: mergedClock, lastUpdate: Date.now() },
        SINGLETON_KEY,
      );
      return seqs;
    },
  );

  // Reducers first, with the same failure collector production uses. Without
  // it reducerFailureGuard swallows errors and we would mark a no-op applied.
  // `newOps` plus previously `pending` rows still need their reducers; a row
  // already at `archive_pending` had its reducers committed and only needs the
  // archive side effect retried (production uses skipReducerDispatch for this).
  const reducerOps = toProcess.filter((op) => !reducerCommittedIds.has(op.id));
  const failures: BulkReplayReducerFailure[] = [];
  if (reducerOps.length > 0) {
    throwIfAborted(signal);
    runWithBulkReplayFailureCollector(
      (failure) => failures.push(failure),
      () =>
        store.dispatch(
          bulkApplyOperations({ operations: reducerOps, localClientId: clientId }),
        ),
    );
  }
  throwIfAborted(signal);

  // bulkOperationsMetaReducer keeps replaying after a normal reducer failure,
  // so the successful ops in the batch DID change the store. Marking the whole
  // batch `failed` would make the next pull re-apply those successes.
  // Exception: a full-state failure returns the pre-batch state for the whole
  // batch (see bulk-hydration.meta-reducer), so in that case all rows must be
  // retried. Archive side effects must also skip reducer-failed ops.
  let appliedOps = toProcess;
  if (failures.length > 0) {
    const failedIds = new Set(failures.map((failure) => failure.op.id));
    const messages = failures.map((failure) => failure.error.message).join('; ');
    if (failures.some((failure) => isFullStateOpType(failure.op.opType))) {
      await markRemoteOpsFailed(adapter, seqByOpId.values());
      throw new Error(`Remote op reducer replay failed: ${messages}`);
    }
    const failedSeqs = [...failedIds]
      .map((id) => seqByOpId.get(id))
      .filter((seq): seq is number => seq !== undefined);
    await markRemoteOpsFailed(adapter, failedSeqs);
    appliedOps = toProcess.filter((op) => !failedIds.has(op.id));
    const succeededSeqs = appliedOps
      .map((op) => seqByOpId.get(op.id))
      .filter((seq): seq is number => seq !== undefined);
    // The successful reducers already ran, so their archive side effects must
    // be committed BEFORE the rows are marked applied. Otherwise the next pull
    // skips them by id and source=archived misses the change until a restart.
    try {
      await applyArchiveSideEffects(adapter, store, appliedOps);
    } catch (error) {
      await markRemoteOpsPendingRetry(adapter, succeededSeqs);
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Remote op reducer replay failed: ${messages}; archive side effects failed: ${detail}`,
      );
    }
    await markRemoteOpsApplied(adapter, succeededSeqs);
    throw new Error(`Remote op reducer replay failed: ${messages}`);
  }

  // Archive side effects run AFTER the batch reducers, matching production's
  // ArchiveOperationHandler (so tag deletes in the same batch are reflected).
  // The helper is idempotent (id-keyed writes/overwrites, never additive), so
  // re-running it on an archive_pending retry is safe. If it fails, keep the
  // ops at archive_pending so the next pull retries only this step.
  const appliedSeqs = appliedOps
    .map((op) => seqByOpId.get(op.id))
    .filter((seq): seq is number => seq !== undefined);
  try {
    await applyArchiveSideEffects(adapter, store, appliedOps);
  } catch (error) {
    await markRemoteOpsPendingRetry(adapter, appliedSeqs);
    throw error;
  }

  await markRemoteOpsApplied(adapter, appliedSeqs);
  return appliedOps.length;
};

/** Marks stored remote rows with a new applicationStatus by their seq ids. */
const setRemoteOpStatus = async (
  adapter: OpLogDbAdapter,
  seqs: Iterable<number>,
  status: 'pending' | 'archive_pending' | 'applied' | 'failed',
): Promise<void> => {
  const wanted = new Set(seqs);
  if (wanted.size === 0) return;
  const rows = await adapter.getAll<Record<string, unknown>>(STORE_NAMES.OPS);
  const updates = rows
    .map((row) => row as unknown as StoredOperationLogEntry)
    .filter((row) => wanted.has(row.seq));
  if (updates.length === 0) return;
  await adapter.transaction([STORE_NAMES.OPS], 'readwrite', async (tx) => {
    for (const row of updates) {
      await tx.put(STORE_NAMES.OPS, { ...row, applicationStatus: status }, row.seq);
    }
  });
};

export const markRemoteOpsApplied = (
  adapter: OpLogDbAdapter,
  seqs: Iterable<number>,
): Promise<void> => setRemoteOpStatus(adapter, seqs, 'applied');

export const markRemoteOpsFailed = (
  adapter: OpLogDbAdapter,
  seqs: Iterable<number>,
): Promise<void> => setRemoteOpStatus(adapter, seqs, 'failed');

const markRemoteOpsPendingRetry = (
  adapter: OpLogDbAdapter,
  seqs: Iterable<number>,
): Promise<void> => setRemoteOpStatus(adapter, seqs, 'archive_pending');

/** Local regular ops that have not been acknowledged by SuperSync yet. */
export const loadUnsyncedLocalOperations = async (
  adapter: OpLogDbAdapter,
): Promise<OperationLogEntry[]> => {
  const rows = await adapter.getAll<Record<string, unknown>>(STORE_NAMES.OPS);
  return rows
    .map((row) => decodeStoredEntry(row as never))
    .filter(
      (entry) =>
        entry.source === 'local' &&
        entry.syncedAt === undefined &&
        entry.rejectedAt === undefined &&
        entry.reducerRejectedAt === undefined &&
        !isFullStateOpType(entry.op.opType),
    );
};

/** Marks successfully uploaded local ops as synced without touching remote ops. */
export const markLocalOpsSynced = async (
  adapter: OpLogDbAdapter,
  opIds: string[],
): Promise<number> => {
  if (opIds.length === 0) return 0;
  const wanted = new Set(opIds);
  const rows = await adapter.getAll<StoredOperationLogEntry>(STORE_NAMES.OPS);
  const toMark = rows.filter((row) => wanted.has(getOpId(row.op)));
  if (toMark.length === 0) return 0;

  const syncedAt = Date.now();
  await adapter.transaction([STORE_NAMES.OPS], 'readwrite', async (tx) => {
    for (const row of toMark) {
      await tx.put(STORE_NAMES.OPS, { ...row, syncedAt }, row.seq);
    }
  });
  return toMark.length;
};

/** Marks a local op as reducer-rejected so it is not uploaded or replayed. */
export const markLocalOpReducerRejected = async (
  adapter: OpLogDbAdapter,
  opId: string,
): Promise<void> => {
  const rows = await adapter.getAll<StoredOperationLogEntry>(STORE_NAMES.OPS);
  const row = rows.find((candidate) => getOpId(candidate.op) === opId);
  if (!row) return;
  await adapter.put(STORE_NAMES.OPS, { ...row, reducerRejectedAt: Date.now() }, row.seq);
};

/**
 * Marks local ops the server permanently rejected so they stop being retried
 * on every subsequent write. Without this, a single rejected op makes every
 * later `sync.ok` false forever.
 */
export const markLocalOpsRejected = async (
  adapter: OpLogDbAdapter,
  opIds: string[],
): Promise<number> => {
  if (opIds.length === 0) return 0;
  const wanted = new Set(opIds);
  const rows = await adapter.getAll<StoredOperationLogEntry>(STORE_NAMES.OPS);
  const toMark = rows.filter(
    (row) =>
      row.source === 'local' && row.syncedAt === undefined && wanted.has(getOpId(row.op)),
  );
  if (toMark.length === 0) return 0;

  const rejectedAt = Date.now();
  await adapter.transaction([STORE_NAMES.OPS], 'readwrite', async (tx) => {
    for (const row of toMark) {
      await tx.put(STORE_NAMES.OPS, { ...row, rejectedAt }, row.seq);
    }
  });
  return toMark.length;
};
