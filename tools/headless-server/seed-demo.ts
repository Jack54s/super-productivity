/**
 * Development helper: seed a small SQLite op-log so the headless server can be
 * exercised without an existing Super Productivity database.
 *
 * Refuses to overwrite an existing snapshot unless SP_HEADLESS_SEED_FORCE=1.
 * This is NOT part of the product path — the real database is written by the
 * app's op-log/sync layer.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { getDbDateStr } from '../../src/app/util/get-db-date-str';
import { TODAY_TAG } from '../../src/app/features/tag/tag.const';
import type { Task } from '../../src/app/features/tasks/task.model';
import { ActionType, OpType } from '../../src/app/op-log/core/operation.types';
import {
  SINGLETON_KEY,
  STORE_NAMES,
} from '../../src/app/op-log/persistence/db-keys.const';
import { NodeSqliteDb } from '../../src/app/op-log/persistence/node-sqlite-db';
import { SqliteOpLogAdapter } from '../../src/app/op-log/persistence/sqlite-op-log-adapter';
import { CURRENT_SCHEMA_VERSION } from '@sp/shared-schema';
import { loadHeadlessConfig } from './config';

const makeTask = (id: string, title: string, dueDay?: string): Task =>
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
    ...(dueDay ? { dueDay } : {}),
  }) as unknown as Task;

const main = async (): Promise<void> => {
  const { dbPath } = loadHeadlessConfig();
  mkdirSync(dirname(dbPath), { recursive: true });

  const db = new NodeSqliteDb({ path: dbPath });
  const adapter = new SqliteOpLogAdapter(db);
  await adapter.init();

  const existing = await adapter.get<{ state?: unknown }>(
    STORE_NAMES.STATE_CACHE,
    SINGLETON_KEY,
  );
  if (existing?.state && process.env.SP_HEADLESS_SEED_FORCE !== '1') {
    throw new Error(
      `${dbPath} already has a snapshot. Set SP_HEADLESS_SEED_FORCE=1 to overwrite it.`,
    );
  }

  const today = getDbDateStr();
  const alpha = makeTask('headless-demo-a', 'Demo task from snapshot', today);
  const beta = makeTask('headless-demo-b', 'Demo task to be updated by tail op');

  await adapter.put(
    STORE_NAMES.STATE_CACHE,
    {
      id: SINGLETON_KEY,
      state: {
        task: {
          ids: [alpha.id, beta.id],
          entities: { [alpha.id]: alpha, [beta.id]: beta },
          currentTaskId: alpha.id,
          selectedTaskId: null,
          lastCurrentTaskId: null,
          isDataLoaded: true,
        },
        project: { ids: [], entities: {} },
        tag: {
          ids: [TODAY_TAG.id],
          entities: { [TODAY_TAG.id]: { ...TODAY_TAG, taskIds: [alpha.id] } },
        },
        section: { ids: [], entities: {} },
        appState: { todayStr: today, startOfNextDayDiffMs: 0 },
        workContext: { activeId: TODAY_TAG.id, activeType: 'TAG' },
      },
      lastAppliedOpSeq: 0,
      vectorClock: {},
      compactedAt: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    },
    SINGLETON_KEY,
  );

  const tailSeq = await adapter.add(STORE_NAMES.OPS, {
    op: {
      id: 'headless-demo-tail-op',
      opType: OpType.Update,
      entityType: 'TASK',
      entityId: beta.id,
      actionType: ActionType.TASK_UPDATE_UI,
      payload: {
        task: { id: beta.id, changes: { title: 'Demo task updated by tail op' } },
      },
      vectorClock: Object.fromEntries([['headless-demo', 1]]),
      clientId: 'headless-demo',
      timestamp: Date.now(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    },
    appliedAt: Date.now(),
    source: 'local',
    applicationStatus: 'applied',
  });

  adapter.close();
  db.close();
  console.log(`[headless] seeded ${dbPath} with 2 tasks and tail op seq ${tailSeq}`);
};

main().catch((error: unknown) => {
  console.error('[headless] seed failed:', error);
  process.exit(1);
});
