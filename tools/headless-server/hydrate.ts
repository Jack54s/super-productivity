/**
 * Minimal Node hydration: snapshot → loadAllData → tail ops → bulk replay.
 *
 * This is the same core sequence as OperationLogHydratorService, minus the
 * browser-only migration/recovery/snackbar machinery. It intentionally keeps
 * the production META_REDUCERS chain, because bulkApplyOperations is a
 * meta-reducer action and replay order is load-bearing.
 */
import { Store } from '@ngrx/store';
import {
  CURRENT_SCHEMA_VERSION,
  migrateOperation,
  migrateState,
  type OperationLike,
} from '@sp/shared-schema';

import { bulkApplyOperations } from '../../src/app/op-log/apply/bulk-hydration.action';
import {
  runWithBulkReplayFailureCollector,
  type BulkReplayReducerFailure,
} from '../../src/app/op-log/apply/bulk-replay-failure-collector';
import { runWithLoadAllDataFailureCollector } from '../../src/app/op-log/apply/load-all-data-failure-guard.meta-reducer';
import {
  isFullStateOpType,
  type Operation,
  type OperationLogEntry,
} from '../../src/app/op-log/core/operation.types';
import {
  SINGLETON_KEY,
  STORE_NAMES,
} from '../../src/app/op-log/persistence/db-keys.const';
import type { OpLogDbAdapter } from '../../src/app/op-log/persistence/op-log-db-adapter';
import {
  decodeStoredEntry,
  type StoredOperationLogEntry,
} from '../../src/app/op-log/persistence/operation-log-store-rows';
import { withoutReducerRejected } from '../../src/app/op-log/persistence/without-reducer-rejected.util';
import { loadAllData } from '../../src/app/root-store/meta/load-all-data.action';
import { applyArchiveSideEffects } from './archive-side-effects';
import {
  loadUnsyncedLocalOperations,
  markLocalOpReducerRejected,
  markRemoteOpsApplied,
  markRemoteOpsFailed,
} from './ops';

export interface HeadlessHydrationResult {
  hadSnapshot: boolean;
  snapshotSeq: number;
  replayedOps: number;
  schemaMigrated: boolean;
}

interface StoredSnapshot {
  state: unknown;
  lastAppliedOpSeq: number;
  schemaVersion?: number;
}

const readSnapshotVersion = (snapshot: StoredSnapshot): number =>
  snapshot.schemaVersion ?? 1;

/**
 * Legacy operations without `schemaVersion` are v1. A malformed stored version
 * is treated as current so one bad row cannot abort the whole hydration; this
 * mirrors the production hydrator's lenient stored-op boundary.
 */
const readOperationVersion = (op: Operation): number => {
  const raw = (op as { schemaVersion?: unknown }).schemaVersion;
  if (raw === undefined) return 1;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    return CURRENT_SCHEMA_VERSION;
  }
  return raw;
};

const migrateOperationsForReplay = (entries: OperationLogEntry[]): Operation[] => {
  const operations: Operation[] = [];

  for (const entry of entries) {
    const version = readOperationVersion(entry.op);
    if (version > CURRENT_SCHEMA_VERSION) {
      throw new Error(
        `headless op ${entry.op.id} has schemaVersion ${version} newer than ` +
          `current ${CURRENT_SCHEMA_VERSION}; upgrade headless before replaying`,
      );
    }

    const op = { ...entry.op, schemaVersion: version } as Operation;
    if (version === CURRENT_SCHEMA_VERSION) {
      operations.push(op);
      continue;
    }

    const result = migrateOperation(
      op as unknown as OperationLike,
      CURRENT_SCHEMA_VERSION,
    );
    if (!result.success) {
      throw new Error(
        `headless op ${entry.op.id} schema migration failed: ${result.error ?? 'unknown error'}`,
      );
    }

    const migrated =
      result.data === null
        ? []
        : Array.isArray(result.data)
          ? result.data
          : [result.data];
    for (const candidate of migrated) {
      operations.push({
        ...op,
        ...candidate,
        schemaVersion: CURRENT_SCHEMA_VERSION,
      } as Operation);
    }
  }

  return operations;
};

