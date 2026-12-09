/**
 * Focused unit tests for headless modules that cannot be exercised through the
 * HTTP smoke test (credential rotation, remote-op retry, archive side effects,
 * logical Today refresh). Bundled to CJS by `headless:unit-build`.
 */
import '@angular/compiler';

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it, mock } from 'node:test';

import { Store } from '@ngrx/store';
import { CURRENT_SCHEMA_VERSION } from '@sp/shared-schema';
import { firstValueFrom, of } from 'rxjs';

import { ActionType } from '../../src/app/op-log/core/action-types.enum';
import {
  EntityType,
  OpType,
  type Operation,
} from '../../src/app/op-log/core/operation.types';
import { reportLoadAllDataReducerFailure } from '../../src/app/op-log/apply/load-all-data-failure-guard.meta-reducer';
import { NodeSqliteDb } from '../../src/app/op-log/persistence/node-sqlite-db';
import { SqliteOpLogAdapter } from '../../src/app/op-log/persistence/sqlite-op-log-adapter';
import {
  SINGLETON_KEY,
  STORE_NAMES,
} from '../../src/app/op-log/persistence/db-keys.const';
import type { OpLogDbAdapter } from '../../src/app/op-log/persistence/op-log-db-adapter';
import type { Task } from '../../src/app/features/tasks/task.model';
import { selectAllTasks } from '../../src/app/features/tasks/store/task.selectors';
import { loadAllData } from '../../src/app/root-store/meta/load-all-data.action';
import { combineAbortSignals, sleepWithAbort, throwIfAborted } from './abort';
import { applyArchiveSideEffects } from './archive-side-effects';
import type { HeadlessSuperSyncConfig } from './config';
import { createCredentialStore } from './credential-store';
import { refreshHeadlessToday } from './date-refresh';
import { hydrateHeadlessStore } from './hydrate';
import {
  appendAndApplyRemoteOperations,
  appendLocalOperation,
  loadUnsyncedLocalOperations,
} from './ops';
import { createHeadlessStore } from './store';

const CLIENT_ID = 'headless-test-client';

const dirsToClean: string[] = [];
const dbsToClose: NodeSqliteDb[] = [];
after(() => {
  // adapter.close() only detaches the adapter; the SQLite handle must be
  // closed before Windows will let us remove the temp directory.
  for (const db of dbsToClose.splice(0)) db.close();
  for (const dir of dirsToClean.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  mock.restoreAll();
});

const createAdapter = async (): Promise<OpLogDbAdapter> => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-headless-unit-'));
  dirsToClean.push(dir);
  const db = new NodeSqliteDb({ path: join(dir, 'unit.db') });
  dbsToClose.push(db);
  const adapter = new SqliteOpLogAdapter(db);
  await adapter.init();
  return adapter;
};

const makeTask = (id: string, title: string): Task =>
  ({
    id,
    title,
    isDone: false,
    tagIds: [],
    projectId: null,
    subTaskIds: [],
    timeSpentOnDay: {},
    timeSpent: 0,
    timeEstimate: 0,
    created: Date.now(),
    priority: 0,
    attachments: [],
  }) as unknown as Task;

interface HydrationStateFixture {
  task: {
    ids: string[];
    entities: Record<string, Task>;
    currentTaskId: string | null;
    selectedTaskId: string | null;
    lastCurrentTaskId: string | null;
    isDataLoaded: boolean;
  };
  project: { ids: string[]; entities: Record<string, unknown> };
  tag: { ids: string[]; entities: Record<string, unknown> };
  section: { ids: string[]; entities: Record<string, unknown> };
  appState: { todayStr: string; startOfNextDayDiffMs: number };
  workContext: { activeId: string | null; activeType: string | null };
}

const makeHydrationState = (task: Task): HydrationStateFixture => ({
  task: {
    ids: [task.id],
    entities: { [task.id]: task },
    currentTaskId: null,
    selectedTaskId: null,
    lastCurrentTaskId: null,
    isDataLoaded: true,
  },
  project: { ids: [], entities: {} },
  tag: { ids: [], entities: {} },
  section: { ids: [], entities: {} },
  appState: { todayStr: '2026-01-15', startOfNextDayDiffMs: 0 },
  workContext: { activeId: null, activeType: null },
});

const putHydrationSnapshot = async (
  adapter: OpLogDbAdapter,
  task: Task,
): Promise<void> => {
  await adapter.put(
    STORE_NAMES.STATE_CACHE,
    {
      id: 'current',
      state: makeHydrationState(task),
      lastAppliedOpSeq: 0,
      vectorClock: {},
      compactedAt: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    },
    SINGLETON_KEY,
  );
};

