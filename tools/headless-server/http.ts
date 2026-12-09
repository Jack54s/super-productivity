import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { Store } from '@ngrx/store';
import { firstValueFrom } from 'rxjs';

import { runWithBulkReplayFailureCollector } from '../../src/app/op-log/apply/bulk-replay-failure-collector';
import { bulkApplyOperations } from '../../src/app/op-log/apply/bulk-hydration.action';
import { ActionType, OpType } from '../../src/app/op-log/core/operation.types';
import {
  SINGLETON_KEY,
  STORE_NAMES,
} from '../../src/app/op-log/persistence/db-keys.const';
import type { OpLogDbAdapter } from '../../src/app/op-log/persistence/op-log-db-adapter';
import { TODAY_TAG } from '../../src/app/features/tag/tag.const';
import { INBOX_PROJECT } from '../../src/app/features/project/project.const';
import { DEFAULT_TASK, type Task } from '../../src/app/features/tasks/task.model';
import {
  selectAllTasks,
  selectAllTasksInActiveProjects,
  selectCurrentTask,
  selectTaskById,
} from '../../src/app/features/tasks/store/task.selectors';
import { selectTodayTaskIds } from '../../src/app/features/work-context/store/work-context.selectors';
import { selectStartOfNextDayDiffMs } from '../../src/app/root-store/app-state/app-state.selectors';
import {
  getDbDateStrWithOffset,
  isValidDBDateStr,
} from '../../src/app/util/get-db-date-str';
import { WorkContextType } from '../../src/app/features/work-context/work-context.model';
import {
  selectArchivedProjectIds,
  selectUnarchivedProjects,
} from '../../src/app/features/project/store/project.selectors';
import { selectAllTagIds } from '../../src/app/features/tag/store/tag.reducer';
import { uuidv7 } from '../../src/app/util/uuid-v7';
import { RequestAbortError, throwIfAborted } from './abort';
import { refreshHeadlessToday } from './date-refresh';
import type { HeadlessHydrationResult } from './hydrate';
import { paginate, parsePagination, RequestError } from './pagination';
import { appendLocalOperation, markLocalOpReducerRejected } from './ops';
import {
  SYNC_DISABLED_RESULT,
  type HeadlessSuperSync,
  type HeadlessSyncResult,
} from './supersync';
import { isTokenValid } from './token';

const MAX_CONCURRENT_REQUESTS = 50;
const MAX_BODY_BYTES = 1024 * 1024;
// Matches the plan's request timeout. SuperSync's own request timeout is 75s.
// The HTTP deadline aborts a per-request AbortSignal that is passed all the way
// into provider fetches, then waits for the sync call to settle before the
// exclusive lock is released. Queued writes and the durable append both check
// the signal, so a 504 cannot be followed by a *late* task creation; an abort
// that lands after the SQLite commit can still leave a completed write, which
// is why 504 is not an idempotency guarantee.
const REQUEST_TIMEOUT_MS = 15_000;

const NOT_FOUND = {
  ok: false,
  error: { code: 'NOT_FOUND', message: 'Unknown route' },
};
const NOT_IMPLEMENTED = {
  ok: false,
  error: {
    code: 'NOT_IMPLEMENTED',
    message: 'This write operation is not implemented',
  },
};

export interface HeadlessHttpDeps {
  store: Store;
  adapter: OpLogDbAdapter;
  token: string;
  clientId: string;
  dbPath: string;
  startedAt: string;
  hydration: HeadlessHydrationResult;
  sync: HeadlessSuperSync | undefined;
  runExclusive: <T>(fn: () => Promise<T>) => Promise<T>;
}

const writeJson = (res: ServerResponse, status: number, body: unknown): void => {
  // A request-timeout timer may have already ended the response while the
  // handler was blocked in a 75s provider call. Never write twice.
  if (res.headersSent || res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readJsonBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new RequestError(413, 'PAYLOAD_TOO_LARGE', 'JSON body exceeds 1 MB');
    }
    chunks.push(buffer);
  }
  if (size === 0) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!isRecord(parsed)) {
      throw new RequestError(400, 'INVALID_BODY', 'JSON body must be an object');
    }
    return parsed;
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, 'INVALID_JSON', 'Malformed JSON body');
  }
};

const getParam = (searchParams: URLSearchParams, key: string): string | undefined =>
  searchParams.get(key) ?? undefined;

const getBooleanParam = (
  searchParams: URLSearchParams,
  key: string,
  fallback: boolean,
): boolean => {
  const raw = searchParams.get(key);
  if (raw === null) return fallback;
  return raw === '1' || raw.toLowerCase() === 'true';
};

const getDateParam = (searchParams: URLSearchParams, key: string): string | undefined => {
  const raw = getParam(searchParams, key);
  if (raw === undefined) return undefined;
  if (!isValidDBDateStr(raw)) {
    throw new RequestError(
      400,
      'VALIDATION_ERROR',
      `${key} must be a valid YYYY-MM-DD date`,
    );
  }
  return raw;
};

interface PlannerQuery {
  fromDate?: string;
  toDate?: string;
  includeDone: boolean;
  queryText?: string;
}

