# Headless REST server

A plain Node process that hydrates Super Productivity's real NgRx store from a
SQLite op-log and serves tasks over HTTP. It replaces the renderer as the data
owner; there is no Electron dependency and no IPC hop.

The server can read and write local tasks. When SuperSync credentials are
present, task-list reads (`GET /tasks`, `GET /planner/tasks` and `GET /inbox/tasks`)
poll SuperSync before responding, and task writes upload the new local op and
then poll again.

## Quick start

```bash
npm run headless:seed-demo   # optional: create a small todo_task.db for testing
npm run headless:start
```

First start prints the generated 32-character access token once. Reuse it:

```bash
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8881/tasks
curl http://127.0.0.1:8881/health
```

To choose the token yourself:

```bash
SP_HEADLESS_TOKEN=my-token npm run headless:start
```

## Configuration

| Setting                    | Default                          | Env override                         |
| -------------------------- | -------------------------------- | ------------------------------------ |
| SQLite file                | `<cwd>/todo_task.db`             | `SP_HEADLESS_DB_PATH`                |
| Bind address               | `127.0.0.1`                      | `SP_HEADLESS_HOST`                   |
| Port                       | `8881`                           | `SP_HEADLESS_PORT`                   |
| Access token               | generated once, stored in `meta` | `SP_HEADLESS_TOKEN`                  |
| SuperSync token            | unset (sync disabled)            | `SP_SUPERSYNC_ACCESS_TOKEN`          |
| SuperSync URL              | official hosted URL              | `SP_SUPERSYNC_BASE_URL`              |
| Sync encryption key        | unset                            | `SP_SUPERSYNC_ENCRYPTION_KEY`        |
| Encryption enabled         | true when key is set             | `SP_SUPERSYNC_IS_ENCRYPTION_ENABLED` |
| Refresh token              | unset                            | `SP_SUPERSYNC_REFRESH_TOKEN`         |
| Expiry timestamp           | unset                            | `SP_SUPERSYNC_EXPIRES_AT`            |
| Device client id           | generated and persisted          | `SP_SUPERSYNC_CLIENT_ID`             |
| Sync cursor file           | `<dbPath>.sync-cursor.json`      | `SP_SUPERSYNC_CURSOR_FILE`           |
| App version sent to server | omitted                          | `SP_SUPERSYNC_APP_VERSION`           |

**Do not paste credentials into chat or commit them.** Export them in the
shell or in an untracked `.env` file used by your process manager. SuperSync is
E2EE-mandatory for writes: if encryption is enabled (the default when a key is
present), `SP_SUPERSYNC_ENCRYPTION_KEY` is required for both pulling encrypted
ops and uploading local ops.

The web client keeps its existing port and its own IndexedDB op-log. The two
processes do not share memory or IPC; they converge through SuperSync.

Example:

```bash
export SP_SUPERSYNC_ACCESS_TOKEN='...'
export SP_SUPERSYNC_ENCRYPTION_KEY='...'
npm run headless:start
```

## Endpoints

All routes except `/health` require `Authorization: Bearer <token>`.

| Method                                        | Path                    | Result                                                                      |
| --------------------------------------------- | ----------------------- | --------------------------------------------------------------------------- |
| `GET`                                         | `/health`               | `{"ok":true,"data":{"status":"ok"}}` (no token required)                    |
| `GET`                                         | `/status`               | Hydration summary, client id and SuperSync state                            |
| `GET`                                         | `/tasks`                | Task list; polls SuperSync first; filters below                             |
| `GET`                                         | `/planner/tasks`        | Dated Planner tasks, oldest day first; polls SuperSync first; filters below |
| `GET`                                         | `/inbox/tasks`          | Active tasks in the fixed `INBOX_PROJECT`; polls SuperSync first            |
| `GET`                                         | `/tasks/:id`            | Single task; local view, no SuperSync poll                                  |
| `GET`                                         | `/task-control/current` | Live current task or `null`; local view                                     |
| `POST`                                        | `/tasks`                | Create task; local op → upload → poll; `201`                                |
| `POST`                                        | `/inbox/tasks`          | Create task in Inbox; ignores body `projectId`/`tagIds`; `201`              |
| `PATCH`                                       | `/tasks/:id`            | Update task; local op → upload → poll; `200`                                |
| Other writes to `/tasks*` or `/task-control*` | —                       | `501 NOT_IMPLEMENTED`                                                       |
| Any other path                                | —                       | `404 NOT_FOUND`                                                             |

All responses are JSON. Success is `{"ok":true,"data":...}`; list and write
responses also include a top-level `sync` object. Errors are
`{"ok":false,"error":{"code":"...","message":"..."}}`.

