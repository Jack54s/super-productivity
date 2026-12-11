# Headless REST Server — Read-Only Phase 1

**Status:** Phase 1 server implemented; task writes and SuperSync polling bridge implemented  
**Date:** 2026-12-04  
**Last updated:** 2026-12-10
**Goal:** Run Super Productivity's data layer in a plain Node process, expose tasks over HTTP, keep SuperSync download working, drop Electron.

---

## Sections

1. [What we are actually replacing](#1-what-we-are-actually-replacing)
2. [Reusable assets already in the repo](#2-reusable-assets-already-in-the-repo)
3. [Target architecture](#3-target-architecture)
4. [Work breakdown](#4-work-breakdown)
5. [Risks and unknowns](#5-risks-and-unknowns)
6. [Out of scope for phase 1](#6-out-of-scope-for-phase-1)
7. [Decisions (settled 2026-12-04)](#7-decisions-settled-2026-12-04)
8. [Appendix A — Key file references](#appendix-a--key-file-references)
9. [Appendix B — Settled configuration summary](#appendix-b--settled-configuration-summary)

---

## 1. What we are actually replacing

A common assumption is that Electron's main process holds the task data and only the  
renderer renders it. **That is not the case.** A scan of `electron/` finds no reference  
to `SUP_OPS` or IndexedDB anywhere in the main process. Task data lives exclusively in  
the renderer's IndexedDB.

So "replace the Electron main process" is really **"replace the renderer"** — the Angular  
app is what owns state. The main process only does windows, tray, shortcuts, certificates,  
and sync-file proxying. Removing Electron does not touch the data layer at all, which is  
why decision 4 (drop Electron) carries almost no data-migration cost.

The web build (`buildFrontend:prodWeb`) is the same renderer code and is unaffected.

### 1.1 Current read path (verified)

```
IndexedDB SUP_OPS
  ├─ ops            ← source of truth
  ├─ state_cache    ← load-time accelerator only
  ├─ archive_young / archive_old   ← archived tasks, separate path
  └─ vector_clock, client_id, meta, import_backup
        │
        ▼
OperationLogHydratorService.hydrateStore()
  loadStateCache() → dispatch(loadAllData(snapshot)) → _replayTailOps()
        │
        ▼
NgRx store · tasks slice        ← the only runtime read source
        │
        ├─ selectors (task.selectors.ts)
        └─ WorkContextService / TaskService
        │
        ▼
UI (toSignal)  |  Local REST API routes (firstValueFrom)
```

### 1.2 What phase 1 must preserve

- `ops` stays the source of truth; `state_cache` stays a cache.
- Hydration order: snapshot → replay tail. Never skip the tail.
- Selector semantics, especially the "today" computation (`dueDay` + `startOfNextDayDiffMs`).
- Archive reads via `ArchiveStoreService`, a separate branch from `tasks` slice.

---

## 2. Reusable assets already in the repo

Three findings materially reduce the estimate.

### 2.1 A complete SQLite adapter exists in git history

`docs/sync-and-op-log/sqlite-migration.md` says the SQLite backend was "parked" and the  
code removed. It was, but the implementation is intact at commit `992c81d1cb`:

```bash
git show 992c81d1cb:src/app/op-log/persistence/sqlite-op-log-adapter.ts   # 889 lines
```

It is unusually well-suited to this task:

- It depends on a **two-method port** (`run(sql, params)` / `query(sql, params)`), not on  
  `@capacitor-community/sqlite`. The header comment states this explicitly.
- It maps each IndexedDB store to a table with a JSON `value` column plus extracted  
  index columns, driven by the existing `OP_LOG_DB_SCHEMA`.
- It maps errors to the same `DOMException` names the store's catch blocks expect  
  (`ConstraintError`, `QuotaExceededError`).
- It already implements the FIFO queue / `BEGIN IMMEDIATE` serialization that  
  `op-log-db-adapter.ts` line ~170 says a single-connection backend MUST provide.

**Why it was parked matters:** the stated reason is that the original motivation (protect  
native iOS/Android from WebView IndexedDB eviction) was already covered by native backups.  
It is **not** a technical failure. The reopen condition in the doc is narrow ("confirmed  
IndexedDB eviction loss"), but our situation is a different backend requirement — Node has  
no IndexedDB at all — so the doc's condition does not apply. This should be recorded in  
`ARCHITECTURE-DECISIONS.md` rather than silently overridden.

### 2.2 The reducer layer has no _direct_ Angular dependency — but the graph does

**Corrected 2026-12-04 by measurement, not inspection.** The first version of this
section claimed the reducer layer "can run in Node unmodified". Reading the five files
below confirms none of them _import_ Angular. That is true and it is not sufficient.

| File                                               | Direct Angular / browser imports          |
| -------------------------------------------------- | ----------------------------------------- |
| `features/tasks/store/task.reducer.ts`             | none (`@ngrx/store`, `@ngrx/entity` only) |
| `features/tasks/store/task.reducer.util.ts`        | none                                      |
| `features/tasks/store/task.adapter.ts`             | none (`createEntityAdapter`)              |
| `op-log/capture/operation-capture.meta-reducer.ts` | none                                      |
| `core/log.ts`                                      | none                                      |

`task.reducer.ts` reaches **141 local modules** transitively, and that graph does pull in
`@angular/core`, `@capacitor/core`, `@ngx-formly/core`, `chart.js`, and `typia`. Two
module-scope landmines were found and fixed:

```
task.reducer.ts
  → util/dev-error.ts
    → util/native-dialogs.ts
      → app.constants.ts        ← window.ea, navigator.userAgent at module scope
        ├─ util/is-android-web-view.ts   ← window.SUPAndroid at module scope
        └─ util/is-native-platform.ts    ← Capacitor.isNativePlatform() at module scope
```

`window` does not exist in Node (`navigator` does, since Node 21), so `app.constants.ts`
threw `ReferenceError: window is not defined` on import — before any reducer could be
constructed. Probes in `tools/headless-probe/` reproduce and verify this.

**What was changed** (behaviour in the browser is unchanged):

- `app.constants.ts` — `window.ea` reads go through a guarded `electronBridge()` accessor.
- `util/is-android-web-view.ts` — guarded `window` read; flags are `false` off-browser.
- `util/dev-error.ts` — no longer imports `native-dialogs` statically. It exposes
  `setDevErrorDialogHandlers()`, and `main.ts` installs the real `alertDialog` /
  `confirmDialog` at bootstrap. Outside a browser, `devError` logs instead of prompting.

After those changes the probe reports **0 module-scope `window`/`document` blockers**.

**The residual dependency is `@angular/core`, and it is not going away.** It arrives
through the data-model chain, not through `devError`:

```
task.reducer.ts → root-store/meta/load-all-data.action.ts
  → op-log/model/model-config.ts
    → features/config/default-global-config.const.ts
      → imex/sync/onedrive-auth-mode.const.ts
        → app.constants.ts            → @angular/core (InjectionToken)
        → util/is-native-platform.ts  → @capacitor/core (Capacitor)
```

`IS_ONEDRIVE_SUPPORTED = IS_ELECTRON || IS_NATIVE_PLATFORM` is evaluated at module scope,
and `IS_NATIVE_PLATFORM` calls `Capacitor.isNativePlatform()` at module scope.

So the honest statement is: **the reducer layer runs in Node only if `@angular/core` and
`@capacitor/core` load in Node.** Both are plain JS with no DOM requirement for the parts
we touch (`InjectionToken` is a class; Capacitor's web implementation reads `window` but
guards it). This is testable and almost certainly fine — but it is an assumption that must
be confirmed by actually running P0.1, not by reading imports. The plan's estimate no
longer rests on "unmodified"; it rests on "loads, with the two guards above".

### 2.3 REST routes already exist

`src/app/features/tasks/local-rest-api-task-routes.service.ts` (1094 lines) already  
implements `GET /tasks` (with `query` / `projectId` / `tagId` / `includeDone` / `source`  
filters), `POST /tasks`, `PATCH` / `DELETE /tasks/:id`, `/task-control/*`, `/status`.  
The router (`local-rest-api-router.service.ts`) gates on data-loaded and dispatches to  
feature routes.

The only thing that makes these Electron-bound is the transport: `electron/local-rest-api.ts`  
receives HTTP and forwards over IPC to the renderer. Replacing that hop with a direct call  
reuses all the route logic.

---

## 3. Target architecture

```
┌──────────────────────────────────────────────────────────────┐
│  Node process (headless)        HTTP 127.0.0.1:8881          │
│                                 │  Bearer token required     │
│  HTTP server (reuse route logic)◄┘                           │
│        │                                                     │
│        ▼                                                     │
│  LocalRestApiRouterService (direct call, no IPC)             │
│        │                                                     │
│        ▼                                                     │
│  NgRx store · tasks slice  ── selectors ──► responses        │
│        ▲                                                     │
│        │ loadAllData + replay                                │
│  OperationLogHydratorService                                 │
│        │                                                     │
│        ├─► OpLogDbAdapter ──► SqliteOpLogAdapter ──► file    │
│        └─► (downstream sync only) OperationLogDownload       │
│                                        │                     │
└────────────────────────────────────────┼─────────────────────┘
                                         ▼
                                    SuperSync server

         ┌──────────────────────────────────────┐
         │  Web client (unchanged port)         │  ← independent,
         │  its own IndexedDB op-log            │    converges via
         └──────────────────────────────────────┘    SuperSync only
```

Storage: `<workspace>/todo_task.db` (SQLite, WAL). Sync: download-only in phase 1.
Writes: rejected with `501 Not Implemented`. The headless process and the web client share
no database and no IPC channel — see D2 and R10.

---

## 4. Work breakdown

Ordered by dependency. Each item states its exit criterion.

### Phase 0 — Feasibility spike (do this first, it can invalidate the rest)

**P0.0 Static import-graph audit — DONE 2026-12-04.**  
`tools/headless-probe/probe-imports.mjs` and `probe-path.mjs` walk the graph from
`task.reducer.ts` and report module-scope browser-global access and shortest paths to any
bare specifier. Findings and the three guards they required are in §2.2. Current state:
0 module-scope `window`/`document` blockers; `@angular/core` + `@capacitor/core` still in
the graph via the data-model chain.

**P0.1 Bootstrap a Node entry that builds the store — DONE 2026-12-08.**  
`tools/headless-probe/p0-reducer-entry.ts`, bundled by esbuild to CJS and run in bare Node.
The **real** `taskReducer` and `selectAllTasks` were used (not mocks). Output:

```
feature name: tasks
reducer type: function
initial ids: 0
after loadAllData ids: 2
selectAllTasks count: 2
titles: Fixture A, Fixture B

P0.1 PASS: reducer + selectors loaded, dispatched and read in bare Node.
```

Build command (reproducible):

```bash
node node_modules/esbuild/bin/esbuild tools/headless-probe/p0-reducer-entry.ts \
  --bundle --platform=node --format=cjs --target=node22 \
  --outfile=tools/headless-probe/.p0-reducer-entry.cjs \
  --alias:src=./src --tsconfig=tsconfig.base.json
node tools/headless-probe/.p0-reducer-entry.cjs
```

Two non-obvious requirements discovered while doing it:

- The entry must `import '@angular/compiler'` **first** (see P0.3).
- `loadAllData` takes `{ appDataComplete: {...} }`, not the bare data object.

**P0.2 Verify the transitive slice set — DONE 2026-12-08.**  
Mapped from the route service → `TaskService` / `ProjectService` → their selectors:

| Endpoint group                         | Selectors used                                                                                                                       | Required slices                            |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------ |
| `GET /tasks`, `GET /tasks/:id`         | `selectAllTasks`, `selectTaskById`, `selectTaskEntities`                                                                             | `tasks`                                    |
| `GET /task-control/current`            | `selectCurrentTask`, `selectCurrentTaskId`                                                                                           | `tasks`                                    |
| `GET /tasks?tagId=TODAY` / Today views | `selectTodayTaskIds` → `selectTagFeatureState`, `selectTaskSchedulingSnapshotRecord`, `selectTodayStr`, `selectStartOfNextDayDiffMs` | `tasks`, `tags`, `appState`                |
| `GET /tasks?projectId=…`               | `selectTasksByTag` / project filters, `selectProjectById`                                                                            | `tasks`, `projects`                        |
| `GET /archive`                         | `selectArchivedProjects` + `ArchiveStoreService` (separate stores)                                                                   | `projects`, `archive_young`, `archive_old` |
| `GET /status`                          | hydration state only                                                                                                                 | none (plus hydration flag)                 |

`selectTodayStr` and `selectStartOfNextDayDiffMs` come from `appState` via
`src/app/root-store/app-state/app-state.selectors.ts`. So the minimal headless store is
**`tasks` + `tags` + `projects` + `appState`**, with archive stores added only when the
archive endpoints are wired. No config slice is needed for the read-only endpoints.

**P0.3 Confirm residual deps load in Node — DONE 2026-12-08.**  
`tools/headless-probe/probe-node-deps.mjs`, all green:

```
OK   import @angular/core             exports: 529
OK   new InjectionToken(...)          InjectionToken PROBE
OK   import @capacitor/core           exports: 14
OK   Capacitor.isNativePlatform()     false / web
OK   import @ngrx/store               createReducer: function, createSelector: function
OK   import @ngrx/entity              createEntityAdapter: function
OK   createReducer + invoke           result: 1
```

**Additional finding:** `@ngrx/store` cannot be imported in bare Node without
`import '@angular/compiler'` first — otherwise Angular throws
`The injectable 'ActionsSubject' needs to be compiled using the JIT compiler`.
This is a hard requirement for the headless entry and is why P0.1 passed only after the
preload was added. `@angular/compiler` is a normal dependency, not a new package.

> All three Phase 0 gates passed. The "reuse the reducer layer" premise holds, with the
> two source guards from §2.2 and the compiler preload. Phase 1 can proceed.

### Phase 1 — Storage backend

**P1.1 Restore `sqlite-op-log-adapter.ts` from `992c81d1cb`**, adapting imports to the  
current tree. Do not re-add `sql.js` as a test dependency — write the fake against the  
two-method port instead.

**P1.2 Implement `SqliteDb` — DONE 2026-12-08, using `node:sqlite`, not `better-sqlite3`.**  
Node 22 ships a built-in synchronous SQLite binding (`DatabaseSync`), verified working
without any flag: `CREATE TABLE` / `INSERT` / `SELECT` all pass. Only a one-line
experimental warning, suppressible via `--no-warnings` or `process.emitWarning`.

**Decision change:** the original plan called for `better-sqlite3` as "the only new native
dependency". That is no longer necessary — using `node:sqlite` means **zero new packages**
and no native build toolchain. Trade-off: the module is marked experimental in Node 22,
so pin Node ≥ 22 in the deployment docs. If the API changes in a later Node major, the
only file to touch is `src/app/op-log/persistence/node-sqlite-db.ts`.

Implementation: `src/app/op-log/persistence/node-sqlite-db.ts` — `run` →
`prepare(sql).run(...params)` with `changes` / `lastId` mapping; `query` → `.all(...params)`.
Constructor applies `PRAGMA journal_mode = WAL` and `PRAGMA busy_timeout = 5000`.

**P1.3 Point the adapter at `<workspace>/todo_task.db`, in WAL mode — DONE 2026-12-09.**  
`tools/headless-server/config.ts` resolves the path as
`SP_HEADLESS_DB_PATH ?? path.join(process.cwd(), 'todo_task.db')`.
Open with `PRAGMA journal_mode = WAL` and `PRAGMA busy_timeout = 5000` (see R8). Add
`todo_task.db`, `todo_task.db-wal`, `todo_task.db-shm` to `.gitignore` in the same commit
(see R9).

**P1.4 Add a Node-side `OP_LOG_DB_ADAPTER_FACTORY` provider — DONE 2026-12-09.**  
`tools/headless-server/store.ts` overrides the token in the environment injector
with a factory returning the SQLite adapter. The token already exists for exactly
this purpose — its doc comment describes the intended override.

**P1.5 Port `runDbUpgrade` to SQLite DDL** if the historical adapter does not already
derive DDL from `OP_LOG_DB_SCHEMA`. Check first; the header comment suggests it does.

**P1.1–P1.5 end-to-end — DONE 2026-12-08.** `tools/headless-probe/p1-sqlite-entry.ts`
exercised the restored adapter against a real file:

```
stores: 8
DDL applied: 8 tables
added seqs: 1, 2, 3
read back: 3 ops
after 10 concurrent writes: 13
closed; reopening...
after reopen (no DDL re-applied): 13 ops
adoptConnection works: 1

P1 PASS: SQLite adapter persists, serializes and satisfies the contract.
```

Notes on the two contract drifts found and fixed:

- The adapter was restored from `992c81d1cb` unchanged except for one thing: the current
  `OpLogDbAdapter` requires `adoptConnection()` (the old one omitted it). Added as an
  alias for constructor injection; no behavioural change on the Node path.
- `init()` no longer exists on the interface but remains on the class as an extra method.
  The headless entry calls it explicitly during startup. This is intentional.

Exit criterion still open: hydrate a **populated** SQLite file through
`OperationLogHydratorService` and read tasks back — that depends on Phase 2's slim
hydrator, not on the storage layer.

### Phase 2 — Downstream sync

**P2.0 Architecture probe — DONE 2026-12-08. The plan's "fork a slim hydrator" idea is
wrong; reuse is cheaper.** Two probes changed the approach:

1. `tools/headless-probe/p2-meta-reducers-entry.ts` — the entire `META_REDUCERS` registry
   (19 functions) loads in bare Node. It includes `bulkOperationsMetaReducer`, which is
   how tail ops are replayed (`bulkApplyOperations` is a _meta-reducer_ action, not a
   normal reducer action). Replicating that chain by hand would be both large and
   order-sensitive — the registry header explicitly warns about phase ordering.
2. `tools/headless-probe/p2-angular-store-entry.ts` — a real NgRx `Store` can be built in
   bare Node with Angular DI:

   ```ts
   const injector = createEnvironmentInjector(
     [
       importProvidersFrom(
         StoreModule.forRoot({}, { metaReducers: META_REDUCERS }),
         StoreModule.forFeature(TASK_FEATURE_NAME, taskReducer),
       ),
     ],
     null as unknown as EnvironmentInjector,
   );
   const store = injector.get(Store);
   ```

   Output: `P2 PROBE PASS: Angular DI + NgRx Store works in bare Node.` Note
   `provideStore()` alone fails with `NG0201: No provider for _StoreRootModule` — use
   `StoreModule.forRoot()` via `importProvidersFrom`.

**Consequence:** the headless store is a genuine production store, not a hand-rolled
subset. Phase 0's "minimal slice set" (§4 P0.2) still describes what the _read endpoints_
need, but registering a few more reducers is cheap and buys exact semantic parity for
op replay. The only remaining question is how many `forFeature` registrations the meta
chain needs to run safely; register them all from `FeatureStoresModule`'s reducer list,
minus the effects.

The action logger emits `[a]<type>` lines via `Log.verbose`; set the headless log level
above verbose rather than removing `actionLoggerReducer` (it must stay last — the
registry asserts this at module load).

**P2.1 `localStorage` shim — DONE 2026-12-08.**  
`src/app/op-log/persistence/node-local-storage.ts` implements the three methods the
sync layer actually uses (`getItem` / `setItem` / `removeItem` — see `super-sync.ts`'s
`lastServerSeq` callbacks). Writes go to `<path>.tmp` then `renameSync` over the target.
A corrupt/truncated file degrades to empty → full re-download, never skipped ops.

`tools/headless-probe/p2-local-storage-entry.ts` verified: write → reopen → cursor
`12345` survives; corrupt file → `null`; no `.tmp` leftover.

No need for `key`/`length`/`clear`: the Web Storage `Storage` interface's index signature
would force a Proxy, but the sync code never calls them. Define a narrow
`SyncKeyValueStore` port instead.

**P2.2 Run the download path.** `OperationLogDownloadService.downloadRemoteOps()` +  
`OperationApplierService.applyOperations()`. Note the applier injects `OperationLogEffects`  
lazily via `Injector` specifically to break a circular dependency — in headless with no  
capture chain, this injection must be satisfied with a no-op or the effects must be  
registered. Verify which.

**P2.3 No-op the capture side.** `OperationLogEffects` pulls in `LockService`,  
`ImmediateUploadService`, `SuperSyncStatusService`, `SnackService`, `T`. Phase 1 does not  
need any of it. Provide a stub implementing `DeferredLocalActionsPort`.

**P2.4 Snapshot + tail replay from SQLite — DONE 2026-12-08.**  
`tools/headless-probe/p2-hydration-entry.ts` is the real hydration path, using production
code end to end (SQLite adapter → `decodeStoredEntry` → real NgRx Store with all 19
meta-reducers → `loadAllData` → `bulkApplyOperations`):

```
seeded snapshot + 1 tail op
snapshot lastAppliedOpSeq: 0 | tail ops: 1
after snapshot: From Snapshot
after tail replay: Updated By Tail Op

P2.2 PASS: snapshot + tail replay from SQLite via production store.
```

Non-obvious trap found: `'[Task] Add Task'` does **not exist** as an action type in this
codebase (it only appears in test fixtures with a mock reducer). Use a real action —
`ActionType.TASK_UPDATE_UI` handles `payload: { task: { id, changes } }` and is applied
by `task.reducer.ts:385`.

Remaining exit criterion (not yet done): two devices, change a task on device A, see it
in the headless server's `GET /tasks` within one sync interval. That needs P2.2/P2.3
(download service + capture stub) wired into the real server, not just the probe.

### Phase 3 — HTTP surface

**P3.0 Feasibility probe — DONE 2026-12-08.** `tools/headless-probe/p3-http-entry.ts`
served `/tasks` from a real NgRx store in bare Node, with bearer auth:

```
/health no token → 200 {"ok":true}
/tasks no token → 401 {"ok":false,"error":{"code":"UNAUTHORIZED",...}}
/tasks with token → 200 {"ok":true,"data":[{"id":"a","title":"Alpha"},{"id":"b","title":"Beta"}]}
/tasks wrong token → 401
```

Uses `node:http` + `crypto.timingSafeEqual` + real selectors. **Read-only phase 1 does
not need the heavyweight `LocalRestApiTaskRoutesService` DI chain** (TaskService,
ProjectService, archive orchestrator, …) — those services exist to support writes.
For phase 1 the GET routes can call selectors directly against the store; this skips
the entire renderer service graph while returning identical data.

**P3.1 Replace the IPC hop — DONE 2026-12-09.** `tools/headless-server/http.ts` calls
the selectors directly against the real store. There is no Electron main process and no
`forwardRequestToRenderer` hop.

**P3.2 Replace Angular DI lifecycle — DONE 2026-12-09.** A minimal Angular
environment injector hosts the real NgRx store; `listen()` happens only after
`hydrateHeadlessStore()` resolves. The renderer's `DataInitStateService` signal is not
used, so early empty answers cannot be served.

**P3.3 Reject writes — DONE 2026-12-09.** `POST` / `PATCH` / `DELETE` on `/tasks` and
`/task-control` return `501 NOT_IMPLEMENTED`. The routes remain registered so the
contract does not change in phase 2.

**P3.4 Bind to `127.0.0.1:8881` and require a bearer token — DONE 2026-12-09.**  
`tools/headless-server/token.ts` implements the documented resolution order
(`SP_HEADLESS_TOKEN` → `meta` row → generated 32-char alphanumeric token). It copies
the unbiased generator and RFC 7235 bearer parser from `electron/local-rest-api.ts`
and reuses `timingSafeEqualLenient` from `electron/crypto-utils.ts`. `GET /health` is
the only unauthenticated route. Port/host overrides: `SP_HEADLESS_PORT` /
`SP_HEADLESS_HOST`.

**P3.5 Fix the startup ordering — DONE 2026-12-09.** Open DB → `adapter.init()` DDL →
token resolution → hydrate + tail replay → _then_ bind the socket. The stdout line
`[headless] listening on 127.0.0.1:8881 ...` is emitted only after hydration.

Exit criterion — verified 2026-12-09 against `todo_task.db` seeded by
`npm run headless:seed-demo`:

```
/health                         → 200 {"ok":true,"data":{"status":"ok"}}
/tasks no credential            → 401 UNAUTHORIZED
/tasks wrong credential         → 401 UNAUTHORIZED
/tasks correct credential       → 200 [demo task, tail-op-updated task]
/tasks?tagId=TODAY              → 200 [only task with dueDay=today]
/task-control/current           → 200 null (loadAllData clears currentTaskId)
/status                         → 200 snapshotSeq=0, replayedOps=1
POST /tasks                     → 501 NOT_IMPLEMENTED
restart without SP_HEADLESS_TOKEN → persisted credential still accepted
```

### Phase 4 — Decommission Electron

**P4.1 Audit `IS_ELECTRON` branches** on the paths that remain. Most are UI-only and  
disappear with the renderer.

**P4.2 Decide the web build's fate.** It is unaffected technically; keep or drop is a  
product call.

### 4.1 Implementation status (2026-12-09)

The runnable server lives in `tools/headless-server/`, not in the Angular app
bundle. `src/tsconfig.app.json` sets `types: []`, so a `src/app/**` file importing
`node:http` / `node:sqlite` would break the web typecheck; keeping the Node entry
outside that tree preserves the browser build.

| File           | Role                                                                 |
| -------------- | -------------------------------------------------------------------- |
| `config.ts`    | Env overrides and `todo_task.db` path resolution                     |
| `token.ts`     | Token generation/parsing/persistence in the `meta` store             |
| `store.ts`     | Real NgRx store, reducers only, `OP_LOG_DB_ADAPTER_FACTORY` override |
| `hydrate.ts`   | Snapshot → `loadAllData` → tail ops → `bulkApplyOperations`          |
| `http.ts`      | Routes, auth, concurrency cap, Today/archive filters                 |
| `main.ts`      | Startup/shutdown wiring; prints token once on first generation       |
| `seed-demo.ts` | Optional development seed, refuses to overwrite without force        |
| `README.md`    | Operator-facing commands and endpoint contract                       |

Commands:

```bash
npm run headless:seed-demo
npm run headless:start
npm run typecheck:headless
```

Checks run on 2026-12-09: ESLint clean on all headless files plus the two guarded
source files, `typecheck:headless` clean, and the HTTP matrix above passed against a
real SQLite file. One source guard was added during wiring: `app.constants.ts:64`
now uses `electronBridge()!.isMacOS()` instead of a bare `window.ea`, the last
module-scope Electron reference on the donation-flag path.

**Still open:** the real SuperSync download bridge (P2.2/P2.3) and write endpoints.
This process can serve any op-log already present in `todo_task.db`, but it does not
yet poll SuperSync or accept writes. See §6 and R10 for the user-visible consequence.

---

## 5. Risks and unknowns

| #   | Risk                                                                                                         | Impact                                                                 | Mitigation                                                                                                                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| R1  | Selectors pull in more slices than expected (`selectActiveWorkContext` needs project + tag + config)         | Headless store grows; some slice reducers may have hidden browser deps | **Measured (P0.0): 141 local modules, 19 bare specifiers.** `@angular/core` and `@capacitor/core` are in the graph; 3 module-scope blockers found and fixed. Residual risk tracked as P0.3 |
| R2  | `OperationLogHydratorService` injects 15+ services, several Angular-flavored (`SnackService`, `alertDialog`) | Cannot be lifted as-is; needs a Node variant                           | **Refined 2026-12-08 (P2.0):** keep the ~3-call core sequence but write a small Node hydrator; reuse the full `META_REDUCERS` chain + real NgRx Store, which both load in Node             |
| R3  | `OperationApplierService` lazily resolves `OperationLogEffects`                                              | Circular-dep workaround may not translate                              | P2.2 verifies; stub the port                                                                                                                                                               |
| R4  | SQLite adapter was written against an older `OpLogDbSchema` shape                                            | Import/type drift                                                      | P1.1 includes a schema diff check                                                                                                                                                          |
| R5  | `better-sqlite3` is a native module (build toolchain, prebuilds)                                             | Deploy friction                                                        | **Eliminated 2026-12-08:** using Node 22's built-in `node:sqlite` instead. Zero new packages; pin Node ≥ 22                                                                                |
| R6  | Sync cursors lost on crash mid-write                                                                         | Re-download or skipped ops                                             | Atomic file write in P2.1; the existing code already assumes localStorage is durable                                                                                                       |
| R7  | `fake-indexeddb` accidentally shipped as the backend                                                         | Silent data loss on restart                                            | Explicitly forbidden in this plan; it stays a devDependency                                                                                                                                |
| R11 | `@angular/core` or `@capacitor/core` cannot load in plain Node (unverified)                                  | The reducer layer needs forking; estimate grows substantially          | **Resolved 2026-12-08 (P0.3):** all load fine. One extra requirement: preload `@angular/compiler` for NgRx                                                                                 |
| R12 | `node:sqlite` is experimental in Node 22 and its API may change in a future major                            | Headless server breaks on Node upgrade                                 | Pin Node ≥ 22 in deploy docs; all SQL engine calls are isolated in `node-sqlite-db.ts` (one file to change)                                                                                |
| R8  | `SQLITE_BUSY` if a second process opens `todo_task.db` (backup tool, sqlite3 CLI, a stray second instance)   | Requests hang or fail under load                                       | WAL + `busy_timeout=5000` (P1.3); document "one writer" in the README                                                                                                                      |
| R9  | `todo_task.db` committed to git                                                                              | Task data, including the persisted auth token, leaks into the repo     | `.gitignore` lands in the same commit as the file (P1.3); treat as a review blocker                                                                                                        |
| R10 | User expects the web UI and headless API to see each other's changes instantly                               | Looks like data loss or a sync bug when it's the documented design     | README states the SuperSync round-trip explicitly; `GET /status` exposes last-sync time                                                                                                    |

### 5.1 On `fake-indexeddb`

Asked about explicitly, so recording the conclusion:

It is a **pure-JS in-memory** implementation of the IndexedDB API. Its own docs say  
"Its main use is testing IndexedDB-dependent code in Node.js" and "data is not persisted  
to disk". It passes 81.6% of the Web Platform Tests IndexedDB suite vs ~99.6% for real  
browsers — fine for exercising happy paths, not a storage backend.

It is already in this repo as a devDependency and `src/test.ts` imports  
`fake-indexeddb/auto`, because real Chrome IndexedDB leaks state across Karma specs.

**Verdict:** useful for P0 (proving hydrate works in Node), never for production. The  
requirement to sync with other devices makes this sharper: with non-persistent storage,  
every restart needs a full re-download before the API can serve, which grows unbounded  
with history.

---

## 6. Out of scope for phase 1

- Any write path (`POST` / `PATCH` / `DELETE` → 501)
- Upstream sync (upload), conflict resolution on our ops, vector clock increment
- Time tracking start/stop — this includes the `POST /task-control/current { target: "today" }`
  endpoint from D3; phase 1 only _reads_ whatever `currentTaskId` already holds
- Archive write, finish-day, recurring task generation
- Electron removal itself (phase 4; the server runs alongside until proven)
- Multi-user / multi-tenant
- LAN exposure / TLS (see D4)

---

## 7. Decisions (settled 2026-12-04)

### D1 — SQLite file location and naming

`<workspace>/todo_task.db`, i.e. the server's working directory, not a home-dir dotfile.
WAL mode on (`PRAGMA journal_mode = WAL`), so `todo_task.db-wal` and `todo_task.db-shm`
appear alongside it. All three get a `.gitignore` entry in the same commit that introduces
the file — see R9.

Override via `SP_HEADLESS_DB_PATH` for anyone who wants to run more than one instance or
keep the DB on a different volume.

**Rationale:** "workspace directory" was the explicit request, and it makes the data
discoverable and trivially backup-able (`cp todo_task.db* /backup/`). The downside is that
the DB sits next to source, so the `.gitignore` is load-bearing rather than cosmetic.

### D2 — Headless and web run independently

Both may run at once, or either alone. They do **not** share a database and do **not**
coordinate over IPC or a lock file. Each holds its own op-log; they converge only through
SuperSync (upload from one, download into the other).

This is the honest description of the architecture, not a limitation we're accepting
grudgingly: the op-log is designed for exactly this. But it has a user-visible consequence
that must be documented in the README:

> If you start a task in the web UI, the headless API will not see it until a SuperSync
> round-trip completes. There is no local push between the two.

See R10 for the failure mode this creates in practice.

### D3 — `currentTaskId` cannot be `"TODAY"`

Verified against the code, three independent places:

1. `TaskState.currentTaskId` is typed `string | null` and is always treated as a **task id**,
   never a work-context id (`task.reducer.ts`).
2. `selectCurrentTask` resolves it as `s.currentTaskId ? (s.entities[s.currentTaskId] ?? null) : null`
   (`task.selectors.ts:103`) — a `'TODAY'` value finds no entity and yields `null`.
3. The `setCurrentTask` reducer guards against this exact mistake (`task.reducer.ts:290-306`):

   ```ts
   const task = state.entities[id];
   if (!task) {
     TaskLog.warn('setCurrentTask: task not found, unsetting current task', { id });
     return { ...state, currentTaskId: null };
   }
   ```

   So `currentTaskId: "TODAY"` does not error — it silently unsets the current task, which
   is worse than failing.

`TODAY_TAG` is a _virtual tag_, not a task: id `'TODAY'`, membership derived from
`task.dueDay`, and `tag.const.ts:9-20` explicitly says it must never appear in
`task.tagIds`. It is a filter, not a thing you can be tracking.

**What we do instead (phase 2):** accept a _target_ on the control endpoint and resolve it
server-side.

```
POST /task-control/current  { "target": "today" }
```

→ pick the first startable task in the Today context (`TaskService.startFirstStartable()`
already implements this selection at `task.service.ts:372`), then set `currentTaskId` to
that real id. Phase 1 keeps the endpoint read-only, so nothing here ships until phase 2.

### D4 — Ports and auth

| Item          | Value                                                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Bind address  | `127.0.0.1` only — never `0.0.0.0` in phase 1                                                                           |
| Port          | `8881`                                                                                                                  |
| Auth          | `Authorization: Bearer <token>`, required on every route except `GET /health`                                           |
| Token source  | `SP_HEADLESS_TOKEN` env var; if unset, generate a 32-char alphanumeric token at first start and print it once to stdout |
| Token storage | Written to the DB (`meta` store), reused on restart, so it stays stable                                                 |
| Web client    | Unchanged port, unchanged behaviour                                                                                     |
| Write routes  | `POST /tasks`, `POST /inbox/tasks` and `PATCH /tasks/:id` are implemented; other writes return `501`                    |

The token generation reuses the logic in `electron/local-rest-api.ts` (`generateToken`,
`timingSafeEqualLenient`, `parseBearerToken`) — it is already written and already
constant-time compared.

---

## Appendix A — Key file references

| Concern                    | Path                                                                      |
| -------------------------- | ------------------------------------------------------------------------- |
| DB name, version, stores   | `src/app/op-log/persistence/db-keys.const.ts`                             |
| Adapter contract           | `src/app/op-log/persistence/op-log-db-adapter.ts`                         |
| Adapter token (swap point) | `src/app/op-log/persistence/op-log-db-adapter.token.ts`                   |
| Hydration entry            | `src/app/op-log/persistence/operation-log-hydrator.service.ts`            |
| Snapshot contents          | `src/app/op-log/backup/state-snapshot.service.ts` (`SNAPSHOT_SELECTORS`)  |
| Task selectors             | `src/app/features/tasks/store/task.selectors.ts`                          |
| Task reducer               | `src/app/features/tasks/store/task.reducer.ts`                            |
| `setCurrentTask` guard     | `src/app/features/tasks/store/task.reducer.ts:290`                        |
| `currentTaskId` selector   | `src/app/features/tasks/store/task.selectors.ts:103`                      |
| First-startable selection  | `src/app/features/tasks/task.service.ts:372` (`startFirstStartable`)      |
| Virtual Today tag          | `src/app/features/tag/tag.const.ts:9` (`TODAY_TAG`, id `'TODAY'`)         |
| List aggregation           | `src/app/features/work-context/work-context.service.ts`                   |
| REST routes                | `src/app/features/tasks/local-rest-api-task-routes.service.ts`            |
| REST router                | `src/app/core/electron/local-rest-api-router.service.ts`                  |
| Electron HTTP shell        | `electron/local-rest-api.ts`                                              |
| Token helpers              | `electron/local-rest-api.ts` (`generateToken`, `parseBearerToken`)        |
| Historical SQLite adapter  | `git show 992c81d1cb:src/app/op-log/persistence/sqlite-op-log-adapter.ts` |
| Restored SQLite adapter    | `src/app/op-log/persistence/sqlite-op-log-adapter.ts`                     |
| Node SQLite backend        | `src/app/op-log/persistence/node-sqlite-db.ts`                            |
| P1 end-to-end probe        | `tools/headless-probe/p1-sqlite-entry.ts`                                 |
| Node localStorage shim     | `src/app/op-log/persistence/node-local-storage.ts`                        |
| P2 meta-reducer probe      | `tools/headless-probe/p2-meta-reducers-entry.ts`                          |
| P2 Angular store probe     | `tools/headless-probe/p2-angular-store-entry.ts`                          |
| P2 hydration probe         | `tools/headless-probe/p2-hydration-entry.ts`                              |
| P3 HTTP probe              | `tools/headless-probe/p3-http-entry.ts`                                   |
| Production op replay chain | `src/app/root-store/meta/meta-reducer-registry.ts` (`META_REDUCERS`)      |
| Parked-decision rationale  | `docs/sync-and-op-log/sqlite-migration.md`                                |
| P0.0 import-graph probe    | `tools/headless-probe/probe-imports.mjs`                                  |
| P0.0 shortest-path probe   | `tools/headless-probe/probe-path.mjs`                                     |
| P0.0 Node globals probe    | `tools/headless-probe/probe-window.mjs`                                   |
| Guarded `window.ea` access | `src/app/app.constants.ts` (`electronBridge()`)                           |
| Guarded Android flag       | `src/app/util/is-android-web-view.ts`                                     |
| Injected dialog handlers   | `src/app/util/dev-error.ts` (`setDevErrorDialogHandlers`) + `src/main.ts` |

---

## Appendix B — Settled configuration summary

Everything a reader needs to know about how the phase-1 server is configured, in one
place. All of it is overridable by env var; none of it needs a config file.

| Setting          | Default                                                       | Env override          | Notes                                                       |
| ---------------- | ------------------------------------------------------------- | --------------------- | ----------------------------------------------------------- |
| DB file          | `<workspace>/todo_task.db`                                    | `SP_HEADLESS_DB_PATH` | WAL mode; `-wal`/`-shm` sidecars also created               |
| Bind address     | `127.0.0.1`                                                   | `SP_HEADLESS_HOST`    | Not exposed to LAN in phase 1                               |
| Port             | `8881`                                                        | `SP_HEADLESS_PORT`    | Web client keeps its existing port                          |
| Auth             | Bearer token, required                                        | —                     | `GET /health` is the only unauthenticated route             |
| Token            | `SP_HEADLESS_TOKEN` if set, else generated once and persisted | `SP_HEADLESS_TOKEN`   | 32-char alphanumeric; printed to stdout on first generation |
| Token storage    | `meta` store in `todo_task.db`                                | —                     | Survives restart; delete the row to force regeneration      |
| Readiness gate   | `503 APP_NOT_READY` until hydrated                            | —                     | Mirrors `local-rest-api-router.service.ts`                  |
| Write routes     | Implemented for task create/update; others `501`              | —                     | `POST /tasks`, `POST /inbox/tasks`, `PATCH /tasks/:id`      |
| Max request body | 1 MB                                                          | —                     | Reuse `LOCAL_REST_API_MAX_BODY_BYTES`                       |
| Request timeout  | 15 s                                                          | —                     | Reuse `LOCAL_REST_API_TIMEOUT_MS`                           |
| Concurrency cap  | 50 in-flight                                                  | —                     | Reuse `LOCAL_REST_API_MAX_CONCURRENT_REQUESTS`              |

Two env vars deliberately have no default and no fallback: `SP_HEADLESS_DB_PATH` when
multiple instances are intended, and `SP_HEADLESS_TOKEN` when the server is fronted by
anything other than localhost.

---

## Appendix C — Write + SuperSync polling (2026-12-09)

The read-only boundary was widened after the user chose "new headless write
endpoints", "environment variables" and task-list polling.

### C.1 Contract

- `GET /tasks` and `GET /inbox/tasks`: pull SuperSync first; only then read
  selectors and respond.
- `POST /tasks`, `POST /inbox/tasks` and `PATCH /tasks/:id`: append a local op,
  replay it through `bulkApplyOperations`, upload pending local ops, then pull
  SuperSync again.
- `GET /tasks/:id` and `GET /task-control/current` do **not** poll.
- `DELETE` and task-control writes remain `501`.

A local write is durable before sync starts. If SuperSync is unavailable, the
write response is still `201`/`200` and carries `sync.ok: false`; rejected
remote uploads stay pending in SQLite.

### C.2 Credentials are env-only

| Setting         | Env override                         | Notes                                   |
| --------------- | ------------------------------------ | --------------------------------------- |
| Access token    | `SP_SUPERSYNC_ACCESS_TOKEN`          | Presence enables sync; never print it   |
| Base URL        | `SP_SUPERSYNC_BASE_URL`              | Defaults to official hosted server      |
| Encryption key  | `SP_SUPERSYNC_ENCRYPTION_KEY`        | Required for encrypted read/write       |
| Encryption flag | `SP_SUPERSYNC_IS_ENCRYPTION_ENABLED` | Defaults to key presence                |
| Refresh token   | `SP_SUPERSYNC_REFRESH_TOKEN`         | Optional                                |
| Expiry          | `SP_SUPERSYNC_EXPIRES_AT`            | Optional Unix ms                        |
| Client id       | `SP_SUPERSYNC_CLIENT_ID`             | Otherwise generated and persisted       |
| Cursor file     | `SP_SUPERSYNC_CURSOR_FILE`           | Defaults to `<dbPath>.sync-cursor.json` |
| App version     | `SP_SUPERSYNC_APP_VERSION`           | Optional `appVersion` query param       |

No credential is accepted in a JSON body or written to logs.

### C.3 Implementation seam

- `tools/headless-server/ops.ts` owns client-id creation, vector-clock
  increment, local op append, remote op append/replay and upload acknowledgement.
- `tools/headless-server/supersync.ts` reuses the package `SuperSyncProvider`
  with Node localStorage, env-backed credentials, Node `fetch` and app response
  validators. It deliberately omits renderer services (`SnackService`,
  `LockService`, dialogs, Electron IPC).
- `tools/headless-server/http.ts` serializes `/tasks` reads and writes so
  download/upload cycles cannot interleave.
- Full-state ops (backup/sync import, repair) are outside this phase; only
  regular task ops are uploaded.
- `npm run headless:build` must run the patched `tsc` before esbuild. Encrypted
  full-state ops go through `assertDecryptedFullStateOpIntegrity`, which uses
  typia validators in `validation-fn.ts`; esbuild alone leaves
  `typia.createValidate()` untransformed and fails at runtime with "no
  transform has been configured". The two-step build inlines validators first,
  then bundles the emitted JS.

### C.4 Deliberate limits

- A SuperSync sequence gap is reported as an error instead of silently
  skipping history; interactive recovery is not implemented.
- Upload rejection is surfaced but does not roll back the local op. The op
  remains pending for a later retry.
- Conflict resolution beyond op-log replay is not implemented. Concurrent edits
  rely on the same vector-clock/op semantics as the normal client.

---

## Appendix D — Inbox capture workflow (2026-12-09)

The user narrowed the write use case: headless is an Inbox capture API, while
planning, project assignment and tagging happen on other clients.

### D.1 Contract

- Inbox is the fixed project `INBOX_PROJECT` (`id: 'INBOX_PROJECT'`), not a tag
  and not derived from `dueDay`. The project reducer always re-adds it on
  `loadAllData`.
- `GET /inbox/tasks` lists Inbox tasks. It accepts `query` and `includeDone`
  and has the same SuperSync-pull-before-read behaviour as `GET /tasks`.
- `POST /inbox/tasks` creates a task in `INBOX_PROJECT` with `tagIds: []`.
  `projectId` and `tagIds` in the request body are ignored by design.
- The generic `GET /tasks?projectId=INBOX_PROJECT` and `POST /tasks` remain
  available; the Inbox routes are the simpler capture-oriented surface.
- `PATCH /tasks/:id` is unchanged and can be used by other clients to plan a
  captured task later (move project, add tags, set `dueDay`).

### D.2 Why dedicated routes

The earlier generic create path needed a real `projectId` and optional `tagIds`,
which made the API awkward for a capture-only client. Since Inbox id is fixed
and the user does not want planning on headless, the dedicated route removes
those inputs entirely instead of asking callers to discover project ids.

### D.3 Still true from Appendix C

- Updated in Appendix F: task-list reads now fall back to local SQLite data and
  report `sync.ok=false` when SuperSync pull fails.
- Writes remain durable locally when SuperSync is unavailable; `sync.ok`
  reports the remote outcome.
- Full-state ops are not uploaded by headless; an incoming full-state op is
  refused while local ops are unsynced.

## Appendix E — Planner task list endpoint (2026-12-09)

- Added `GET /planner/tasks`, returning dated tasks oldest day first. The data
  source is `selectAllTasksInActiveProjects`; the day is `dueDay` when present,
  otherwise the logical day derived from `dueWithTime` using
  `getDbDateStrWithOffset` and `selectStartOfNextDayDiffMs`.
- `planner.days` was deliberately not used as the source: it is only updated by
  `PlannerActions.transferTask` / `planTaskForDay`, which headless never
  dispatches (no renderer effects). `dueDay` / `dueWithTime` travel with the task
  itself and survive SuperSync, so they are the reliable headless-side basis.
- Query params: `limit` (positive integer), `fromDate` / `toDate` (inclusive
  `YYYY-MM-DD`), `includeDone` (default `false`), `query` (title substring).
  Invalid params return `400 VALIDATION_ERROR`.
- Undated tasks and archived projects are excluded. Calendar events, deadline
  markers and recurrence projections shown in the Planner UI are not real tasks
  and are not returned.
- Like other list routes it pulls SuperSync first. Per Appendix F a failed pull
  now returns local data with `sync.ok=false`. Verified with a temporary SQLite
  DB: past/today/future tasks sorted correctly, and `limit` / `toDate` filtered
  as expected.

## Appendix F — Full review fix batch (2026-12-10)

The user approved all P0/P1/P2 findings in the headless code review. Fixes were
applied across the data, sync and HTTP layers:

**Sync correctness**

- Remote op de-duplication now passes `row.op` to `getOpId()`; a cursor reset no
  longer re-applies redelivered ops and crash-loops on the unique op id.
- Reads (pull) and writes (local op + `afterWrite`) share one exclusive section
  so the vector clock cannot be overwritten by a stale merge.
- Uploads are chunked by `MAX_OPS_PER_UPLOAD_REQUEST`; a backlog larger than the
  server limit no longer blocks every later write.
- Server-rejected local ops are marked `rejectedAt` and stop being retried.
- `hasMorePiggyback` is honoured: the cursor advances only to the largest seq
  actually received, not the server's `latestSeq`.
- Encrypted ops received without a configured key fail closed.
- Incoming full-state ops are refused while local ops are unsynced; otherwise
  archive tables are replaced from the import payload.

**Data integrity**

- `ArchiveTaskMap` access uses `entry.data.task`, and a new
  `archive-side-effects.ts` maintains young/old archive tables for remote
  move/restore/update, full-state imports and project/tag cleanup. Headless
  does not generate archive flush/compress ops, so a remote one leaves the
  young/old split unchanged (documented limitation).
- `PATCH /tasks/:id` accepts an explicit allow-list only; `parentId` /
  `subTaskIds`, `TODAY` in `tagIds`, and simultaneous `dueDay` /
  `dueWithTime` are rejected.
- Create paths fall back to `INBOX_PROJECT` instead of the virtual `TODAY` tag.
- Hydration migrates snapshots and tail ops with the shared 1→2→3→4 schema
  migration chain before replay; only a snapshot _newer_ than the current
  headless build is rejected. Genesis ops are replayed only from an empty
  baseline. The migrated snapshot is kept in memory and not written back to
  `state_cache`, so the original database is never rewritten by hydration.
- All production feature reducers (metric, note, menu tree, simple counter,
  reminder, plugin data/metadata) are registered so remote ops cannot be lost.
- Reducer replay failures are collected and quarantine the local op instead of
  returning a false success.

**Today, time and ops**

- Logical Today is refreshed per request because AppStateEffects is absent;
  Docker sets `TZ` and installs `tzdata` so calendar days match the user.
- `SP_HEADLESS_PORT` rejects non-numeric values instead of silently truncating.
- The cursor file is fsynced before rename.
- The client id is validated against the SuperSync format before it is stored.

**API and tests**

- Read failures degrade to local data with `sync.ok=false` instead of `502`.
- The three list routes support `offset` / `limit` and return `pagination`.
- SuperSync provider token refreshes/rotations persist in the SQLite `meta`
  store; the env token is the baseline for detecting explicit rotation.
- `npm run test:headless` builds and runs end-to-end smoke tests against a
  temporary SQLite DB (auth, create/patch, pagination, inbox and planner).

## Appendix G — Second review fix batch (2026-12-10)

The user asked for another static review of the current headless code. 11 of the
12 reported findings were confirmed; the claimed `credential-store.ts` TS1361
problem was not (the `import type` is used only in `typeof` positions and
`typecheck:headless` passes). The user approved all four fix groups.

**P1 — dates and PATCH**

- Planner now uses `dueWithTime` before `dueDay` for the logical day, matching
  production's Today selector.
- Date query/create/patch fields use `isValidDBDateStr`, rejecting impossible
  dates such as `2026-02-30`.
- PATCH clears fields with an explicit literal `null` (survives JSON and
  SQLite/SuperSync round-trips) and enforces mutual exclusion against the
  _current_ task: setting `dueDay` clears an existing `dueWithTime`, and setting
  `deadlineDay` clears an existing `deadlineWithTime`. Both concrete values in
  one request remain a `400`.

**P1 — sync and credentials**

- Remote ops are persisted as `pending` first; reducers run with the production
  bulk-replay failure collector, archive side effects run second, and only then
  are rows marked `applied`. Reducer failures leave `failed`; archive failures
  leave `archive_pending` and skip reducer replay on retry. Re-delivery after a
  cursor reset skips only `applied` rows.
- Credential storage now persists only `accessToken` / `refreshToken` /
  `expiresAt`. `baseUrl`, `encryptKey` and `isEncryptionEnabled` always come
  from the environment, so key/URL rotation is immediate and the E2EE
  passphrase is never written into DB backups.
- Invalid `source` values and other request validation failures are rethrown
  as `400 VALIDATION_ERROR` instead of being reported as `502`.

**P2 — data and engineering**

- Create paths use the first unarchived project (then `INBOX_PROJECT`) and
  reject unknown `tagIds`.
- Hydration checks unsynced local ops before accepting a full-state shortcut
  and replays archive side effects after tail ops.
- Requests and individual SuperSync calls have a 15 s timeout; the client gets
  `504 REQUEST_TIMEOUT`, and a stuck provider cannot hold the global lock.
- New unit tests cover credential rotation, remote-op failure retry and cursor
  reset, archive side-effect idempotence, and Today rollover with a custom
  `startOfNextDayTime`.

**Verification (2026-12-10)**

- `npm run typecheck:headless`: pass.
- `npx eslint tools/headless-server/*.ts`: pass.
- `npm run test:headless`: 15/15 tests pass (4 focused unit suites + smoke tests).
- A copy of the real `todo_task.db` boots with 393 ops replayed and serves 9
  tasks from `/tasks`, confirming the new hydration archive pass did not break
  the user's legacy database.

## Appendix H — Third review fix batch (2026-12-10)

The user supplied a third static review. Six findings were confirmed; two
claimed sub-issues were not: `archive_pending` duplicate replay does not apply
because headless never writes a snapshot, and the credential-store TS1361
report is invalid (`typecheck:headless` passes). The user selected real
cancellation for the timeout race and "fix all" for every other group.

**P1 — cancellation, partial failure, hydration**

- A new `tools/headless-server/abort.ts` provides `RequestAbortError`,
  `throwIfAborted`, `combineAbortSignals` and `sleepWithAbort`. Each HTTP request
  gets its own `AbortController`; at 15 s the deadline aborts it and writes
  `504 REQUEST_TIMEOUT`.
- The signal is combined with the provider's own 75 s signal inside `webFetch`
  and used for `webRequestRetryDelay`, so stalled fetches and retry backoff
  really stop. `runExclusive` waits for the sync call to settle before the lock
  is released, and write routes check the signal again immediately before
  `appendLocalOperation`, so a timed-out request cannot create a task later.
- The bulk-replay failure collector now keeps `failure.op`. Ordinary reducer
  failures mark only the reported op `failed` and leave successful ops
  `applied` (with their archive side effects); only a full-state failure keeps
  whole-batch rollback semantics. The cursor is never advanced on failure.
- Hydration now checks every replayed op for a full-state type, not just the
  last one. If any unsynced local op exists, startup fails closed with an
  explicit conflict instead of replaying a full-state op over local changes.

**P2 — API, credentials and documentation**

- PATCH validates `tagIds` against local state and rejects an explicit
  `doneOn: null` while the task would remain done. Create fields `isDone`,
  `priority` and `timeEstimate` now treat `null` like an absent field.
- `createCredentialStore` detects and rewrites legacy `config` / `encryptKey` /
  `baseUrl` records in `meta` to the token-only shape at startup.
- The archive side-effect helper's comment now matches its post-reducer call
  order. Archive flush/compress handling remains a documented limitation.

**Verification (2026-12-10, third batch)**

- `npm run typecheck:headless`: pass.
- `npx eslint tools/headless-server/*.ts --fix`: pass.
- `npm run headless:build`: pass.
- `npm run test:headless`: 24/24 tests pass (10 focused unit + smoke suites).
- A copy of the real `todo_task.db` boots with 397 ops replayed and serves 11
  tasks from `/tasks`.

## Appendix I — Fourth review fix batch (2026-12-10)

A fourth static review found one new real correctness issue and several
follow-ups. The `archive_pending` hydration item was deliberately NOT changed:
headless has no refreshed snapshot, so tail reducers must replay on boot to
rebuild state — this matches production's integration tests. The archive
side-effect comment had already been corrected in the previous batch.

**P1 — partial failure archive side effects**

- In `ops.ts`, when a sibling reducer fails, the successful ops now get
  `applyArchiveSideEffects()` committed BEFORE being marked `applied`. If the
  archive step itself fails they are marked `archive_pending` instead, so the
  next pull retries only the archive step. Previously they were marked
  `applied` before the archive call, which was skipped by the `throw`.
- Added a focused unit test with one malformed reducer op plus a successful
  `moveToArchive` op; it asserts the archive table is written even though the
  batch rejects.

**P2 — cancellation, README, logging and tests**

- `appendLocalOperation()` now takes an optional `AbortSignal` and re-checks it
  inside the SQLite transaction immediately before `tx.add`. HTTP write routes
  pass their per-request signal. A 504 can no longer be followed by a _late_
  op creation. A 504 is explicitly documented as NOT an idempotency guarantee:
  an abort after the SQLite commit still leaves a completed write, so clients
  must query before retrying.
- `tools/headless-server/README.md` was converted from CR-only line endings to
  LF and its missing third/fourth-round documentation was restored.
- Unsupported archive ops (`ARCHIVE_COMPRESS`, `ARCHIVE_FLUSH_YOUNG_TO_OLD`)
  now emit an explicit warning instead of failing silently.
- Added tests for an aborted local append, successful `doneOn` clearing, and
  the partial-failure archive path.

**Verification (2026-12-10, fourth batch)**

- `npm run typecheck:headless`: pass.
- `npx eslint tools/headless-server/*.ts --fix`: pass.
- `npm run headless:build`: pass.
- `npm run test:headless`: pass (27 tests).

## Appendix J — Fifth review fix batch (2026-12-10)

A fifth static review confirmed the two fourth-batch fixes held, then found the
hydration state machine still incomplete and the full-state guard too broad.

**P1 — hydration never checkpointed replayed remote rows**

- `hydrate.ts` now wraps `bulkApplyOperations` in the same
  `runWithBulkReplayFailureCollector` used by the live applier, so a reducer
  failure is attributed to the exact op instead of the whole batch being
  silently treated as a successful replay.
- After a successful replay archive side effects are committed first, then
  replayed remote rows are marked `applied`; rows reported as reducer failures
  stay `failed` so the next pull retries only them. A failed full-state replay
  keeps every row in the batch `failed` (meta-reducer rolls the batch back).
- Exported `markRemoteOpsApplied` / `markRemoteOpsFailed` from `ops.ts` for the
  hydration path. This closes the gap where a boot replay left rows stuck in
  `pending` / `archive_pending` forever after a later crash.

**P1 — full-state guard was stricter than the real conflict**

- Replaced the "any full-state op in the tail + any unsynced local op" check
  with a seq-ordered one: fail closed only when a full-state op appears AFTER
  the earliest unsynced local op. The safe order (full-state prefix, local edits
  replayed on top) now boots normally instead of deadlocking startup with an
  "upload first" remedy that is impossible before the server is up.

**P2 — README line spacing and test coverage**

- Rebuilt `tools/headless-server/README.md` line spacing (a previous CR→LF
  conversion had inserted a blank line between every line), restored normal
  table/code-block/paragraph layout, and documented hydration checkpointing
  and the seq-ordered full-state rule.
- Added focused unit tests: safe full-state prefix, dangerous full-state
  suffix, `pending`/`archive_pending` rows advancing to `applied`, and a
  reducer-failed row staying `failed` while its healthy sibling advances.

**Verification (2026-12-10, fifth batch)**

- `npm run typecheck:headless`: pass.
- `npx eslint tools/headless-server/*.ts --fix`: pass.
- `npm run headless:build`: pass.
- `npm run test:headless`: pass (30 tests).
- Real `todo_task.db` copy: 397 ops replayed, `/tasks` 11, `/inbox/tasks` 3,
  `/planner/tasks` 9; original DB hash unchanged before/after.

## Appendix K — Sixth review fix batch (2026-12-10)

A sixth static review confirmed the fifth-batch fixes held and raised six more
items. Two were real and were fixed; four were already settled or out of scope.

**P1 — `loadAllData` failures were swallowed and still checkpointed**

- Both hydration `loadAllData` dispatches (snapshot and full-state shortcut)
  now run inside `runWithLoadAllDataFailureCollector`. Without a collector the
  guard is a pass-through: rxjs diverts a feature-reducer throw to the error
  channel, `dispatch()` returns normally, and the state subscription is torn
  down — the server would boot against a frozen store while still replaying
  tail ops from `snapshotSeq`. Snapshot failure now fails closed; a rejected
  full-state payload throws and is NOT marked `applied` (checkpointing it would
  permanently desync op-log from state).
- Added tests for a corrupt snapshot payload and a corrupt full-state payload;
  both assert startup rejection, and the full-state case asserts the row stays
  `pending`.

**P1 — local reducer failures were not isolated**

- The hydration replay failure collector now checks `entry.source === 'local'`
  and stamps `reducerRejectedAt` via the exported `markLocalOpReducerRejected`.
  Previously `failedSeqs` filtered only `remoteSeqs`, so a local op whose
  reducer rejected had no effect in the store yet stayed unsynced and would be
  uploaded to SuperSync — other clients would apply an op this machine never
  did. Production hydrator fails closed on this; headless isolates the exact
  op so hydration can continue. Added a test asserting the op is quarantined
  and excluded from `loadUnsyncedLocalOperations`.

**Deliberately not changed**

- `archive_pending` reducer replay on boot: production integration tests
  (`operation-log-hydrator.failed-op-boot.integration.spec.ts`) require a full
  reducer replay once when the snapshot predates the failed batch; headless
  never writes a snapshot, so its boot replay is the only rebuild path. Already
  adjudicated in Appendix H and I.
- 504 non-idempotency: documented and accepted in Appendix I (idempotency key
  is future client work).
- `archive-side-effects.ts` comment: already reads "AFTER their reducer replay"
  since Appendix I — the review cited a stale version.
- archive flush/compress/timeTracking coverage: known limitation with explicit
  log warnings (Appendix I).

**Verification (2026-12-10, sixth batch)**

- `npm run typecheck:headless`: pass.
- `npx eslint tools/headless-server/*.ts --fix`: pass.
- `npm run headless:build`: pass.
- `npm run test:headless`: pass (33 tests).
- Real `todo_task.db` copy: 397 ops replayed, `/tasks` 11, `/inbox/tasks` 3,
  `/planner/tasks` 9; original DB hash unchanged before/after.

## Appendix L — Seventh review fix batch (2026-12-10)

A seventh static review confirmed all sixth-batch fixes and the four accepted
limitations, then raised two real gaps. Both were fixed.

**P1 — archive side effects never retried for snapshot-covered failure rows**

- Hydration only reads ops with `seq > snapshotSeq`. If a producer's snapshot
  covers a batch whose archive handler failed, the row stays
  `archive_pending` but never appears in the tail and the cursor has moved on —
  `source=archived` silently loses those tasks forever. Production handles
  this via `retryFailedRemoteOps()`; headless had no equivalent.
- Added `retryUnfinishedArchiveOps()` at the end of hydration: it scans the
  WHOLE op-log for `source === 'remote'` rows still at `archive_pending`,
  re-runs only `applyArchiveSideEffects` (no reducer dispatch — the reducer
  effect is in the snapshot), and checkpoints them to `applied`. Idempotent
  with the tail replay, which already advanced its own rows.
- Deliberately excludes `failed` rows: headless also uses `failed` for reducer
  rejections whose effect is absent from state, so running only the archive
  handler and marking `applied` would hide that missing effect. Such rows are
  left for a later pull/audit. Caught by an existing regression test that
  asserts a reducer-failed remote row stays `failed`.

**P2 — full-state failure inside the bulk batch did not fail closed**

- The full-state shortcut throws on a rejected payload, but a full-state op in
  the MIDDLE of the tail goes through `bulkApplyOperations`. The bulk meta
  reducer returns the pre-batch state on full-state failure; merely marking
  rows `failed` and continuing would boot against a stale state with the cursor
  already past. Production hydrator throws on this.
- `hydrate.ts` now throws `failedFullState.error` after marking those rows
  `failed`, matching the shortcut and production.

**Deliberately not changed**

- `archive_pending` tail reducer replay, 504 idempotency, archive comment, and
  archive flush/compress coverage — all re-confirmed as settled in this review.
- README line spacing — verified normal Markdown (365 lines, pure LF, no
  doubled blank lines); the review cited a stale snapshot.

**Verification (2026-12-10, seventh batch)**

- `npm run typecheck:headless`: pass.
- `npx eslint tools/headless-server/*.ts --fix`: pass.
- `npm run headless:build`: pass.
- `npm run test:headless`: pass (35 tests).
- Real `todo_task.db` copy: 397 ops replayed, `/tasks` 11, `/inbox/tasks` 3,
  `/planner/tasks` 9; original DB hash unchanged before/after.

---

## Appendix M — Local-build / ship-bundle deployment for small hosts (2026-12-11)

The original `Dockerfile.headless` is a multi-stage image that runs `npm ci`,
patched `tsc` and `esbuild` inside the container. On a 1C1G server that build
is impractical. Verified that `.headless-server.cjs` is self-contained: its
only external `require`s are Node builtins (`crypto`, `fs`), and it starts and
answers `/health` + `/status` from an empty directory with no `node_modules`.

Added a second deployment path (chosen by the user) that moves the build to the
local machine and ships only the compiled bundle:

- `Dockerfile.headless.runtime` — runtime-only image, no build stage; just
  `COPY .headless-server.cjs` plus apt install of `tzdata` / `ca-certificates` /
  `tini`. Builds in seconds on a small host.
- `docker-compose.headless-runtime.yml` — matching compose; same env_file,
  volume, loopback port binding, healthcheck and security options as the
  original compose.
- `tools/headless-server/package-runtime.mjs` — local packager. Runs
  `headless:build`, then tars a whitelist: bundle, both runtime files,
  `headless.env.example`, `DEPLOY-RUNTIME.md`. Secrets/DB/cursor/source are
  excluded by construction. Exposed as `npm run headless:package-runtime`.
- `tools/headless-server/DEPLOY-RUNTIME.md` — server-side runbook shipped inside
  the tarball (prereqs, offline image pull, extract/run, backup, upgrade,
  reverse proxy, TZ).
- Docs: `tools/headless-server/DOCKER.md` and `docs/headless-server-deployment.md`
  §10 now present both paths; `.gitignore` ignores the output tarball.

**Verification (2026-12-11)**

- Bundle isolation: copied `.headless-server.cjs` alone into a temp dir with no
  `node_modules`; started it and got `200` from `/health` and a valid `/status`.
- `npm run headless:package-runtime`: passes (see final tar listing check).
- Dockerfiles/compose are static-only: no Docker daemon on this host, so image
  build was not executed; validated by inspection and by the bundle isolation
  run above.