const listPlannerTasks = async (
  deps: HeadlessHttpDeps,
  query: PlannerQuery,
): Promise<Task[]> => {
  const state = await firstValueFrom(deps.store);
  const startOfNextDayDiffMs = selectStartOfNextDayDiffMs(state);
  const entries = selectAllTasksInActiveProjects(state)
    .map((task) => ({
      task,
      // Decision #1: dueWithTime wins over dueDay, matching Today's
      // computeOrderedTaskIdsForToday. A legacy task carrying both fields must
      // land on the same day in Planner and in Today.
      day:
        typeof task.dueWithTime === 'number' && Number.isFinite(task.dueWithTime)
          ? getDbDateStrWithOffset(task.dueWithTime, startOfNextDayDiffMs)
          : task.dueDay,
    }))
    .filter((entry): entry is { task: Task; day: string } => !!entry.day)
    .filter(
      ({ day }) =>
        (!query.fromDate || day >= query.fromDate) &&
        (!query.toDate || day <= query.toDate),
    )
    .filter(({ task }) => query.includeDone || !task.isDone)
    .filter(
      ({ task }) =>
        !query.queryText || task.title.toLowerCase().includes(query.queryText),
    )
    .sort((a, b) => {
      if (a.day !== b.day) return a.day < b.day ? -1 : 1;
      const aTime = a.task.dueWithTime ?? Number.MAX_SAFE_INTEGER;
      const bTime = b.task.dueWithTime ?? Number.MAX_SAFE_INTEGER;
      if (aTime !== bTime) return aTime - bTime;
      return a.task.created - b.task.created;
    });
  return entries.map(({ task }) => task);
};

const loadArchivedTasks = async (adapter: OpLogDbAdapter): Promise<Task[]> => {
  const stores = [STORE_NAMES.ARCHIVE_YOUNG, STORE_NAMES.ARCHIVE_OLD] as const;
  const entries = await Promise.all(
    stores.map((store) =>
      adapter.get<{
        data?: { task?: { ids?: string[]; entities?: Record<string, Task> } };
      }>(store, SINGLETON_KEY),
    ),
  );
  const tasks: Task[] = [];
  // A task can be present in both young and old archives during migration;
  // dedupe by id so source=all does not return duplicates.
  const seen = new Set<string>();
  for (const entry of entries) {
    const ids = entry?.data?.task?.ids ?? [];
    const entities = entry?.data?.task?.entities ?? {};
    for (const id of ids) {
      const task = entities[id];
      if (task && !seen.has(task.id)) {
        seen.add(task.id);
        tasks.push(task);
      }
    }
  }
  return tasks;
};

const listTasks = async (
  deps: HeadlessHttpDeps,
  searchParams: URLSearchParams,
): Promise<Task[]> => {
  const state = await firstValueFrom(deps.store);
  const queryText = getParam(searchParams, 'query')?.toLowerCase();
  const projectId = getParam(searchParams, 'projectId');
  const tagId = getParam(searchParams, 'tagId');
  const includeDone = getBooleanParam(searchParams, 'includeDone', false);
  const rawSource = getParam(searchParams, 'source') ?? 'active';
  if (!['active', 'archived', 'all'].includes(rawSource)) {
    throw new RequestError(
      400,
      'VALIDATION_ERROR',
      'source must be active, archived or all',
    );
  }
  const source = rawSource;

  let tasks: Task[];
  if (source === 'archived') {
    tasks = await loadArchivedTasks(deps.adapter);
  } else {
    const activeTasks = selectAllTasks(state);
    if (source === 'active') {
      const archivedProjectIds = selectArchivedProjectIds(state);
      tasks = activeTasks.filter(
        (task) => !task.projectId || !archivedProjectIds.has(task.projectId),
      );
    } else {
      const archived = await loadArchivedTasks(deps.adapter);
      const seen = new Set(activeTasks.map((task) => task.id));
      tasks = [...activeTasks, ...archived.filter((task) => !seen.has(task.id))];
    }
  }

  let filtered = tasks;
  if (queryText) {
    filtered = filtered.filter((task) => task.title.toLowerCase().includes(queryText));
  }
  if (projectId) {
    filtered = filtered.filter((task) => task.projectId === projectId);
  }
  if (tagId === TODAY_TAG.id) {
    const todayIds = new Set(selectTodayTaskIds(state));
    filtered = filtered.filter((task) => todayIds.has(task.id));
  } else if (tagId) {
    filtered = filtered.filter((task) => task.tagIds.includes(tagId));
  }
  if (!includeDone) {
    filtered = filtered.filter((task) => !task.isDone);
  }
  return filtered;
};

const syncFailure = (error: unknown, enabled: boolean): HeadlessSyncResult => ({
  enabled,
  ok: false,
  error: errorMessage(error),
  uploadedOps: 0,
  downloadedOps: 0,
  appliedOps: 0,
});

const readStringArray = (value: unknown, field: string): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new RequestError(400, 'VALIDATION_ERROR', `${field} must be a string array`);
  }
  return value as string[];
};