const extractFullState = (op: Operation): unknown | undefined => {
  if (!isFullStateOpType(op.opType) || !op.payload || typeof op.payload !== 'object') {
    return undefined;
  }
  const payload = op.payload as { appDataComplete?: unknown };
  return 'appDataComplete' in payload ? payload.appDataComplete : payload;
};

const loadClientId = async (adapter: OpLogDbAdapter): Promise<string | undefined> => {
  const stored = await adapter.get<unknown>(STORE_NAMES.CLIENT_ID, SINGLETON_KEY);
  if (typeof stored === 'string') return stored;
  if (stored && typeof stored === 'object') {
    const candidate = stored as { clientId?: unknown; id?: unknown };
    if (typeof candidate.clientId === 'string') return candidate.clientId;
    if (typeof candidate.id === 'string') return candidate.id;
  }
  return undefined;
};

/**
 * Production's retryFailedRemoteOps() equivalent for headless. The snapshot
 * may already cover a batch whose archive handler failed on the desktop client:
 * its reducer effect is in the snapshot, the row stays archive_pending/failed,
 * and the tail (seq > snapshotSeq) is empty — without this drain the archive
 * tables never get the change and the row is stuck forever. We scan the WHOLE
 * op-log, skip reducer dispatch (the effect is already in state), and re-run
 * only the archive side effects. Rows already checkpointed to `applied` by the
 * tail replay above are excluded, so this pass is idempotent.
 */
const retryUnfinishedArchiveOps = async (
  adapter: OpLogDbAdapter,
  store: Store,
): Promise<void> => {
  const rows = await adapter.getAll<Record<string, unknown>>(STORE_NAMES.OPS);
  // Only archive_pending is safe to drain here: in both headless and the
  // renderer it means "reducers already committed, archive handler still
  // owes a write". A `failed` row is ambiguous — headless also uses it for a
  // reducer rejection whose effect is NOT in state — so blindly running the
  // archive handler and checkpointing it to `applied` would hide a missing
  // reducer effect. Those rows are left for the next pull/audit.
  const pending = rows
    .map((row) => row as unknown as StoredOperationLogEntry)
    .filter(
      (row) =>
        row.source === 'remote' &&
        row.applicationStatus === 'archive_pending' &&
        row.rejectedAt === undefined,
    )
    .sort((a, b) => a.seq - b.seq);
  if (pending.length === 0) return;

  console.log(
    `[headless] retrying archive side effects for ${pending.length} ` +
      'unfinished remote op(s) already covered by the snapshot',
  );

  const ops = pending.map((entry) => decodeStoredEntry(entry).op);
  const appliedSeqs = pending.map((entry) => entry.seq);
  try {
    // applyArchiveSideEffects writes both archive tables in one transaction:
    // it is all-or-nothing, so a rejection leaves every row retryable. Its
    // reducer effect is already in state (snapshot or tail replay), hence no
    // bulk dispatch here — archive handler only, like production's
    // retryFailedRemoteOps({ skipReducerDispatch: true }).
    await applyArchiveSideEffects(adapter, store, ops);
    await markRemoteOpsApplied(adapter, appliedSeqs);
  } catch (error) {
    console.warn(
      `[headless] archive retry failed for ${pending.length} remote op(s); ` +
        `rows stay archive_pending for the next pull: ${String(error)}`,
    );
  }
};