/** Seeds a current-schema snapshot with one active task and no operations. */
const createStoreWithTask = async (
  adapter: OpLogDbAdapter,
  task: Task,
): Promise<Store> => {
  await adapter.put(
    STORE_NAMES.STATE_CACHE,
    {
      id: 'current',
      state: {
        task: {
          ids: [task.id],
          entities: { [task.id]: task },
          currentTaskId: null,
          selectedTaskId: null,
          lastCurrentTaskId: null,
          isDataLoaded: true,
        },
        project: { ids: [], entities: {} },
        tag: { ids: [], entities: {} },
        section: { ids: [], entities: {} },
        appState: { todayStr: '2026-01-15', startOfNextDayDiffMs: 0 },
        workContext: { activeId: null, activeType: null },
      },
      lastAppliedOpSeq: 0,
      vectorClock: {},
      compactedAt: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    },
    SINGLETON_KEY,
  );
  const { store } = createHeadlessStore(adapter);
  await hydrateHeadlessStore(adapter, store);
  return store;
};

const syncConfig = (
  overrides: Partial<HeadlessSuperSyncConfig> = {},
): HeadlessSuperSyncConfig => ({
  enabled: true,
  accessToken: 'env-token',
  baseUrl: 'https://env.example',
  encryptKey: 'env-key-v1',
  isEncryptionEnabled: true,
  refreshToken: undefined,
  expiresAt: undefined,
  clientId: undefined,
  cursorPath: '/tmp/unit-cursor.json',
  appVersion: undefined,
  ...overrides,
});

describe('credential store', () => {
  it('persists only token fields and always honours rotated env key/baseUrl', async () => {
    const adapter = await createAdapter();
    const store = await createCredentialStore(syncConfig(), adapter);

    await store.setComplete({
      ...syncConfig(),
      accessToken: 'rotated-token',
      refreshToken: 'rotated-refresh',
      encryptKey: 'MUST-NOT-BE-PERSISTED',
      baseUrl: 'https://attacker.example',
      isEncryptionEnabled: false,
    });

    const persisted = await adapter.get<Record<string, unknown>>(
      STORE_NAMES.META,
      'headless_supersync_credentials',
    );
    assert.ok(persisted);
    assert.equal(persisted.accessToken, 'rotated-token');
    assert.equal(persisted.refreshToken, 'rotated-refresh');
    assert.equal(persisted.envAccessToken, 'env-token');
    assert.ok(!('encryptKey' in persisted));
    assert.ok(!('baseUrl' in persisted));
    assert.ok(!('isEncryptionEnabled' in persisted));

    // Same env baseline: refreshed token is reused, but key/URL/encryption
    // come from the NEW environment instead of the stale persisted record.
    const reopened = await createCredentialStore(
      syncConfig({ encryptKey: 'env-key-v2', baseUrl: 'https://new.example' }),
      adapter,
    );
    const loaded = await reopened.load();
    assert.ok(loaded);
    assert.equal(loaded.accessToken, 'rotated-token');
    assert.equal(loaded.encryptKey, 'env-key-v2');
    assert.equal(loaded.baseUrl, 'https://new.example');
    assert.equal(loaded.isEncryptionEnabled, true);

    // A different env token is an explicit rotation and wins over persistence.
    const rotatedEnv = await createCredentialStore(
      syncConfig({ accessToken: 'env-token-2' }),
      adapter,
    );
    const rotatedLoaded = await rotatedEnv.load();
    assert.ok(rotatedLoaded);
    assert.equal(rotatedLoaded.accessToken, 'env-token-2');

    adapter.close();
  });
});

describe('credential store legacy records', () => {
  it('purges legacy config secrets from meta while keeping the token', async () => {
    const adapter = await createAdapter();
    await adapter.put(
      STORE_NAMES.META,
      {
        config: {
          accessToken: 'legacy-token',
          refreshToken: 'legacy-refresh',
          encryptKey: 'LEGACY-SECRET',
          baseUrl: 'https://legacy.example',
          isEncryptionEnabled: true,
        },
      },
      'headless_supersync_credentials',
    );

    const store = await createCredentialStore(syncConfig(), adapter);
    const loaded = await store.load();
    assert.ok(loaded);
    assert.equal(loaded.accessToken, 'legacy-token');
    assert.equal(loaded.encryptKey, 'env-key-v1');
    assert.equal(loaded.baseUrl, 'https://env.example');

    const persisted = await adapter.get<Record<string, unknown>>(
      STORE_NAMES.META,
      'headless_supersync_credentials',
    );
    assert.ok(persisted);
    assert.equal(persisted.accessToken, 'legacy-token');
    assert.ok(!('config' in persisted));
    assert.ok(!('encryptKey' in persisted));
    assert.ok(!('baseUrl' in persisted));
    assert.ok(!('isEncryptionEnabled' in persisted));

    adapter.close();
  });
});