List responses (`/tasks`, `/inbox/tasks`, `/planner/tasks`) additionally include
`pagination`:

```json
{
  "ok": true,
  "data": [],
  "pagination": {
    "offset": 0,
    "limit": null,
    "total": 0,
    "returned": 0,
    "hasMore": false
  },
  "sync": {
    "enabled": false,
    "ok": true,
    "uploadedOps": 0,
    "downloadedOps": 0,
    "appliedOps": 0
  }
}
```

| Status | Code(s)                                                           | Meaning                                 |
| ------ | ----------------------------------------------------------------- | --------------------------------------- |
| `200`  | —                                                                 | read or update succeeded                |
| `201`  | —                                                                 | create succeeded                        |
| `400`  | `INVALID_URL`, `INVALID_JSON`, `INVALID_BODY`, `VALIDATION_ERROR` | malformed request                       |
| `401`  | `UNAUTHORIZED`                                                    | missing or invalid Bearer token         |
| `404`  | `NOT_FOUND`, `TASK_NOT_FOUND`                                     | unknown route or task id                |
| `413`  | `PAYLOAD_TOO_LARGE`                                               | JSON body exceeds 1 MB                  |
| `429`  | `TOO_MANY_REQUESTS`                                               | more than 50 concurrent requests        |
| `500`  | `INTERNAL_ERROR`                                                  | unexpected server error                 |
| `504`  | `REQUEST_TIMEOUT`                                                 | request or SuperSync call exceeded 15 s |
| `501`  | `NOT_IMPLEMENTED`                                                 | write operation not supported           |

A `504` on a write is not an idempotency guarantee: the SQLite commit may have
completed just before the deadline. Query the task list before retrying a write.

A failed SuperSync pull no longer turns a list read into `502`. The server
returns the local data with `sync.ok: false` and `sync.error` set, so an
offline headless client can still read tasks.

`/tasks` filters: `query` (case-insensitive title substring), `projectId`
(exact id), `tagId` (exact tag id, or `TODAY` for the virtual Today list),
`includeDone` (`1`/`true` includes completed tasks, default `false`), and
`source=active\|archived\|all` (default `active`), plus `offset` (0-based) and
`limit` (positive integer) for pagination. `/inbox/tasks` accepts the same
filters except that it always restricts to active `INBOX_PROJECT` tasks.
Pagination is applied after filtering and sorting.

`tagId=TODAY` uses the production `selectTodayTaskIds` selector, so membership
comes from `dueDay` / `dueWithTime`, not from a fake `TODAY` entry in
`task.tagIds`. Date query parameters must be real calendar dates: `2026-02-30`
and `2026-13-40` are rejected with `400 VALIDATION_ERROR`.

`GET /task-control/current` usually returns `null` after hydration: the
production `task.reducer` deliberately clears `currentTaskId` inside
`loadAllData`. It reports the live value only; there is no write path yet to
set it.

Only the task-list routes `/tasks`, `/planner/tasks` and `/inbox/tasks` trigger
SuperSync polling. `/tasks/:id` and `/task-control/current` stay local and fast.

### List tasks

```bash
# active, undone tasks
curl -H "Authorization: Bearer $TOKEN" \
  "http://127.0.0.1:8881/tasks"

# tasks in one project
curl -H "Authorization: Bearer $TOKEN" \
  "http://127.0.0.1:8881/tasks?projectId=PJ_OF_CHOICE&includeDone=0"

# single task and current task (local views, no SuperSync poll)
curl -H "Authorization: Bearer $TOKEN" \
  "http://127.0.0.1:8881/tasks/TASK_ID"
curl -H "Authorization: Bearer $TOKEN" \
  "http://127.0.0.1:8881/task-control/current"
```

### Planner tasks

Planner tasks are tasks with a `dueDay` (or a `dueWithTime`, grouped by its
logical day). `dueWithTime` takes priority when both legacy fields are present,
matching the production Today selector. They are returned oldest day first, so
past days come before today and future days.

```bash
curl -H "Authorization: Bearer $TOKEN" \
  "http://127.0.0.1:8881/planner/tasks?limit=20"

# past days up to and including today
curl -H "Authorization: Bearer $TOKEN" \
  "http://127.0.0.1:8881/planner/tasks?toDate=$(date +%F)&limit=20"
```

Filters: `limit` (positive integer), `offset` (0-based), `fromDate` / `toDate`
(`YYYY-MM-DD`, inclusive), `includeDone` (`1`/`true`, default `false`) and
`query` (title substring). Undated tasks and archived projects are excluded. Calendar events,
deadline markers and recurrence projections shown in the Planner UI are not
real tasks and are not returned.

### Inbox workflow

