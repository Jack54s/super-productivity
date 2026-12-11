#!/usr/bin/env node
// Build the headless bundle locally and assemble a minimal, self-contained
// runtime package that a small (e.g. 1C1G) server can unzip and run WITHOUT
// performing any TypeScript/esbuild build of its own.
//
// Usage (from repo root):
//   node tools/headless-server/package-runtime.mjs [output.tar.gz]
//
// Default output: ./headless-runtime-bundle.tar.gz
//
// The tarball contains ONLY whitelisted files:
//   .headless-server.cjs           (self-contained bundle)
//   Dockerfile.headless.runtime    (runtime-only Dockerfile, no build stage)
//   docker-compose.headless-runtime.yml
//   headless.env.example           (template — no secrets)
//   DEPLOY-RUNTIME.md              (short server-side runbook)
//
// Secrets (headless.env), databases, cursors and source are deliberately NOT
// included. Fill headless.env on the server after extracting.

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const outArg = process.argv[2];
const output = outArg
  ? resolve(outArg)
  : join(repoRoot, 'headless-runtime-bundle.tar.gz');

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    ...opts,
  });
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed with status ${r.status}`);
  }
};

// 1. Build the bundle locally so it is always fresh. This is the only step
//    that needs the full toolchain and node_modules — it never runs on the
//    server.
console.log('[package-runtime] building bundle (npm run headless:build)...');
run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'headless:build'], {
  cwd: repoRoot,
});

const bundle = join(repoRoot, 'tools', 'headless-server', '.headless-server.cjs');
if (!existsSync(bundle)) {
  throw new Error(`bundle not found after build: ${bundle}`);
}

// 2. Assemble a staging dir under the repo so every tar path can be RELATIVE.
//    Passing Windows absolute paths (C:\...) to GNU tar makes it interpret the
//    drive letter as a remote host ("Cannot connect to C:"); relative paths
//    plus --force-local avoid that entirely and work on Linux/macOS too.
const staging = mkdtempSync(join(repoRoot, '.headless-runtime-stage-'));
try {
  const stageRoot = join(staging, 'headless-runtime');
  mkdirSync(stageRoot);

  const copy = (from, to) => {
    const src = join(repoRoot, from);
    if (!existsSync(src)) throw new Error(`missing required file: ${src}`);
    cpSync(src, join(stageRoot, to));
    console.log(`[package-runtime] + ${to}`);
  };

  copy('tools/headless-server/.headless-server.cjs', '.headless-server.cjs');
  copy('Dockerfile.headless.runtime', 'Dockerfile.headless.runtime');
  copy('docker-compose.headless-runtime.yml', 'docker-compose.headless-runtime.yml');
  copy('tools/headless-server/headless.env.example', 'headless.env.example');
  copy('tools/headless-server/DEPLOY-RUNTIME.md', 'DEPLOY-RUNTIME.md');

  // 3. Tar it up with relative paths. --force-local stops GNU tar from parsing
  //    any ':' in the archive name as a remote host (harmless on Linux/macOS).
  mkdirSync(dirname(output), { recursive: true });
  rmSync(output, { force: true });
  const outRel = relative(repoRoot, output).split(sep).join('/');
  const stageRel = relative(repoRoot, staging).split(sep).join('/');
  run('tar', ['--force-local', '-czf', outRel, '-C', stageRel, 'headless-runtime'], {
    cwd: repoRoot,
  });
  const sizeKb = Math.round(statSync(output).size / 1024);
  console.log(`[package-runtime] wrote ${output} (${sizeKb} KiB)`);
  console.log(
    '[package-runtime] transfer this file to the server, then follow DEPLOY-RUNTIME.md',
  );
} finally {
  // Always clean staging, even when a step fails, so no temp dir lingers.
  rmSync(staging, { recursive: true, force: true });
}