describe('request cancellation', () => {
  it('combines signals and throws an AbortError when either aborts', async () => {
    const provider = new AbortController();
    const request = new AbortController();
    const combined = combineAbortSignals(provider.signal, request.signal);
    assert.ok(combined);
    assert.equal(combined.aborted, false);

    assert.doesNotThrow(() => throwIfAborted(combined));
    request.abort(new Error('http deadline'));
    assert.equal(combined.aborted, true);
    assert.throws(
      () => throwIfAborted(combined),
      (error: unknown) => error instanceof Error && error.message === 'http deadline',
    );

    const single = combineAbortSignals(undefined, new AbortController().signal);
    assert.ok(single);
    assert.equal(combineAbortSignals(undefined, undefined), undefined);
  });

  it('interrupts a retry sleep when the request signal aborts', async () => {
    const controller = new AbortController();
    const pending = sleepWithAbort(60_000, controller.signal);
    controller.abort();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, 'AbortError');
      return true;
    });

    await sleepWithAbort(0, new AbortController().signal);
  });

  it('prevents a local op append when the request signal is already aborted', async () => {
    const adapter = await createAdapter();
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      appendLocalOperation(
        adapter,
        CLIENT_ID,
        {
          actionType: ActionType.TASK_UPDATE_UI,
          opType: OpType.Update,
          entityType: 'TASK' as EntityType,
          entityId: 'never-created',
          actionPayload: {},
        },
        controller.signal,
      ),
    );
    assert.equal((await adapter.getAll(STORE_NAMES.OPS)).length, 0);

    adapter.close();
  });
});