The Inbox is a fixed project with id `INBOX_PROJECT`. Use the dedicated routes
when the headless server is only a capture inbox and planning happens on other
clients:

```bash
curl -H "Authorization: Bearer $TOKEN" \
  "http://127.0.0.1:8881/inbox/tasks?includeDone=0"

curl -X POST http://127.0.0.1:8881/inbox/tasks \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"title":"Follow up with Alice","timeEstimate":15,"dueDay":"2026-12-09"}'
```

`POST /inbox/tasks` accepts the same basic fields as `POST /tasks` except that
`projectId` and `tagIds` are ignored: the task is always assigned to
`INBOX_PROJECT` with no tags. Both create routes support `title`,
`timeEstimate`, `priority`, `isDone`, `dueDay` and `dueWithTime`.

You can also read Inbox tasks through the generic route:

```bash
curl -H "Authorization: Bearer $TOKEN" \
  "http://127.0.0.1:8881/tasks?projectId=INBOX_PROJECT"
```

### Create task

```bash
curl -X POST http://127.0.0.1:8881/tasks \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"title":"Write release notes","projectId":"PJ_OF_CHOICE","tagIds":[],"dueDay":"2026-12-09"}'
```

`projectId` is optional. When omitted, the first unarchived project in local
state is used; if there is no active project, the fixed `INBOX_PROJECT` is used.
`TODAY` is a virtual tag and is never accepted as a `projectId` or assigned
through `tagIds`. Every id in `tagIds` must already exist in local state; an
unknown id returns `400 VALIDATION_ERROR`.

### Update task

```bash
curl -X PATCH http://127.0.0.1:8881/tasks/TASK_ID \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"changes":{"title":"Write release notes v2","isDone":true}}'
```

Supported change keys include `title`, `isDone`, `doneOn`, `dueDay`,
`dueWithTime`, `timeEstimate`, `priority`, `tagIds`, `projectId`, `remindAt`,
`deadlineDay`, `deadlineWithTime` and `notes`. `parentId` and `subTaskIds` are
deliberately rejected: raw updates would create orphan tasks or cycles.
`dueDay` / `dueWithTime` and `deadlineDay` / `deadlineWithTime` are mutually
exclusive. Patching one concrete value clears the other on the stored task;
sending both concrete values in one request returns `400`. Passing `null` for
any of these date fields (or `doneOn` / `remindAt`) clears it, so clearing is
durable across restarts and SuperSync instead of being dropped by JSON
serialization. `tagIds` is validated like on create: `TODAY` and unknown ids
return `400`. Clearing `doneOn` while the task would remain done also returns
`400` — set `isDone: false` first, otherwise the task would be "done" with no
completion timestamp. JSON `null` for `isDone` / `priority` / `timeEstimate` on
create is treated the same as an absent field.

Write responses contain a `sync` object. A local write is still durably saved
when SuperSync is unavailable; in that case the HTTP status is `201`/`200` and
`sync.ok` is `false` with a message. Local ops the server permanently rejects
are marked `rejectedAt` in SQLite and stop being retried.

## Storage and sync

- SQLite is opened in WAL mode with a 5 s busy timeout. One writer per DB file.
- Hydration is snapshot → `loadAllData` → tail ops → `bulkApplyOperations`.
  Older snapshot and op `schemaVersion`s are upgraded in memory with the shared
  1→2→3→4 migration chain, so legacy databases boot without a manual re-sync.
  Migration results are not written back to `state_cache`; a snapshot newer
  than the current build is still rejected. Hydration uses the same bulk-replay
  failure collector as live pulls: remote rows that replay successfully are
  checkpointed to `applied`, while rows reported as reducer failures keep
  `failed` so the next pull retries them instead of applying an additive op
  twice. Both `loadAllData` dispatches (snapshot and full-state shortcut) are
  wrapped in the loadAllData failure collector: a reducer throw fails startup
  instead of silently booting against a frozen/empty store, and a rejected
  full-state payload is never checkpointed to `applied`. A local op whose
  reducer rejects during hydration is quarantined with `reducerRejectedAt`, so
  it is never uploaded to SuperSync as an op this machine never applied.
  After the tail replay, hydration also drains any remote row still at
  `archive_pending` whose seq is already covered by the snapshot: it re-runs
  only the archive side effect (no reducer replay — that effect is in the
  snapshot) and checkpoints it to `applied`. A `failed` row is deliberately NOT
  drained, because headless also uses `failed` for reducer rejections whose
  effect is absent from state; checkpointing those would hide a missing effect.