const readBoolean = (value: unknown, field: string): boolean => {
  if (typeof value !== 'boolean') {
    throw new RequestError(400, 'VALIDATION_ERROR', `${field} must be a boolean`);
  }
  return value;
};

const readTimeEstimate = (value: unknown): number => {
  const timeEstimate = value === undefined ? 0 : Number(value);
  if (!Number.isFinite(timeEstimate) || timeEstimate < 0) {
    throw new RequestError(
      400,
      'VALIDATION_ERROR',
      'timeEstimate must be a non-negative number',
    );
  }
  return timeEstimate;
};

const readPriority = (value: unknown): 1 | 2 | 3 | undefined => {
  if (value === undefined) return undefined;
  const priority = Number(value);
  if (![1, 2, 3].includes(priority)) {
    throw new RequestError(400, 'VALIDATION_ERROR', 'priority must be 1, 2 or 3');
  }
  return priority as 1 | 2 | 3;
};

const readDueDay = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !isValidDBDateStr(value)) {
    throw new RequestError(
      400,
      'VALIDATION_ERROR',
      'dueDay must be a valid YYYY-MM-DD date',
    );
  }
  return value;
};

const readDueWithTime = (value: unknown): number | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RequestError(
      400,
      'VALIDATION_ERROR',
      'dueWithTime must be a timestamp number',
    );
  }
  return value;
};

const readCreateFields = (
  body: Record<string, unknown>,
): {
  timeEstimate: number;
  priority: 1 | 2 | 3 | undefined;
  isDone: boolean;
  dueDay: string | undefined;
  dueWithTime: number | undefined;
} => {
  // JSON clients commonly send `null` for "not set". Treat it exactly like an
  // absent key for all three scalar create fields instead of accepting 0 for
  // timeEstimate (Number(null)) while rejecting null for priority/isDone.
  const createValue = (raw: unknown): unknown => (raw === null ? undefined : raw);
  const dueDay = readDueDay(createValue(body['dueDay']));
  const dueWithTime = readDueWithTime(createValue(body['dueWithTime']));
  if (dueDay !== undefined && dueWithTime !== undefined) {
    throw new RequestError(
      400,
      'VALIDATION_ERROR',
      'dueDay and dueWithTime are mutually exclusive',
    );
  }
  return {
    timeEstimate: readTimeEstimate(createValue(body['timeEstimate'])),
    priority: readPriority(createValue(body['priority'])),
    isDone: readBoolean(createValue(body['isDone']) ?? false, 'isDone'),
    dueDay,
    dueWithTime,
  };
};

const listInboxTasks = async (
  deps: HeadlessHttpDeps,
  searchParams: URLSearchParams,
): Promise<Task[]> => {
  const inboxParams = new URLSearchParams(searchParams);
  inboxParams.set('projectId', INBOX_PROJECT.id);
  inboxParams.set('source', 'active');
  inboxParams.delete('tagId');
  return listTasks(deps, inboxParams);
};

const withSyncPull = async <T>(
  deps: HeadlessHttpDeps,
  read: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<{ sync: HeadlessSyncResult; data: T }> => {
  throwIfAborted(signal);
  return deps.runExclusive(async () => {
    // Check again after acquiring the lock: a request that timed out while
    // queued must not start a pull or touch the store.
    throwIfAborted(signal);
    let sync: HeadlessSyncResult;
    if (!deps.sync) {
      sync = { ...SYNC_DISABLED_RESULT, ok: true };
    } else {
      try {
        sync = { ...(await deps.sync.pull(signal)), ok: true };
      } catch (error) {
        // A client timeout aborts the provider; do not report a partial sync
        // result as an offline failure after the response is already 504.
        throwIfAborted(signal);
        // Offline-first: a failed pull must not hide data already in SQLite.
        // Report it via sync.ok=false and still return the local list.
        sync = syncFailure(error, true);
      }
    }
    throwIfAborted(signal);
    return { sync, data: await read() };
  });
};

/**
 * Local write and its upload/pull run inside the SAME exclusive section.
 * `appendLocalOperation` increments the vector clock while remote replay merges
 * it; splitting them across locks lets a stale merged clock overwrite a local
 * increment. The network work stays inside the lock on purpose — correctness
 * of the clock/op-log beats latency for this single-writer process.
 */
const runWrite = async (
  deps: HeadlessHttpDeps,
  write: (signal: AbortSignal | undefined) => Promise<Task>,
  signal: AbortSignal | undefined,
): Promise<{ task: Task; sync: HeadlessSyncResult }> =>
  deps.runExclusive(async () => {
    // A request that timed out while queued must never create an op.
    throwIfAborted(signal);
    const task = await write(signal);
    throwIfAborted(signal);
    let sync: HeadlessSyncResult;
    try {
      sync = deps.sync
        ? { ...(await deps.sync.afterWrite(signal)), ok: true }
        : { ...SYNC_DISABLED_RESULT, ok: true };
    } catch (error) {
      // The 504 timer already ended the response; do not also emit a 500 with
      // a misleading offline-sync error.
      throwIfAborted(signal);
      sync = syncFailure(error, deps.sync?.enabled ?? false);
    }
    throwIfAborted(signal);
    return { task, sync };
  });

/**
 * Replays a local op and verifies every reducer accepted it. `reducerFailureGuard`
 * swallows reducer errors, so without the collector a failed replay would still
 * return 200/201 with the op already uploaded but the local state unchanged.
 * On failure the op is removed from the log so it is not uploaded later.
 */
const replayLocalOpOrThrow = async (
  deps: HeadlessHttpDeps,
  op: Awaited<ReturnType<typeof appendLocalOperation>>,
): Promise<void> => {
  const failures: string[] = [];
  runWithBulkReplayFailureCollector(
    (failure) => failures.push(failure.error.message),
    () =>
      deps.store.dispatch(
        bulkApplyOperations({ operations: [op], localClientId: deps.clientId }),
      ),
  );
  if (failures.length > 0) {
    // Quarantine the op so it is neither uploaded nor replayed on next boot.
    await markLocalOpReducerRejected(deps.adapter, op.id);
    throw new Error(`Local op ${op.id} failed reducer replay: ${failures.join('; ')}`);
  }
};

/** Decodes a task id from a path, turning malformed percent-encoding into 400. */
const decodeTaskId = (pathname: string): string => {
  const raw = pathname.slice('/tasks/'.length);
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new RequestError(400, 'INVALID_URL', 'Malformed task id encoding');
  }
};