export const hydrateHeadlessStore = async (
  adapter: OpLogDbAdapter,
  store: Store,
): Promise<HeadlessHydrationResult> => {
  const snapshot = await adapter.get<StoredSnapshot>(
    STORE_NAMES.STATE_CACHE,
    SINGLETON_KEY,
  );
  const hadSnapshot = !!snapshot?.state;
  const snapshotSeq = snapshot?.lastAppliedOpSeq ?? 0;
  const snapshotVersion = snapshot
    ? readSnapshotVersion(snapshot)
    : CURRENT_SCHEMA_VERSION;

  if (hadSnapshot && snapshotVersion > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `headless snapshot schemaVersion ${snapshotVersion} is newer than ` +
        `current ${CURRENT_SCHEMA_VERSION}; upgrade headless before opening this database`,
    );
  }

  let snapshotState = snapshot?.state;
  let schemaMigrated = false;
  if (hadSnapshot && snapshotVersion < CURRENT_SCHEMA_VERSION) {
    const result = migrateState(snapshotState, snapshotVersion, CURRENT_SCHEMA_VERSION);
    if (!result.success) {
      throw new Error(
        `headless snapshot schema migration v${snapshotVersion}->v${CURRENT_SCHEMA_VERSION} failed: ` +
          `${result.error ?? 'unknown error'}`,
      );
    }
    snapshotState = result.data;
    schemaMigrated = true;
  }

  if (hadSnapshot) {
    // Without a collector the loadAllData guard is a pass-through: a feature
    // reducer throw is diverted by rxjs into the error channel, dispatch()
    // returns normally, and the state subscription is torn down. The server
    // would then boot against a frozen/empty store while still tail-replaying
    // from snapshotSeq. Fail closed instead of serving incomplete data.
    let snapshotLoadFailure: Error | undefined;
    runWithLoadAllDataFailureCollector(
      (error) => (snapshotLoadFailure = error),
      () => store.dispatch(loadAllData({ appDataComplete: snapshotState as never })),
    );
    if (snapshotLoadFailure !== undefined) {
      throw new Error(
        `headless hydration refused: snapshot loadAllData reducer rejected the state: ` +
          `${snapshotLoadFailure.message}`,
      );
    }
  }

  const storedEntries = await adapter.getAll<Record<string, unknown>>(
    STORE_NAMES.OPS,
    snapshotSeq > 0 ? { lower: snapshotSeq, lowerOpen: true } : undefined,
  );
  const entries: OperationLogEntry[] = storedEntries.map((row) =>
    decodeStoredEntry(row as never),
  );
  const replayable = withoutReducerRejected(entries);
  const operations = migrateOperationsForReplay(replayable);
  const localClientId = await loadClientId(adapter);

  if (operations.length > 0) {
    // Match the live path (loadUnsyncedLocalOperations): local ops never set
    // applicationStatus, so checking that field missed unsynced local changes
    // and let a full-state op silently overwrite them.
    const unsyncedLocal = await loadUnsyncedLocalOperations(adapter);
    const fullStateEntries = replayable.filter((entry) =>
      isFullStateOpType(entry.op.opType),
    );
    if (unsyncedLocal.length > 0 && fullStateEntries.length > 0) {
      // A full-state op is only destructive when it is replayed AFTER a local
      // change. A full-state prefix followed by local edits is safe: the local
      // ops are replayed on top and win. Fail closed only for the dangerous
      // order; the safe order must not deadlock startup (the server is not up
      // yet, so the suggested "upload first" remedy is impossible).
      const earliestUnsyncedSeq = Math.min(...unsyncedLocal.map((entry) => entry.seq));
      const overridesLocal = fullStateEntries.some(
        (entry) => entry.seq > earliestUnsyncedSeq,
      );
      if (overridesLocal) {
        throw new Error(
          `headless hydration refused: a full-state op appears after ${unsyncedLocal.length} ` +
            'unsynced local op(s) in the replay tail; uploading before startup is impossible, ' +
            'so resolve the conflict before starting the server',
        );
      }
    }
    const lastOp = operations[operations.length - 1];
    const fullState = fullStateEntries.length > 0 ? extractFullState(lastOp) : undefined;
    const remoteSeqs = replayable
      .filter((entry) => entry.source === 'remote')
      .map((entry) => entry.seq);

    if (fullState) {
      // Same shortcut as the production hydrator: a full-state op already
      // contains the complete result of everything before it. Guard the
      // dispatch: if a reducer rejects the payload, no state was committed and
      // checkpointing these rows as applied would permanently desync op-log
      // from state (the next pull would never re-deliver the full state).
      let fullStateLoadFailure: Error | undefined;
      runWithLoadAllDataFailureCollector(
        (error) => (fullStateLoadFailure = error),
        () => store.dispatch(loadAllData({ appDataComplete: fullState as never })),
      );
      if (fullStateLoadFailure !== undefined) {
        throw new Error(
          `headless hydration refused: full-state loadAllData reducer rejected the payload: ` +
            `${fullStateLoadFailure.message}`,
        );
      }
      // A full-state op carries the archive tables too; replay the archive
      // side effect so the on-disk archive matches the restored state.
      await applyArchiveSideEffects(adapter, store, [lastOp]);
      await markRemoteOpsApplied(adapter, remoteSeqs);
    } else {
      // Reducer failures are swallowed by reducerFailureGuard. Use the same
      // collector as the live applier so failed rows stay retryable instead
      // of being silently reported as a successful replay.
      const failures: BulkReplayReducerFailure[] = [];
      runWithBulkReplayFailureCollector(
        (failure) => failures.push(failure),
        () =>
          store.dispatch(
            bulkApplyOperations({
              operations,
              localClientId,
              // No snapshot means this is a cold replay from an empty baseline:
              // genesis MIGRATION/RECOVERY ops must be applied, not treated inert.
              ...(!hadSnapshot ? { isReplayFromEmptyBaseline: true } : {}),
            }),
          ),
      );

      const seqById = new Map(replayable.map((entry) => [entry.op.id, entry.seq]));
      const failedIds = new Set(failures.map((failure) => failure.op.id));

      // A local op whose reducer rejects at boot has NO effect in the store,
      // but it is still unsynced. Without quarantine, uploadPending() would
      // push it to SuperSync and other clients would apply an operation this
      // machine never applied — a permanent divergence. Production hydrator
      // fails closed on a local reducer failure; here we isolate the exact op
      // with the durable reducerRejectedAt marker (same field the upload
      // filter honours) so the rest of hydration can continue.
      for (const id of failedIds) {
        const entry = replayable.find((candidate) => candidate.op.id === id);
        if (entry?.source === 'local') {
          await markLocalOpReducerRejected(adapter, id);
        }
      }

      const failedFullState = failures.find((failure) =>
        isFullStateOpType(failure.op.opType),
      );
      if (failedFullState) {
        // A failed full-state replay rolls back the WHOLE batch in the meta
        // reducer (bulk-hydration.meta-reducer returns the pre-batch state),
        // so no op in it may be checkpointed as applied. Fail closed exactly
        // like the full-state shortcut: booting on the pre-import state while
        // the cursor has moved past these ops is a permanent desync. Production
        // hydrator throws on this too (operation-log-hydrator.service.ts).
        await markRemoteOpsFailed(adapter, remoteSeqs);
        throw failedFullState.error;
      } else {
        const failedSeqs = [...failedIds]
          .map((id) => seqById.get(id))
          .filter((seq): seq is number => seq !== undefined)
          .filter((seq) => remoteSeqs.includes(seq));
        await markRemoteOpsFailed(adapter, failedSeqs);
        const appliedOps = operations.filter((op) => !failedIds.has(op.id));
        // Reducers first, then archive side effects — production's
        // ArchiveOperationHandler order. This repairs the crash window between
        // an op being written and its archive tables being updated, and makes
        // tag deletes in the same batch consistent (idempotent helper).
        await applyArchiveSideEffects(adapter, store, appliedOps);
        const appliedSeqs = appliedOps
          .map((op) => seqById.get(op.id))
          .filter((seq): seq is number => seq !== undefined)
          .filter((seq) => remoteSeqs.includes(seq));
        await markRemoteOpsApplied(adapter, appliedSeqs);
      }
    }
  }

  // Drain archive side effects for remote rows whose reducer batch is already
  // covered by the snapshot (seq <= snapshotSeq) but whose archive handler
  // failed on the producer. These never appear in the tail, so without this
  // pass they are stuck forever. Idempotent with the replay above.
  await retryUnfinishedArchiveOps(adapter, store);

  return {
    hadSnapshot,
    snapshotSeq,
    replayedOps: operations.length,
    schemaMigrated,
  };
};