- The token is persisted in the `meta` store as `headless_rest_api_token`.
- Provider-refreshed SuperSync auth tokens are persisted in the `meta` store as
  `headless_supersync_credentials`. Only `accessToken` / `refreshToken` /
  `expiresAt` are stored: `baseUrl`, `encryptKey` and `isEncryptionEnabled`
  always come from the environment, so rotating the E2EE key or URL takes
  effect immediately and the passphrase never enters DB backups. The environment
  token is the baseline: a changed env token is an explicit rotation and
  overrides the persisted one. Legacy records written by older builds (a
  `config` object or `encryptKey`/`baseUrl` keys in `meta`) are rewritten to the
  token-only shape at startup, so old secrets do not survive in backups.
- The client id is persisted in the `client_id` store and used for vector
  clocks and SuperSync's `excludeClient` filter. It must satisfy the SuperSync
  client-id format (at least 5 characters).
- Local writes atomically append an op and increment the vector clock, then
  replay it through the production bulk meta-reducer. A reducer replay failure
  quarantines the op instead of reporting a false success.
- Logical Today is refreshed on every request from the current time and the
  configured start-of-day setting, because headless does not run the renderer's
  `AppStateEffects`. In Docker set `TZ` to your timezone; UTC containers would
  otherwise use UTC calendar days.
- `GET /tasks`, `GET /planner/tasks` and `GET /inbox/tasks` download new remote ops, decrypt them
  when enabled, persist them as `pending`, merge clocks, replay reducers, apply
  archive side effects, and only then mark them `applied`. The bulk meta-reducer
  keeps replaying after an ordinary reducer failure, so only the op reported by
  the failure collector is marked `failed`; successful ops in the same batch get
  their archive side effects committed before being marked `applied`. A
  full-state failure rolls back the whole batch, so all rows are retried. An
  archive failure leaves the row at `archive_pending`, so the next pull retries
  only that step. The cursor is not advanced on any of these failures.
- Writes upload pending local ops in batches of `MAX_OPS_PER_UPLOAD_REQUEST` and
  then poll SuperSync again. Uploads after a write and vector-clock merges share
  the same exclusive section to avoid clock races.
- A remote full-state op is refused only when it appears AFTER an unsynced
  local op in seq order, because replaying it would overwrite that local
  change. A full-state prefix followed by local edits is safe and boots
  normally. Skipping only the snapshot shortcut is insufficient because
  `bulkApplyOperations` would replay the full-state op again; the dangerous
  order fails closed with a conflict message. If accepted, archive tables are
  replaced as part of the import.
- Remote `moveToArchive` / `restoreTask` ops maintain the archive tables after
  reducer replay (production's ArchiveOperationHandler order), so
  `source=archived` sees the same tasks other clients see. Startup hydration
  replays the same side effects after tail ops to repair a crash window.
  `ARCHIVE_COMPRESS` / `ARCHIVE_FLUSH_YOUNG_TO_OLD` are not implemented; when
  received they are logged with a warning so a long-running instance does not
  silently diverge from a renderer.
- The SuperSync cursor lives in a small JSON file, written atomically with an
  fsync before rename. With `hasMorePiggyback`, the cursor advances only to the
  largest seq actually received, never blindly to `latestSeq`.
- A sequence gap is surfaced as an error instead of silently skipping history.
  An encrypted op received without `SP_SUPERSYNC_ENCRYPTION_KEY` is also
  refused instead of being applied as ciphertext.

- Each request has a 15 s deadline. The deadline aborts a per-request
  `AbortSignal` that is combined with the provider's own 75 s signal, so a
  stalled download, upload or retry backoff stops immediately. The exclusive
  section waits for the sync call to settle before releasing the lock, and both
  queued writes and the SQLite append check the signal before creating an op.
  The client receives `504 REQUEST_TIMEOUT`. A 504 is **not** an idempotency
  guarantee: if the abort lands after the SQLite commit, the write succeeded
  even though the client saw a timeout. Query before retrying a write.

## Generated files

`npm run headless:build` first runs the patched TypeScript compiler so typia
validators are inlined, then bundles the emitted JavaScript into
`.headless-server.cjs` next to this README. The intermediate output lives in
`.headless-tsc/`. `npm run headless:unit-build` bundles `unit-tests.ts` into
`.headless-unit-tests.cjs`. All three are gitignored.

This two-step build is required: esbuild alone does not run typia's TypeScript
transform, and encrypted full-state ops use typia for integrity validation. A
bundle built by esbuild alone fails at runtime with "no transform has been
configured" when SuperSync sends such an op.

The database file is `todo_task.db` in the working directory and is gitignored.

Run `npm run test:headless` to build and execute both the focused unit tests
(token rotation, legacy credential cleanup, abort helpers, partial remote-op
failure, hydration conflict, archive idempotence, logical Today) and the
end-to-end smoke tests against temporary SQLite files (no SuperSync credentials
required).