const createTaskFromBody = async (
  deps: HeadlessHttpDeps,
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<Task> => {
  const title = body['title'];
  if (typeof title !== 'string' || title.trim().length === 0) {
    throw new RequestError(400, 'VALIDATION_ERROR', 'title must be a non-empty string');
  }

  const state = await firstValueFrom(deps.store);
  const projectIds = (state as { projects?: { ids?: string[] } }).projects?.ids ?? [];
  const activeProjectIds = selectUnarchivedProjects(state).map((p) => p.id);
  const requestedProjectId =
    typeof body['projectId'] === 'string' && body['projectId'].length > 0
      ? body['projectId']
      : undefined;
  // Fall back to an ACTIVE project (never an archived one, which would make
  // the new task invisible under the default source=active filter). TODAY is
  // a virtual TAG, never a project; if there is no active project, use Inbox.
  const projectId = requestedProjectId ?? activeProjectIds[0] ?? INBOX_PROJECT.id;
  if (requestedProjectId && !projectIds.includes(requestedProjectId)) {
    throw new RequestError(
      400,
      'VALIDATION_ERROR',
      `Unknown projectId ${requestedProjectId}`,
    );
  }
  const workContextType = WorkContextType.PROJECT;

  const tagIds = readStringArray(body['tagIds'], 'tagIds');
  if (tagIds.includes(TODAY_TAG.id)) {
    throw new RequestError(
      400,
      'VALIDATION_ERROR',
      `${TODAY_TAG.id} is a virtual tag and cannot be assigned`,
    );
  }
  const knownTagIds = new Set(selectAllTagIds(state) as string[]);
  const unknownTagIds = tagIds.filter((id) => !knownTagIds.has(id));
  if (unknownTagIds.length > 0) {
    throw new RequestError(
      400,
      'VALIDATION_ERROR',
      `Unknown tagIds: ${unknownTagIds.join(', ')}`,
    );
  }
  const { timeEstimate, priority, isDone, dueDay, dueWithTime } = readCreateFields(body);
  const now = Date.now();

  const task = {
    ...DEFAULT_TASK,
    id: uuidv7(),
    title: title.trim(),
    projectId,
    tagIds,
    created: now,
    timeEstimate,
    isDone,
    attachments: [],
    ...(priority !== undefined ? { priority } : {}),
    ...(dueDay ? { dueDay } : {}),
    ...(dueWithTime !== undefined ? { dueWithTime } : {}),
    ...(isDone ? { doneOn: now } : {}),
  } as unknown as Task;

  // Last guard before the durable write: a 504 must not be followed by a
  // task that was created after the response was already sent.
  throwIfAborted(signal);
  const op = await appendLocalOperation(
    deps.adapter,
    deps.clientId,
    {
      actionType: ActionType.TASK_SHARED_ADD,
      opType: OpType.Create,
      entityType: 'TASK',
      entityId: task.id,
      actionPayload: {
        task,
        workContextId: projectId,
        workContextType,
        isAddToBacklog: false,
        isAddToBottom: true,
      },
    },
    signal,
  );
  await replayLocalOpOrThrow(deps, op);
  return task;
};

/**
 * Inbox-only create path. `projectId` and `tagIds` are intentionally ignored:
 * the Inbox is a fixed project and planning/tagging happens on other clients.
 */
const createInboxTaskFromBody = async (
  deps: HeadlessHttpDeps,
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<Task> => {
  const title = body['title'];
  if (typeof title !== 'string' || title.trim().length === 0) {
    throw new RequestError(400, 'VALIDATION_ERROR', 'title must be a non-empty string');
  }

  const { timeEstimate, priority, isDone, dueDay, dueWithTime } = readCreateFields(body);
  const now = Date.now();

  const task = {
    ...DEFAULT_TASK,
    id: uuidv7(),
    title: title.trim(),
    projectId: INBOX_PROJECT.id,
    tagIds: [],
    created: now,
    timeEstimate,
    isDone,
    attachments: [],
    ...(priority !== undefined ? { priority } : {}),
    ...(dueDay ? { dueDay } : {}),
    ...(dueWithTime !== undefined ? { dueWithTime } : {}),
    ...(isDone ? { doneOn: now } : {}),
  } as unknown as Task;

  throwIfAborted(signal);
  const op = await appendLocalOperation(
    deps.adapter,
    deps.clientId,
    {
      actionType: ActionType.TASK_SHARED_ADD,
      opType: OpType.Create,
      entityType: 'TASK',
      entityId: task.id,
      actionPayload: {
        task,
        workContextId: INBOX_PROJECT.id,
        workContextType: WorkContextType.PROJECT,
        isAddToBacklog: false,
        isAddToBottom: true,
      },
    },
    signal,
  );
  await replayLocalOpOrThrow(deps, op);
  return task;
};

// `parentId`/`subTaskIds` are intentionally NOT exposed here: the production
// app manipulates them via dedicated actions (convertToSubTask/addSubTask) and
// raw updates can create orphans, inconsistent links or cycles.
const ALLOWED_TASK_CHANGES = new Set([
  'title',
  'isDone',
  'doneOn',
  'dueDay',
  'dueWithTime',
  'timeEstimate',
  'priority',
  'tagIds',
  'projectId',
  'remindAt',
  'deadlineDay',
  'deadlineWithTime',
  'notes',
]);

/**
 * PATCH field readers distinguish three states: absent (key not supplied),
 * clear (`null`), and set (a validated value). Clears are persisted as literal
 * `null`: an `undefined` value would be dropped by the SQLite/SuperSync JSON
 * serialization and silently lose the clear on restart or on another device.
 * Every consumer of these fields (Today/Planner selectors, archive side
 * effects) uses `typeof ... === 'number'`/truthiness checks under which `null`
 * is treated as unset, so `null` is a safe durable clear value here (same
 * convention the existing `priority: null` clear already uses).
 */
const CLEAR: unique symbol = Symbol('clear');
type PatchValue<T> = T | typeof CLEAR | undefined;

const readOptionalTimestamp = (value: unknown, field: string): PatchValue<number> => {
  if (value === undefined) return undefined;
  if (value === null) return CLEAR;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RequestError(
      400,
      'VALIDATION_ERROR',
      `${field} must be a timestamp number or null`,
    );
  }
  return value;
};

const readPatchDueDay = (value: unknown, field: string): PatchValue<string> => {
  if (value === undefined) return undefined;
  if (value === null) return CLEAR;
  if (typeof value !== 'string' || !isValidDBDateStr(value)) {
    throw new RequestError(
      400,
      'VALIDATION_ERROR',
      `${field} must be a valid YYYY-MM-DD date or null`,
    );
  }
  return value;
};

const readPatchDueWithTime = (value: unknown): PatchValue<number> =>
  readOptionalTimestamp(value, 'dueWithTime');

/** Writes a patch value to `changes`: CLEAR becomes a literal `null`. */
const writeChange = (
  changes: Record<string, unknown>,
  key: string,
  value: PatchValue<unknown>,
): void => {
  if (value === undefined) return;
  changes[key] = value === CLEAR ? null : value;
};

const normalizeTaskChanges = (
  body: Record<string, unknown>,
  current: Task,
  state: unknown,
): Record<string, unknown> => {
  const raw = isRecord(body['changes']) ? body['changes'] : body;
  const unsupported = Object.keys(raw).filter((key) => !ALLOWED_TASK_CHANGES.has(key));
  if (unsupported.length > 0) {
    throw new RequestError(
      400,
      'VALIDATION_ERROR',
      `Unsupported task change fields: ${unsupported.join(', ')}`,
    );
  }
  const changes: Record<string, unknown> = {};

  if ('title' in raw) {
    if (typeof raw['title'] !== 'string' || raw['title'].trim().length === 0) {
      throw new RequestError(400, 'VALIDATION_ERROR', 'title must be a non-empty string');
    }
    changes['title'] = raw['title'].trim();
  }
  if ('isDone' in raw) {
    changes['isDone'] = readBoolean(raw['isDone'], 'isDone');
  }
  if ('doneOn' in raw) {
    writeChange(changes, 'doneOn', readOptionalTimestamp(raw['doneOn'], 'doneOn'));
  }

  // Decision #1: dueDay and dueWithTime are mutually exclusive. Enforce this
  // against the *resulting* task, not just the keys in this one request, so
  // patching dueDay on a task that has dueWithTime clears the latter (and vice
  // versa). Both set to concrete values in one request is still a 400.
  const hasDueDay = 'dueDay' in raw;
  const hasDueWithTime = 'dueWithTime' in raw;
  const dueDay = hasDueDay ? readPatchDueDay(raw['dueDay'], 'dueDay') : undefined;
  const dueWithTime = hasDueWithTime
    ? readPatchDueWithTime(raw['dueWithTime'])
    : undefined;
  const concreteDueDay = typeof dueDay === 'string' ? dueDay : undefined;
  const concreteDueWithTime = typeof dueWithTime === 'number' ? dueWithTime : undefined;
  if (concreteDueDay !== undefined && concreteDueWithTime !== undefined) {
    throw new RequestError(
      400,
      'VALIDATION_ERROR',
      'dueDay and dueWithTime are mutually exclusive',
    );
  }
  if (hasDueDay) {
    writeChange(changes, 'dueDay', dueDay);
    // A newly set dueDay clears an existing dueWithTime; an explicit clear of
    // dueDay leaves dueWithTime untouched.
    if (concreteDueDay !== undefined && typeof current.dueWithTime === 'number') {
      changes['dueWithTime'] = null;
    }
  }
  if (hasDueWithTime) {
    writeChange(changes, 'dueWithTime', dueWithTime);
    if (concreteDueWithTime !== undefined && typeof current.dueDay === 'string') {
      changes['dueDay'] = null;
    }
  }
  if ('timeEstimate' in raw) {
    changes['timeEstimate'] = readTimeEstimate(raw['timeEstimate']);
  }
  if ('priority' in raw) {
    if (raw['priority'] !== null) {
      const priority = Number(raw['priority']);
      if (![1, 2, 3].includes(priority)) {
        throw new RequestError(400, 'VALIDATION_ERROR', 'priority must be 1, 2 or 3');
      }
      changes['priority'] = priority;
    } else {
      changes['priority'] = null;
    }
  }
  if ('tagIds' in raw) {
    const tagIds = readStringArray(raw['tagIds'], 'tagIds');
    // Decision #2: TODAY is virtual and must never be written to task.tagIds.
    if (tagIds.includes(TODAY_TAG.id)) {
      throw new RequestError(
        400,
        'VALIDATION_ERROR',
        `${TODAY_TAG.id} is a virtual tag and cannot be assigned`,
      );
    }
    // Same rule as create: an unknown tag id is a caller error, not a tag
    // that silently appears in the store only on this device.
    const knownTagIds = new Set(selectAllTagIds(state as never) as string[]);
    const unknownTagIds = tagIds.filter((id) => !knownTagIds.has(id));
    if (unknownTagIds.length > 0) {
      throw new RequestError(
        400,
        'VALIDATION_ERROR',
        `Unknown tagIds: ${unknownTagIds.join(', ')}`,
      );
    }
    changes['tagIds'] = tagIds;
  }
  if ('projectId' in raw) {
    if (typeof raw['projectId'] !== 'string' || raw['projectId'].length === 0) {
      throw new RequestError(
        400,
        'VALIDATION_ERROR',
        'projectId must be a non-empty string',
      );
    }
    changes['projectId'] = raw['projectId'];
  }
  if ('remindAt' in raw) {
    writeChange(changes, 'remindAt', readOptionalTimestamp(raw['remindAt'], 'remindAt'));
  }
  // deadlineDay and deadlineWithTime are the same mutually exclusive pair.
  const hasDeadlineDay = 'deadlineDay' in raw;
  const hasDeadlineWithTime = 'deadlineWithTime' in raw;
  const deadlineDay = hasDeadlineDay
    ? readPatchDueDay(raw['deadlineDay'], 'deadlineDay')
    : undefined;
  const deadlineWithTime = hasDeadlineWithTime
    ? readOptionalTimestamp(raw['deadlineWithTime'], 'deadlineWithTime')
    : undefined;
  const concreteDeadlineDay = typeof deadlineDay === 'string' ? deadlineDay : undefined;
  const concreteDeadlineWithTime =
    typeof deadlineWithTime === 'number' ? deadlineWithTime : undefined;
  if (concreteDeadlineDay !== undefined && concreteDeadlineWithTime !== undefined) {
    throw new RequestError(
      400,
      'VALIDATION_ERROR',
      'deadlineDay and deadlineWithTime are mutually exclusive',
    );
  }
  if (hasDeadlineDay) {
    writeChange(changes, 'deadlineDay', deadlineDay);
    if (
      concreteDeadlineDay !== undefined &&
      typeof current.deadlineWithTime === 'number'
    ) {
      changes['deadlineWithTime'] = null;
    }
  }
  if (hasDeadlineWithTime) {
    writeChange(changes, 'deadlineWithTime', deadlineWithTime);
    if (
      concreteDeadlineWithTime !== undefined &&
      typeof current.deadlineDay === 'string'
    ) {
      changes['deadlineDay'] = null;
    }
  }
  if ('notes' in raw) {
    if (typeof raw['notes'] !== 'string') {
      throw new RequestError(400, 'VALIDATION_ERROR', 'notes must be a string');
    }
    changes['notes'] = raw['notes'];
  }
  const resultingIsDone =
    typeof changes['isDone'] === 'boolean' ? changes['isDone'] : current.isDone;
  const hasDoneOnChange = 'doneOn' in changes;
  if (resultingIsDone && hasDoneOnChange && changes['doneOn'] === null) {
    throw new RequestError(
      400,
      'VALIDATION_ERROR',
      'doneOn cannot be cleared while isDone is true; set isDone=false first',
    );
  }
  if (resultingIsDone && !hasDoneOnChange && typeof current.doneOn !== 'number') {
    changes['doneOn'] = Date.now();
  }
  changes['modified'] = Date.now();

  if (Object.keys(changes).length === 1) {
    throw new RequestError(400, 'VALIDATION_ERROR', 'No supported task changes supplied');
  }
  return changes;
};

const patchTaskFromBody = async (
  deps: HeadlessHttpDeps,
  id: string,
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<Task> => {
  const state = await firstValueFrom(deps.store);
  const current = selectTaskById(state, { id });
  if (!current || current.id !== id) {
    throw new RequestError(404, 'TASK_NOT_FOUND', `No task with id ${id}`);
  }
  const changes = normalizeTaskChanges(body, current, state);
  const requestedProjectId = changes['projectId'];
  if (typeof requestedProjectId === 'string') {
    const projectIds = (state as { projects?: { ids?: string[] } }).projects?.ids ?? [];
    if (!projectIds.includes(requestedProjectId)) {
      throw new RequestError(
        400,
        'VALIDATION_ERROR',
        `Unknown projectId ${requestedProjectId}`,
      );
    }
  }
  throwIfAborted(signal);
  const op = await appendLocalOperation(
    deps.adapter,
    deps.clientId,
    {
      actionType: ActionType.TASK_SHARED_UPDATE,
      opType: OpType.Update,
      entityType: 'TASK',
      entityId: id,
      actionPayload: { task: { id, changes } },
    },
    signal,
  );
  await replayLocalOpOrThrow(deps, op);
  const updated = selectTaskById(await firstValueFrom(deps.store), { id });
  if (!updated) {
    throw new Error(`Task ${id} disappeared after applying its update`);
  }
  return updated;
};

const handleRequest = async (
  req: IncomingMessage,
  res: ServerResponse,
  deps: HeadlessHttpDeps,
  signal: AbortSignal,
): Promise<void> => {
  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://localhost');
  } catch {
    writeJson(res, 400, {
      ok: false,
      error: { code: 'INVALID_URL', message: 'Malformed request URL' },
    });
    return;
  }
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method ?? 'GET';

  if (method === 'GET' && pathname === '/health') {
    writeJson(res, 200, { ok: true, data: { status: 'ok' } });
    return;
  }

  if (!isTokenValid(req.headers.authorization, deps.token)) {
    writeJson(res, 401, {
      ok: false,
      error: {
        code: 'UNAUTHORIZED',
        message: 'Send "Authorization: Bearer <token>"',
      },
    });
    return;
  }

  // No AppStateEffects in headless mode: refresh logical-today on every
  // request so midnight rollover and the configured start-of-day offset are
  // honoured (Today membership and add-to-Today both read these values).
  await refreshHeadlessToday(deps.store);

  if (method === 'GET' && pathname === '/status') {
    writeJson(res, 200, {
      ok: true,
      data: {
        ready: true,
        dbPath: deps.dbPath,
        clientId: deps.clientId,
        hydratedAt: deps.startedAt,
        snapshotSeq: deps.hydration.snapshotSeq,
        hadSnapshot: deps.hydration.hadSnapshot,
        replayedOps: deps.hydration.replayedOps,
        writeEnabled: true,
        superSyncEnabled: deps.sync?.enabled ?? false,
      },
    });
    return;
  }

  if (method === 'GET' && pathname === '/task-control/current') {
    writeJson(res, 200, {
      ok: true,
      data: selectCurrentTask(await firstValueFrom(deps.store)),
    });
    return;
  }

  if (method === 'GET' && pathname === '/inbox/tasks') {
    const paginationParams = parsePagination(url.searchParams);
    try {
      const result = await withSyncPull(
        deps,
        async () =>
          paginate(await listInboxTasks(deps, url.searchParams), paginationParams),
        signal,
      );
      writeJson(res, 200, {
        ok: true,
        data: result.data.items,
        pagination: result.data.pagination,
        sync: result.sync,
      });
    } catch (error) {
      if (error instanceof RequestError) throw error;
      writeJson(res, 502, {
        ok: false,
        error: {
          code: 'SYNC_PULL_FAILED',
          message: errorMessage(error),
        },
      });
    }
    return;
  }

  if (method === 'GET' && pathname === '/planner/tasks') {
    const fromDate = getDateParam(url.searchParams, 'fromDate');
    const toDate = getDateParam(url.searchParams, 'toDate');
    const includeDone = getBooleanParam(url.searchParams, 'includeDone', false);
    const queryText = getParam(url.searchParams, 'query')?.toLowerCase();
    const paginationParams = parsePagination(url.searchParams);
    try {
      const result = await withSyncPull(
        deps,
        async () =>
          paginate(
            await listPlannerTasks(deps, { fromDate, toDate, includeDone, queryText }),
            paginationParams,
          ),
        signal,
      );
      writeJson(res, 200, {
        ok: true,
        data: result.data.items,
        pagination: result.data.pagination,
        sync: result.sync,
      });
    } catch (error) {
      // Validation errors raised inside read() are caller errors, not sync
      // failures. Rethrow so the outer handler maps them to their real status
      // (e.g. 400 for an invalid `source`) instead of a misleading 502.
      if (error instanceof RequestError) throw error;
      writeJson(res, 502, {
        ok: false,
        error: {
          code: 'SYNC_PULL_FAILED',
          message: errorMessage(error),
        },
      });
    }
    return;
  }

  if (method === 'GET' && pathname === '/tasks') {
    const paginationParams = parsePagination(url.searchParams);
    try {
      const result = await withSyncPull(
        deps,
        async () => paginate(await listTasks(deps, url.searchParams), paginationParams),
        signal,
      );
      writeJson(res, 200, {
        ok: true,
        data: result.data.items,
        pagination: result.data.pagination,
        sync: result.sync,
      });
    } catch (error) {
      if (error instanceof RequestError) throw error;
      writeJson(res, 502, {
        ok: false,
        error: {
          code: 'SYNC_PULL_FAILED',
          message: errorMessage(error),
        },
      });
    }
    return;
  }

  if (method === 'POST' && pathname === '/inbox/tasks') {
    const body = await readJsonBody(req);
    const { task, sync } = await runWrite(
      deps,
      (writeSignal) => createInboxTaskFromBody(deps, body, writeSignal),
      signal,
    );
    writeJson(res, 201, { ok: true, data: task, sync });
    return;
  }

  if (method === 'POST' && pathname === '/tasks') {
    const body = await readJsonBody(req);
    const { task, sync } = await runWrite(
      deps,
      (writeSignal) => createTaskFromBody(deps, body, writeSignal),
      signal,
    );
    writeJson(res, 201, { ok: true, data: task, sync });
    return;
  }

  if (method === 'PATCH' && pathname.startsWith('/tasks/')) {
    const id = decodeTaskId(pathname);
    const body = await readJsonBody(req);
    const { task, sync } = await runWrite(
      deps,
      (writeSignal) => patchTaskFromBody(deps, id, body, writeSignal),
      signal,
    );
    writeJson(res, 200, { ok: true, data: task, sync });
    return;
  }

  if (method === 'GET' && pathname.startsWith('/tasks/')) {
    const id = decodeTaskId(pathname);
    const task = selectTaskById(await firstValueFrom(deps.store), { id });
    if (!task || task.id !== id) {
      writeJson(res, 404, {
        ok: false,
        error: { code: 'TASK_NOT_FOUND', message: `No task with id ${id}` },
      });
      return;
    }
    writeJson(res, 200, { ok: true, data: task });
    return;
  }

  if (
    method !== 'GET' &&
    (pathname.startsWith('/tasks') || pathname.startsWith('/task-control'))
  ) {
    writeJson(res, 501, NOT_IMPLEMENTED);
    return;
  }

  writeJson(res, 404, NOT_FOUND);
};

export const createHeadlessHttpServer = (
  baseDeps: Omit<HeadlessHttpDeps, 'runExclusive'>,
): Server => {
  let inFlight = 0;
  let exclusiveTail: Promise<unknown> = Promise.resolve();

  const runExclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = exclusiveTail.then(fn, fn);
    exclusiveTail = result.catch(() => undefined);
    return result;
  };
  const deps: HeadlessHttpDeps = { ...baseDeps, runExclusive };

  return createServer((req, res) => {
    if (inFlight >= MAX_CONCURRENT_REQUESTS) {
      writeJson(res, 429, {
        ok: false,
        error: {
          code: 'TOO_MANY_REQUESTS',
          message: `Too many concurrent requests (limit: ${MAX_CONCURRENT_REQUESTS})`,
        },
      });
      return;
    }
    inFlight++;
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      // Abort the real work (including in-flight SuperSync fetches). The
      // handler observes the signal, unwinds, and only then releases the
      // exclusive lock — no background sync outlives this 504.
      controller.abort(new RequestAbortError('Request deadline exceeded'));
      writeJson(res, 504, {
        ok: false,
        error: {
          code: 'REQUEST_TIMEOUT',
          message: `Request exceeded ${REQUEST_TIMEOUT_MS}ms while waiting for data or SuperSync`,
        },
      });
    }, REQUEST_TIMEOUT_MS);
    // Do not keep the process alive solely for the response timer.
    timeout.unref?.();
    void handleRequest(req, res, deps, controller.signal)
      .catch((error: unknown) => {
        // The deadline already produced the 504; a late rejection must not be
        // converted into a second response or a misleading error code.
        if (controller.signal.aborted) return;
        if (error instanceof RequestError) {
          writeJson(res, error.status, {
            ok: false,
            error: { code: error.code, message: error.message },
          });
          return;
        }
        writeJson(res, 500, {
          ok: false,
          error: {
            code: 'INTERNAL_ERROR',
            message: errorMessage(error),
          },
        });
      })
      .finally(() => {
        clearTimeout(timeout);
        inFlight--;
      });
  });
};
