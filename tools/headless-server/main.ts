import '@angular/compiler';

import { enableProdMode } from '@angular/core';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { Log, LogLevel } from '../../src/app/core/log';
import { NodeSqliteDb } from '../../src/app/op-log/persistence/node-sqlite-db';
import { SqliteOpLogAdapter } from '../../src/app/op-log/persistence/sqlite-op-log-adapter';
import { loadHeadlessConfig } from './config';
import { hydrateHeadlessStore } from './hydrate';
import { createHeadlessHttpServer } from './http';
import { ensureHeadlessClientId } from './ops';
import { createHeadlessStore } from './store';
import { HeadlessSuperSync } from './supersync';
import { resolveHeadlessToken } from './token';

const main = async (): Promise<void> => {
  // Browser-specific dialogs are not installed in Node; keep the action log
  // quiet while retaining errors, which are the only headless diagnostics.
  enableProdMode();
  Log.setLevel(LogLevel.ERROR);

  const config = loadHeadlessConfig();
  mkdirSync(dirname(config.dbPath), { recursive: true });

  const db = new NodeSqliteDb({ path: config.dbPath });
  const adapter = new SqliteOpLogAdapter(db);
  await adapter.init();

  const resolvedToken = await resolveHeadlessToken(adapter, config.token);
  const clientId = await ensureHeadlessClientId(adapter, config.superSync.clientId);
  const { injector, store } = createHeadlessStore(adapter);
  const hydration = await hydrateHeadlessStore(adapter, store);
  const sync = await HeadlessSuperSync.create(config.superSync, adapter, store, clientId);

  const server = createHeadlessHttpServer({
    store,
    adapter,
    token: resolvedToken.token,
    clientId,
    dbPath: config.dbPath,
    startedAt: new Date().toISOString(),
    hydration,
    sync,
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(config.port, config.host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  // Print the token only on first generation. Printing a persisted token on
  // every boot would put a long-lived secret into supervisor logs.
  if (resolvedToken.generated) {
    console.log(`[headless] generated access token: ${resolvedToken.token}`);
  }
  console.log(
    `[headless] listening on ${config.host}:${config.port} ` +
      `(db: ${config.dbPath}, snapshotSeq: ${hydration.snapshotSeq}, ` +
      `replayedOps: ${hydration.replayedOps}, ` +
      `superSync: ${sync.enabled ? 'enabled' : 'disabled'})`,
  );

  const shutdown = (): void => {
    server.close(() => {
      injector.destroy();
      db.close();
      process.exit(0);
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
};

main().catch((error: unknown) => {
  console.error('[headless] startup failed:', error);
  process.exit(1);
});
