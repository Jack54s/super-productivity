/**
 * End-to-end smoke tests for the built headless server.
 * Run with `npm run test:headless` (builds first). No SuperSync service needed:
 * the sync bridge is disabled by omitting access-token env vars.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';

const ROOT = resolve(import.meta.dirname, '../..');
const BUNDLE = join(ROOT, 'tools/headless-server/.headless-server.cjs');
const TOKEN = 'smoke-test-token';

let child;
let baseUrl;
let dataDir;

const freePort = () =>
  new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });

const request = async (path, { method = 'GET', body } = {}) => {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
};

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'sp-headless-smoke-'));
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['--no-warnings', BUNDLE], {
    cwd: ROOT,
    env: {
      ...process.env,
      SP_HEADLESS_HOST: '127.0.0.1',
      SP_HEADLESS_PORT: String(port),
      SP_HEADLESS_DB_PATH: join(dataDir, 'todo_task.db'),
      SP_HEADLESS_TOKEN: TOKEN,
      SP_SUPERSYNC_ACCESS_TOKEN: '',
      SP_SUPERSYNC_CURSOR_FILE: join(dataDir, 'cursor.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (chunk) => process.stderr.write(`[headless] ${chunk}`));

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error('headless server did not become healthy within 20s');
});

after(async () => {
  if (child && !child.killed) {
    child.kill('SIGTERM');
    await new Promise((done) => child.once('exit', done));
  }
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

describe('headless REST API', () => {
  it('exposes /health without auth but rejects other routes without a token', async () => {
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    const unauthorized = await fetch(`${baseUrl}/tasks`);
    assert.equal(unauthorized.status, 401);
  });

  it('reports status with writes enabled and sync disabled', async () => {
    const result = await request('/status');
    assert.equal(result.status, 200);
    assert.equal(result.body.data.writeEnabled, true);
    assert.equal(result.body.data.superSyncEnabled, false);
  });

  it('creates, patches and paginates tasks', async () => {
    const created = await request('/tasks', {
      method: 'POST',
      body: { title: 'smoke task', dueDay: '2026-01-15' },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.data.id;
    const second = await request('/tasks', {
      method: 'POST',
      body: { title: 'second smoke task' },
    });
    assert.equal(second.status, 201, JSON.stringify(second.body));

    const patched = await request(`/tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { title: 'renamed smoke task' },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body.data.title, 'renamed smoke task');

    const invalid = await request(`/tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { tagIds: ['TODAY'] },
    });
    assert.equal(invalid.status, 400);

    const listed = await request('/tasks?includeDone=true');
    assert.equal(listed.status, 200);
    assert.ok(listed.body.data.some((task) => task.id === id));
    assert.equal(listed.body.pagination.total, listed.body.data.length);
    assert.equal(listed.body.pagination.offset, 0);
    assert.equal(listed.body.pagination.hasMore, false);

    const page = await request('/tasks?includeDone=true&limit=1&offset=1');
    assert.equal(page.body.data.length, 1);
    assert.equal(page.body.pagination.limit, 1);
    assert.equal(page.body.pagination.offset, 1);
    assert.equal(page.body.pagination.returned, 1);
  });

  it('creates inbox tasks and returns them from /inbox/tasks', async () => {
    const created = await request('/inbox/tasks', {
      method: 'POST',
      body: { title: 'inbox smoke task' },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const listed = await request('/inbox/tasks');
    assert.ok(listed.body.data.some((task) => task.title === 'inbox smoke task'));
    assert.equal(listed.body.pagination.hasMore, false);
  });

  it('filters planner tasks by date and limit', async () => {
    const listed = await request(
      '/planner/tasks?fromDate=2026-01-15&toDate=2026-01-15&limit=1',
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.body.data.length, 1);
    assert.equal(listed.body.data[0].title, 'renamed smoke task');
    assert.equal(listed.body.pagination.limit, 1);
  });

  it('rejects malformed pagination values with 400', async () => {
    const bad = await request('/tasks?limit=0');
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'VALIDATION_ERROR');
  });

  it('rejects an invalid source with 400, not 502', async () => {
    const bad = await request('/tasks?source=nope');
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'VALIDATION_ERROR');
  });

  it('rejects impossible calendar dates with 400', async () => {
    const badCreate = await request('/tasks', {
      method: 'POST',
      body: { title: 'bad date', dueDay: '2026-02-30' },
    });
    assert.equal(badCreate.status, 400);
    assert.equal(badCreate.body.error.code, 'VALIDATION_ERROR');

    const badQuery = await request('/planner/tasks?fromDate=2026-13-40');
    assert.equal(badQuery.status, 400);
    assert.equal(badQuery.body.error.code, 'VALIDATION_ERROR');
  });

  it('enforces date mutual exclusion against existing task state and clears fields', async () => {
    // Seed a task with an exact dueWithTime, then patch only dueDay: the API
    // must clear dueWithTime so Today and Planner agree on the date.
    const withTime = await request('/tasks', {
      method: 'POST',
      body: { title: 'timed task', dueWithTime: Date.UTC(2026, 0, 20, 9, 0, 0) },
    });
    assert.equal(withTime.status, 201, JSON.stringify(withTime.body));
    const id = withTime.body.data.id;
    assert.equal(typeof withTime.body.data.dueWithTime, 'number');

    const patched = await request(`/tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { dueDay: '2026-01-21' },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body.data.dueDay, '2026-01-21');
    assert.equal(
      patched.body.data.dueWithTime,
      null,
      'dueWithTime must be cleared when dueDay is set',
    );

    // Clearing dueDay with null must be accepted (not a 400) and must clear.
    const cleared = await request(`/tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { dueDay: null },
    });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal(cleared.body.data.dueDay, null);

    // Both concrete values in one request is still a 400.
    const both = await request(`/tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { dueDay: '2026-01-22', dueWithTime: Date.UTC(2026, 0, 22) },
    });
    assert.equal(both.status, 400);
  });

  it('rejects unknown tagIds on create with 400', async () => {
    const bad = await request('/tasks', {
      method: 'POST',
      body: { title: 'bad tag', tagIds: ['does-not-exist'] },
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'VALIDATION_ERROR');
  });

  it('rejects unknown tagIds on patch and never writes them', async () => {
    const created = await request('/tasks', {
      method: 'POST',
      body: { title: 'patch tag task' },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const bad = await request(`/tasks/${encodeURIComponent(created.body.data.id)}`, {
      method: 'PATCH',
      body: { tagIds: ['does-not-exist'] },
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'VALIDATION_ERROR');

    const listed = await request(`/tasks/${encodeURIComponent(created.body.data.id)}`);
    assert.deepEqual(listed.body.data.tagIds, []);
  });

  it('rejects doneOn:null while isDone stays true', async () => {
    const created = await request('/tasks', {
      method: 'POST',
      body: { title: 'done task', isDone: true },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(typeof created.body.data.doneOn, 'number');

    const bad = await request(`/tasks/${encodeURIComponent(created.body.data.id)}`, {
      method: 'PATCH',
      body: { doneOn: null },
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'VALIDATION_ERROR');

    const stillDone = await request(`/tasks/${encodeURIComponent(created.body.data.id)}`);
    assert.equal(stillDone.body.data.isDone, true);
    assert.equal(typeof stillDone.body.data.doneOn, 'number');
  });

  it('clears doneOn together with isDone:false', async () => {
    const created = await request('/tasks', {
      method: 'POST',
      body: { title: 'done then undone', isDone: true },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));

    const cleared = await request(`/tasks/${encodeURIComponent(created.body.data.id)}`, {
      method: 'PATCH',
      body: { isDone: false, doneOn: null },
    });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal(cleared.body.data.isDone, false);
    assert.equal(cleared.body.data.doneOn, null);
  });

  it('treats null create fields as absent instead of accepting a zero timeEstimate', async () => {
    const created = await request('/tasks', {
      method: 'POST',
      body: {
        title: 'null create fields',
        isDone: null,
        priority: null,
        timeEstimate: null,
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.data.isDone, false);
    assert.equal(created.body.data.timeEstimate, 0);
  });
});

describe('headless legacy schema hydration', () => {
  let legacyChild;
  let legacyBaseUrl;
  let legacyDataDir;

  before(async () => {
    legacyDataDir = mkdtempSync(join(tmpdir(), 'sp-headless-legacy-'));
    const dbPath = join(legacyDataDir, 'todo_task.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE state_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.exec(
      'CREATE TABLE ops (seq INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL, ' +
        'op_id TEXT, synced_at INTEGER, source TEXT, application_status TEXT)',
    );

    const today = new Date().toISOString().slice(0, 10);
    const task = {
      id: 'legacy-task',
      title: 'legacy task',
      isDone: false,
      tagIds: [],
      projectId: null,
      subTaskIds: [],
      timeSpentOnDay: {},
      timeSpent: 0,
      timeEstimate: 0,
      created: Date.now(),
      priority: 0,
    };
    db.prepare('INSERT INTO state_cache (key, value) VALUES (?, ?)').run(
      'current',
      JSON.stringify({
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
          appState: { todayStr: today, startOfNextDayDiffMs: 0 },
          workContext: { activeId: null, activeType: null },
        },
        lastAppliedOpSeq: 0,
        vectorClock: {},
        compactedAt: Date.now(),
        schemaVersion: 1,
      }),
    );
    db.prepare(
      'INSERT INTO ops (value, op_id, source, application_status) VALUES (?, ?, ?, ?)',
    ).run(
      JSON.stringify({
        op: {
          id: 'legacy-tail-op',
          opType: 'UPD',
          entityType: 'TASK',
          entityId: task.id,
          actionType: '[Task] Update Task Ui',
          payload: {
            task: { id: task.id, changes: { title: 'legacy task migrated by tail op' } },
          },
          vectorClock: { 'legacy-client': 1 },
          clientId: 'legacy-client',
          timestamp: Date.now(),
          schemaVersion: 1,
        },
        appliedAt: Date.now(),
        source: 'local',
        applicationStatus: 'applied',
      }),
      'legacy-tail-op',
      'local',
      'applied',
    );
    db.close();

    const port = await freePort();
    legacyBaseUrl = `http://127.0.0.1:${port}`;
    legacyChild = spawn(process.execPath, ['--no-warnings', BUNDLE], {
      cwd: ROOT,
      env: {
        ...process.env,
        SP_HEADLESS_HOST: '127.0.0.1',
        SP_HEADLESS_PORT: String(port),
        SP_HEADLESS_DB_PATH: dbPath,
        SP_HEADLESS_TOKEN: TOKEN,
        SP_SUPERSYNC_ACCESS_TOKEN: '',
        SP_SUPERSYNC_CURSOR_FILE: join(legacyDataDir, 'cursor.json'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    legacyChild.stderr.on('data', (chunk) =>
      process.stderr.write(`[headless legacy] ${chunk}`),
    );

    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${legacyBaseUrl}/health`);
        if (response.ok) return;
      } catch {
        // not listening yet
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error('legacy headless server did not become healthy within 20s');
  });

  after(async () => {
    if (legacyChild && !legacyChild.killed) {
      legacyChild.kill('SIGTERM');
      await new Promise((done) => legacyChild.once('exit', done));
    }
    if (legacyDataDir) rmSync(legacyDataDir, { recursive: true, force: true });
  });

  it('migrates a v1 snapshot and v1 tail op instead of failing startup', async () => {
    const statusResponse = await fetch(`${legacyBaseUrl}/status`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const status = await statusResponse.json();
    assert.equal(statusResponse.status, 200);
    assert.equal(status.data.replayedOps, 1);

    const tasksResponse = await fetch(`${legacyBaseUrl}/tasks`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const tasks = await tasksResponse.json();
    assert.equal(tasksResponse.status, 200);
    assert.ok(
      tasks.data.some((task) => task.title === 'legacy task migrated by tail op'),
    );
  });
});