describe('remote op application', () => {
  it('marks only the reducer-failed op as failed and keeps successful ops applied', async () => {
    const adapter = await createAdapter();
    const task = makeTask('partial-failure-task', 'original');
    const store = await createStoreWithTask(adapter, task);

    const failing: Operation = {
      id: 'partial-failing-op',
      opType: OpType.Update,
      entityType: 'TASK' as EntityType,
      entityId: task.id,
      actionType: ActionType.TIME_TRACKING_SYNC_TIME_SPENT,
      // assertValidTaskTimeSyncPayload throws for this malformed payload.
      payload: { taskId: task.id, date: 'not-a-date', duration: -1 },
      vectorClock: { REMOTE_CLIENT: 1 },
      clientId: 'REMOTE_CLIENT',
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
    const succeeding: Operation = {
      id: 'partial-succeeding-op',
      opType: OpType.Update,
      entityType: 'TASK' as EntityType,
      entityId: task.id,
      actionType: ActionType.TASK_UPDATE_UI,
      payload: { task: { id: task.id, changes: { title: 'remote title' } } },
      vectorClock: { REMOTE_CLIENT: 2 },
      clientId: 'REMOTE_CLIENT',
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };

    await assert.rejects(
      appendAndApplyRemoteOperations(adapter, store, CLIENT_ID, [failing, succeeding]),
      /Remote op reducer replay failed/,
    );

    const rows = await adapter.getAll<{
      op?: { id?: string };
      applicationStatus?: string;
    }>(STORE_NAMES.OPS);
    assert.equal(rows.length, 2);
    const failedRow = rows.find((row) => row.op?.id === failing.id);
    const succeededRow = rows.find((row) => row.op?.id === succeeding.id);
    assert.equal(failedRow?.applicationStatus, 'failed');
    assert.equal(succeededRow?.applicationStatus, 'applied');

    // The successful reducer still ran; the failed one must not be re-applied
    // as if the whole batch had succeeded.
    const tasks = await firstValueFrom(store.select(selectAllTasks));
    assert.equal(tasks.find((t) => t.id === task.id)?.title, 'remote title');

    adapter.close();
  });

  it('still runs archive side effects for successful ops when a sibling reducer fails', async () => {
    const adapter = await createAdapter();
    const task = makeTask('partial-archive-task', 'archived title');
    const store = await createStoreWithTask(adapter, task);
    // Seed the archive directly: moveToArchive's reducer needs a fuller
    // work-context state than this focused store fixture provides.
    await adapter.put(
      STORE_NAMES.ARCHIVE_YOUNG,
      {
        id: SINGLETON_KEY,
        data: {
          task: { ids: [task.id], entities: { [task.id]: task } },
          timeTracking: { project: {}, tag: {} },
          lastTimeTrackingFlush: 0,
        },
        lastModified: Date.now(),
      },
      SINGLETON_KEY,
    );

    const failing: Operation = {
      id: 'partial-archive-failing-op',
      opType: OpType.Update,
      entityType: 'TASK' as EntityType,
      entityId: task.id,
      actionType: ActionType.TIME_TRACKING_SYNC_TIME_SPENT,
      payload: { taskId: task.id, date: 'not-a-date', duration: -1 },
      vectorClock: { REMOTE_CLIENT: 1 },
      clientId: 'REMOTE_CLIENT',
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
    const archiving: Operation = {
      id: 'partial-archive-success-op',
      opType: OpType.Update,
      entityType: 'TASK' as EntityType,
      entityId: task.id,
      actionType: ActionType.TASK_SHARED_UPDATE,
      payload: { task: { id: task.id, changes: { title: 'archived title updated' } } },
      vectorClock: { REMOTE_CLIENT: 2 },
      clientId: 'REMOTE_CLIENT',
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };

    await assert.rejects(
      appendAndApplyRemoteOperations(adapter, store, CLIENT_ID, [failing, archiving]),
      /Remote op reducer replay failed/,
    );

    const rows = await adapter.getAll<{
      op?: { id?: string };
      applicationStatus?: string;
    }>(STORE_NAMES.OPS);
    assert.equal(
      rows.find((row) => row.op?.id === failing.id)?.applicationStatus,
      'failed',
    );
    assert.equal(
      rows.find((row) => row.op?.id === archiving.id)?.applicationStatus,
      'applied',
    );

    // The archive side effect must be committed even though the batch threw.
    const archived = await adapter.get<{
      data: { task: { ids: string[]; entities: Record<string, Task> } };
    }>(STORE_NAMES.ARCHIVE_YOUNG, SINGLETON_KEY);
    assert.deepEqual(archived?.data.task.ids, [task.id]);
    assert.equal(archived?.data.task.entities[task.id]?.title, 'archived title updated');

    adapter.close();
  });

  it('respects an aborted signal before applying remote ops', async () => {
    const adapter = await createAdapter();
    const task = makeTask('abort-task', 'original');
    const store = await createStoreWithTask(adapter, task);
    const controller = new AbortController();
    controller.abort();

    const op: Operation = {
      id: 'aborted-remote-op',
      opType: OpType.Update,
      entityType: 'TASK' as EntityType,
      entityId: task.id,
      actionType: ActionType.TASK_UPDATE_UI,
      payload: { task: { id: task.id, changes: { title: 'must not apply' } } },
      vectorClock: { REMOTE_CLIENT: 1 },
      clientId: 'REMOTE_CLIENT',
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
    await assert.rejects(
      appendAndApplyRemoteOperations(adapter, store, CLIENT_ID, [op], controller.signal),
    );
    assert.equal((await adapter.getAll(STORE_NAMES.OPS)).length, 0);

    adapter.close();
  });
});

describe('hydration conflicts', () => {
  // Simulates a loadAllData feature-reducer throw through the production
  // guard's collector seam. hydrateHeadlessStore wraps each loadAllData
  // dispatch in runWithLoadAllDataFailureCollector, so reporting here is
  // captured exactly as a real reducer throw would be.
  const makeLoadAllDataFailingStore = (failOnCall: number, error: Error): Store => {
    let loadAllDataCalls = 0;
    return {
      dispatch: (action: { type?: string }) => {
        if (action?.type === loadAllData.type) {
          loadAllDataCalls += 1;
          if (loadAllDataCalls === failOnCall) {
            reportLoadAllDataReducerFailure(error);
          }
        }
        return action;
      },
    } as unknown as Store;
  };

  it('allows a full-state prefix followed by an unsynced local edit', async () => {
    const adapter = await createAdapter();
    const task = makeTask('hydration-task', 'local edit');
    await putHydrationSnapshot(adapter, task);

    const fullStateOp: Operation = {
      id: 'hydration-full-state-op',
      opType: OpType.SyncImport,
      entityType: 'TASK' as EntityType,
      entityId: '',
      actionType: ActionType.LOAD_ALL_DATA,
      payload: {
        appDataComplete: {
          ...makeHydrationState(task),
          task: {
            ...makeHydrationState(task).task,
            entities: { [task.id]: { ...task, title: 'imported title' } },
          },
        },
      },
      vectorClock: { REMOTE_CLIENT: 1 },
      clientId: 'REMOTE_CLIENT',
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
    await adapter.add(STORE_NAMES.OPS, {
      op: fullStateOp,
      appliedAt: Date.now(),
      source: 'remote',
      syncedAt: Date.now(),
      applicationStatus: 'pending',
    });
    await adapter.add(STORE_NAMES.OPS, {
      op: {
        ...fullStateOp,
        id: 'hydration-local-unsynced-op',
        opType: OpType.Update,
        actionType: ActionType.TASK_UPDATE_UI,
        entityId: task.id,
        clientId: CLIENT_ID,
        payload: { task: { id: task.id, changes: { title: 'local' } } },
      },
      appliedAt: Date.now(),
      source: 'local',
    });

    const { store } = createHeadlessStore(adapter);
    await hydrateHeadlessStore(adapter, store);
    const tasks = await firstValueFrom(store.select(selectAllTasks));
    assert.equal(tasks.find((t) => t.id === task.id)?.title, 'local');

    adapter.close();
  });

  it('fails closed when a full-state op appears after an unsynced local edit', async () => {
    const adapter = await createAdapter();
    const task = makeTask('hydration-danger-task', 'local edit');
    await putHydrationSnapshot(adapter, task);

    const localOp: Operation = {
      id: 'hydration-danger-local-op',
      opType: OpType.Update,
      entityType: 'TASK' as EntityType,
      entityId: task.id,
      actionType: ActionType.TASK_UPDATE_UI,
      payload: { task: { id: task.id, changes: { title: 'local first' } } },
      vectorClock: { [CLIENT_ID]: 1 },
      clientId: CLIENT_ID,
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
    await adapter.add(STORE_NAMES.OPS, {
      op: localOp,
      appliedAt: Date.now(),
      source: 'local',
    });
    await adapter.add(STORE_NAMES.OPS, {
      op: {
        id: 'hydration-danger-full-state-op',
        opType: OpType.SyncImport,
        entityType: 'TASK' as EntityType,
        entityId: '',
        actionType: ActionType.LOAD_ALL_DATA,
        payload: { appDataComplete: makeHydrationState(task) },
        vectorClock: { REMOTE_CLIENT: 2 },
        clientId: 'REMOTE_CLIENT',
        timestamp: Date.now(),
        schemaVersion: CURRENT_SCHEMA_VERSION,
      },
      appliedAt: Date.now(),
      source: 'remote',
      syncedAt: Date.now(),
      applicationStatus: 'pending',
    });

    const { store } = createHeadlessStore(adapter);
    await assert.rejects(hydrateHeadlessStore(adapter, store), /appears after/);

    adapter.close();
  });

  it('checkpoints replayed pending and archive_pending remote rows as applied', async () => {
    const adapter = await createAdapter();
    const task = makeTask('hydration-status-task', 'before');
    await putHydrationSnapshot(adapter, task);
    const makeUpdate = (id: string): Operation => ({
      id,
      opType: OpType.Update,
      entityType: 'TASK' as EntityType,
      entityId: task.id,
      actionType: ActionType.TASK_UPDATE_UI,
      payload: { task: { id: task.id, changes: { title: 'after' } } },
      vectorClock: { REMOTE_CLIENT: 1 },
      clientId: 'REMOTE_CLIENT',
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    });
    for (const [id, status] of [
      ['hydration-pending-op', 'pending'],
      ['hydration-archive-pending-op', 'archive_pending'],
    ] as const) {
      await adapter.add(STORE_NAMES.OPS, {
        op: makeUpdate(id),
        appliedAt: Date.now(),
        source: 'remote',
        syncedAt: Date.now(),
        applicationStatus: status,
      });
    }

    const { store } = createHeadlessStore(adapter);
    await hydrateHeadlessStore(adapter, store);
    const rows = await adapter.getAll<{ applicationStatus?: string }>(STORE_NAMES.OPS);
    assert.deepEqual(rows.map((row) => row.applicationStatus).sort(), [
      'applied',
      'applied',
    ]);
    const tasks = await firstValueFrom(store.select(selectAllTasks));
    assert.equal(tasks.find((t) => t.id === task.id)?.title, 'after');

    adapter.close();
  });

  it('keeps a reducer-failed remote row failed during hydration', async () => {
    const adapter = await createAdapter();
    const task = makeTask('hydration-failed-task', 'before');
    await putHydrationSnapshot(adapter, task);
    const failing: Operation = {
      id: 'hydration-failing-op',
      opType: OpType.Update,
      entityType: 'TASK' as EntityType,
      entityId: task.id,
      actionType: ActionType.TIME_TRACKING_SYNC_TIME_SPENT,
      payload: { taskId: task.id, date: 'not-a-date', duration: -1 },
      vectorClock: { REMOTE_CLIENT: 1 },
      clientId: 'REMOTE_CLIENT',
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
    const succeeding: Operation = {
      ...failing,
      id: 'hydration-succeeding-op',
      actionType: ActionType.TASK_UPDATE_UI,
      payload: { task: { id: task.id, changes: { title: 'after' } } },
    };
    await adapter.add(STORE_NAMES.OPS, {
      op: failing,
      appliedAt: Date.now(),
      source: 'remote',
      syncedAt: Date.now(),
      applicationStatus: 'failed',
    });
    await adapter.add(STORE_NAMES.OPS, {
      op: succeeding,
      appliedAt: Date.now(),
      source: 'remote',
      syncedAt: Date.now(),
      applicationStatus: 'pending',
    });

    const { store } = createHeadlessStore(adapter);
    await hydrateHeadlessStore(adapter, store);
    const rows = await adapter.getAll<{
      op?: { id?: string };
      applicationStatus?: string;
    }>(STORE_NAMES.OPS);
    assert.equal(
      rows.find((row) => row.op?.id === failing.id)?.applicationStatus,
      'failed',
    );
    assert.equal(
      rows.find((row) => row.op?.id === succeeding.id)?.applicationStatus,
      'applied',
    );

    adapter.close();
  });

  it('fails closed when the snapshot loadAllData reducer rejects', async () => {
    const adapter = await createAdapter();
    const task = makeTask('bad-snapshot-task', 'before');
    await putHydrationSnapshot(adapter, task);
    const store = makeLoadAllDataFailingStore(1, new Error('corrupt snapshot reducer'));

    await assert.rejects(hydrateHeadlessStore(adapter, store), /loadAllData reducer/);

    adapter.close();
  });

  it('does not mark applied when a full-state loadAllData reducer rejects', async () => {
    const adapter = await createAdapter();
    const task = makeTask('bad-fullstate-task', 'before');
    await putHydrationSnapshot(adapter, task);
    // The snapshot dispatch is call 1; the full-state shortcut is call 2.
    const store = makeLoadAllDataFailingStore(2, new Error('corrupt full-state reducer'));
    const fullStateOp: Operation = {
      id: 'bad-full-state-op',
      opType: OpType.SyncImport,
      entityType: 'TASK' as EntityType,
      entityId: '',
      actionType: ActionType.LOAD_ALL_DATA,
      payload: { appDataComplete: makeHydrationState(task) },
      vectorClock: { REMOTE_CLIENT: 1 },
      clientId: 'REMOTE_CLIENT',
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
    await adapter.add(STORE_NAMES.OPS, {
      op: fullStateOp,
      appliedAt: Date.now(),
      source: 'remote',
      syncedAt: Date.now(),
      applicationStatus: 'pending',
    });

    await assert.rejects(hydrateHeadlessStore(adapter, store), /loadAllData reducer/);
    const rows = await adapter.getAll<{ applicationStatus?: string }>(STORE_NAMES.OPS);
    assert.equal(
      rows.find((row) => row.applicationStatus !== undefined)?.applicationStatus,
      'pending',
      'a rejected full-state payload must not be checkpointed as applied',
    );

    adapter.close();
  });

  it('quarantines a reducer-failed local op so it is never uploaded', async () => {
    const adapter = await createAdapter();
    const task = makeTask('local-fail-task', 'before');
    await putHydrationSnapshot(adapter, task);
    const failingLocal: Operation = {
      id: 'local-failing-op',
      opType: OpType.Update,
      entityType: 'TASK' as EntityType,
      entityId: task.id,
      actionType: ActionType.TIME_TRACKING_SYNC_TIME_SPENT,
      payload: { taskId: task.id, date: 'not-a-date', duration: -1 },
      vectorClock: { [CLIENT_ID]: 1 },
      clientId: CLIENT_ID,
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
    await adapter.add(STORE_NAMES.OPS, {
      op: failingLocal,
      appliedAt: Date.now(),
      source: 'local',
    });

    const { store } = createHeadlessStore(adapter);
    await hydrateHeadlessStore(adapter, store);

    const rows = await adapter.getAll<{
      op?: { id?: string };
      reducerRejectedAt?: number;
    }>(STORE_NAMES.OPS);
    assert.ok(
      typeof rows.find((row) => row.op?.id === failingLocal.id)?.reducerRejectedAt ===
        'number',
      'local reducer failure must be quarantined with reducerRejectedAt',
    );
    const unsynced = await loadUnsyncedLocalOperations(adapter);
    assert.equal(
      unsynced.some((entry) => entry.op.id === failingLocal.id),
      false,
      'a quarantined local op must be excluded from uploadPending',
    );

    adapter.close();
  });

  it('fails closed when a mid-tail full-state reducer rejects', async () => {
    const adapter = await createAdapter();
    const task = makeTask('mid-fullstate-task', 'before');
    await putHydrationSnapshot(adapter, task);
    // A full-state op with a malformed payload that really throws in a feature
    // reducer during bulk replay (task.ids not an array). It is NOT the last
    // op, so hydrate takes the bulk path rather than the shortcut.
    const badFullState: Operation = {
      id: 'mid-bad-full-state-op',
      opType: OpType.SyncImport,
      entityType: 'TASK' as EntityType,
      entityId: '',
      actionType: ActionType.LOAD_ALL_DATA,
      payload: { appDataComplete: { task: { ids: 'not-array', entities: {} } } },
      vectorClock: { REMOTE_CLIENT: 1 },
      clientId: 'REMOTE_CLIENT',
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
    const trailing: Operation = {
      id: 'mid-trailing-op',
      opType: OpType.Create,
      entityType: 'TASK' as EntityType,
      entityId: task.id,
      actionType: ActionType.TASK_SHARED_ADD,
      payload: { task },
      vectorClock: { REMOTE_CLIENT: 2 },
      clientId: 'REMOTE_CLIENT',
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
    await adapter.add(STORE_NAMES.OPS, {
      op: badFullState,
      appliedAt: Date.now(),
      source: 'remote',
      syncedAt: Date.now(),
      applicationStatus: 'pending',
    });
    await adapter.add(STORE_NAMES.OPS, {
      op: trailing,
      appliedAt: Date.now(),
      source: 'remote',
      syncedAt: Date.now(),
      applicationStatus: 'pending',
    });

    const { store } = createHeadlessStore(adapter);
    await assert.rejects(hydrateHeadlessStore(adapter, store));
    const rows = await adapter.getAll<{ applicationStatus?: string }>(STORE_NAMES.OPS);
    assert.ok(
      rows.every((row) => row.applicationStatus === 'failed'),
      'a failed mid-tail full-state batch must not be left pending/applied',
    );

    adapter.close();
  });
});

describe('hydration archive drain', () => {
  it('retries archive side effects for rows already covered by the snapshot', async () => {
    const adapter = await createAdapter();
    const task = makeTask('covered-archive-task', 'to archive');
    // Snapshot anchored AFTER seq 1: the archive op at seq 1 is in the snapshot
    // state (its reducer effect is present) but its archive handler failed, so
    // the row stays archive_pending and never appears in the tail.
    await adapter.put(
      STORE_NAMES.STATE_CACHE,
      {
        id: 'current',
        state: makeHydrationState(task),
        lastAppliedOpSeq: 1,
        vectorClock: {},
        compactedAt: Date.now(),
        schemaVersion: CURRENT_SCHEMA_VERSION,
      },
      SINGLETON_KEY,
    );
    const moveOp: Operation = {
      id: 'covered-move-op',
      opType: OpType.Update,
      entityType: 'TASK' as EntityType,
      entityId: task.id,
      actionType: ActionType.TASK_SHARED_MOVE_TO_ARCHIVE,
      payload: { tasks: [task] },
      vectorClock: { REMOTE_CLIENT: 1 },
      clientId: 'REMOTE_CLIENT',
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
    await adapter.add(STORE_NAMES.OPS, {
      op: moveOp,
      appliedAt: Date.now(),
      source: 'remote',
      syncedAt: Date.now(),
      applicationStatus: 'archive_pending',
    });

    const { store } = createHeadlessStore(adapter);
    const result = await hydrateHeadlessStore(adapter, store);
    assert.equal(
      result.replayedOps,
      0,
      'tail is empty; reducer effect is in the snapshot',
    );

    const archived = await adapter.get<{
      data: { task: { ids: string[]; entities: Record<string, Task> } };
    }>(STORE_NAMES.ARCHIVE_YOUNG, SINGLETON_KEY);
    assert.deepEqual(
      archived?.data.task.ids,
      [task.id],
      'archive side effect was retried',
    );
    const rows = await adapter.getAll<{
      op?: { id?: string };
      applicationStatus?: string;
    }>(STORE_NAMES.OPS);
    assert.equal(
      rows.find((row) => row.op?.id === moveOp.id)?.applicationStatus,
      'applied',
    );

    adapter.close();
  });
});

describe('remote op retry', () => {
  it('retries a failed remote op, then treats redelivery as a no-op', async () => {
    const adapter = await createAdapter();
    const task = makeTask('remote-task', 'original title');
    const store = await createStoreWithTask(adapter, task);

    const op: Operation = {
      id: 'remote-retry-op',
      opType: OpType.Update,
      entityType: 'TASK' as EntityType,
      entityId: task.id,
      actionType: ActionType.TASK_UPDATE_UI,
      payload: { task: { id: task.id, changes: { title: 'remote title' } } },
      vectorClock: { REMOTE_CLIENT: 1 },
      clientId: 'REMOTE_CLIENT',
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
    await adapter.add(STORE_NAMES.OPS, {
      op,
      appliedAt: Date.now(),
      source: 'remote',
      syncedAt: Date.now(),
      applicationStatus: 'failed',
    });

    const applied = await appendAndApplyRemoteOperations(adapter, store, CLIENT_ID, [op]);
    assert.equal(applied, 1);
    const rows = await adapter.getAll<{ applicationStatus?: string }>(STORE_NAMES.OPS);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].applicationStatus, 'applied');
    const tasks = await firstValueFrom(store.select(selectAllTasks));
    assert.equal(tasks.find((t) => t.id === task.id)?.title, 'remote title');

    // Cursor reset redelivers the same op: already-applied rows must be skipped.
    const redelivered = await appendAndApplyRemoteOperations(adapter, store, CLIENT_ID, [
      op,
    ]);
    assert.equal(redelivered, 0);
    assert.equal((await adapter.getAll(STORE_NAMES.OPS)).length, 1);

    adapter.close();
  });
});

describe('archive side effects', () => {
  it('writes archived tasks idempotently and removes them on restore', async () => {
    const adapter = await createAdapter();
    const task = makeTask('archive-task', 'archived title');
    const store = await createStoreWithTask(adapter, task);

    const moveOp: Operation = {
      id: 'move-to-archive-op',
      opType: OpType.Update,
      entityType: 'TASK' as EntityType,
      entityId: task.id,
      actionType: ActionType.TASK_SHARED_MOVE_TO_ARCHIVE,
      payload: { tasks: [task] },
      vectorClock: { REMOTE_CLIENT: 2 },
      clientId: 'REMOTE_CLIENT',
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
    await applyArchiveSideEffects(adapter, store, [moveOp]);
    await applyArchiveSideEffects(adapter, store, [moveOp]);
    const archived = await adapter.get<{
      data: { task: { ids: string[]; entities: Record<string, Task> } };
    }>(STORE_NAMES.ARCHIVE_YOUNG, SINGLETON_KEY);
    assert.deepEqual(archived?.data.task.ids, [task.id]);
    assert.equal(archived?.data.task.entities[task.id]?.title, 'archived title');

    const restoreOp: Operation = {
      ...moveOp,
      id: 'restore-task-op',
      actionType: ActionType.TASK_SHARED_RESTORE,
      payload: { taskIds: [task.id] },
    };
    await applyArchiveSideEffects(adapter, store, [restoreOp]);
    const afterRestore = await adapter.get<{
      data: { task: { ids: string[]; entities: Record<string, Task> } };
    }>(STORE_NAMES.ARCHIVE_YOUNG, SINGLETON_KEY);
    assert.deepEqual(afterRestore?.data.task.ids, []);
    assert.equal(afterRestore?.data.task.entities[task.id], undefined);

    adapter.close();
  });
});

describe('logical Today', () => {
  it('rolls over at the configured start-of-next-day time', async (t) => {
    // 02:30 local on 2026-01-15 is still 2026-01-14 when the day starts at 04:00.
    const early = new Date(2026, 0, 15, 2, 30).getTime();
    const late = new Date(2026, 0, 15, 4, 30).getTime();
    mock.method(Date, 'now', () => early);
    t.after(() => mock.restoreAll());

    const dispatched: Array<{ todayStr: string; startOfNextDayDiffMs: number }> = [];
    const store = {
      select: () => of({ startOfNextDayTime: '04:00', startOfNextDay: 4 }),
      dispatch: (action: { todayStr: string; startOfNextDayDiffMs: number }) =>
        dispatched.push(action),
    } as unknown as Store;

    await refreshHeadlessToday(store);
    assert.equal(dispatched[0].startOfNextDayDiffMs, 4 * 60 * 60 * 1000);
    assert.equal(dispatched[0].todayStr, '2026-01-14');

    mock.method(Date, 'now', () => late);
    await refreshHeadlessToday(store);
    assert.equal(dispatched[1].todayStr, '2026-01-15');
  });
});
