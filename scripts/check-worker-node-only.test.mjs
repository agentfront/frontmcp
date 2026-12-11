import assert from 'node:assert/strict';
import { test } from 'node:test';

import { getCloudflarePreset } from '@cloudflare/unenv-preset';

import { compatibilityOf, formatOffenders, nodeOnlyModules, supportedBuiltins } from './check-worker-node-only.mjs';

const SCAFFOLD_TOML = `name = "app"
main = "dist/cloudflare/index.js"
compatibility_date = "2024-11-11"
compatibility_flags = ["nodejs_compat", "nodejs_compat_populate_process_env"]
`;

/** A wrangler metafile: `files` maps each file to its import records; `dropped` lists files and externals tree shaking removed. */
function metafile(entry, files, dropped = []) {
  const externals = Object.values(files)
    .flat()
    .filter((record) => record.external && !dropped.includes(record.path));
  return {
    inputs: Object.fromEntries(Object.entries(files).map(([file, imports]) => [file, { imports }])),
    outputs: {
      'out/index.js': {
        entryPoint: entry,
        imports: externals.map(({ path, kind }) => ({ path, kind, external: true })),
        inputs: Object.fromEntries(
          Object.keys(files)
            .filter((file) => !dropped.includes(file))
            .map((file) => [file, { bytesInOutput: 1 }]),
        ),
      },
    },
  };
}

test('compatibilityOf reads the date and flags of a wrangler.toml', () => {
  assert.deepEqual(compatibilityOf(SCAFFOLD_TOML), {
    compatibilityDate: '2024-11-11',
    compatibilityFlags: ['nodejs_compat', 'nodejs_compat_populate_process_env'],
  });
});

test("supportedBuiltins follows the preset of the Worker's compatibility date", () => {
  const scaffold = supportedBuiltins(getCloudflarePreset(compatibilityOf(SCAFFOLD_TOML)));
  for (const name of ['buffer', 'crypto', 'events', 'stream', 'async_hooks', 'process', 'console']) {
    assert.ok(scaffold.has(name), name);
  }
  for (const name of ['http', 'fs', 'child_process', 'worker_threads', 'sqlite', 'node:buffer']) {
    assert.ok(!scaffold.has(name), name);
  }
  const later = supportedBuiltins(getCloudflarePreset({ compatibilityDate: '2025-09-15', compatibilityFlags: [] }));
  assert.ok(later.has('http') && later.has('fs'));
});

test('nodeOnlyModules reports unsupported built-ins and Node-only packages with their shortest chain', () => {
  const meta = metafile('src/main.js', {
    'src/main.js': [
      { path: 'node_modules/@frontmcp/sdk/index.mjs', kind: 'import-statement' },
      { path: 'node:buffer', kind: 'import-statement', external: true },
    ],
    'node_modules/@frontmcp/sdk/index.mjs': [
      { path: 'node_modules/@frontmcp/sdk/host.mjs', kind: 'import-statement' },
      {
        path: 'node_modules/unenv/dist/runtime/node/child_process.mjs',
        original: 'child_process',
        kind: 'require-call',
      },
      { path: 'better-sqlite3', kind: 'dynamic-import', external: true },
    ],
    'node_modules/@frontmcp/sdk/host.mjs': [
      { path: 'node_modules/@hono/node-server/dist/index.mjs', kind: 'import-statement' },
      { path: 'node_modules/unenv/dist/runtime/node/child_process.mjs', original: 'node:child_process' },
    ],
    'node_modules/@hono/node-server/dist/index.mjs': [{ path: 'node:http2', kind: 'import-statement', external: true }],
    // The polyfill itself, and a file wrangler injects that the entry never imports
    'node_modules/unenv/dist/runtime/node/child_process.mjs': [{ path: 'node:tty', original: 'node:tty' }],
    'node_modules/wrangler/_virtual_unenv_global_polyfill-process': [{ path: 'node:fs', original: 'node:fs' }],
  });
  const offenders = nodeOnlyModules(meta, new Set(['buffer']));
  assert.deepEqual(offenders, [
    {
      module: '@hono/node-server',
      chain: ['src/main.js', '@frontmcp/sdk/index.mjs', '@frontmcp/sdk/host.mjs', '@hono/node-server/dist/index.mjs'],
    },
    {
      module: 'better-sqlite3',
      chain: ['src/main.js', '@frontmcp/sdk/index.mjs', 'better-sqlite3 (external)'],
    },
    { module: 'node:child_process', chain: ['src/main.js', '@frontmcp/sdk/index.mjs', 'node:child_process'] },
    {
      module: 'node:http2',
      chain: [
        'src/main.js',
        '@frontmcp/sdk/index.mjs',
        '@frontmcp/sdk/host.mjs',
        '@hono/node-server/dist/index.mjs',
        'node:http2',
      ],
    },
  ]);
  assert.match(formatOffenders(offenders), /^@hono\/node-server\n {2}src\/main\.js\n {2}> @frontmcp\/sdk\/index\.mjs/);
});

test('nodeOnlyModules skips what tree shaking removed, and keeps what the bundle still runs', () => {
  // As wrangler bundles `function unused() { return require('node:child_process'); }` beside a used require('node:tty')
  const meta = metafile(
    'worker.mjs',
    {
      'worker.mjs': [{ path: 'a.mjs', kind: 'import-statement' }],
      'a.mjs': [
        { path: 'node-built-in-modules:node:child_process', kind: 'require-call', original: 'node:child_process' },
        { path: 'node-built-in-modules:node:tty', kind: 'require-call', original: 'node:tty' },
        { path: 'better-sqlite3', kind: 'dynamic-import', external: true },
        { path: 'ioredis', kind: 'dynamic-import', external: true },
      ],
      'node-built-in-modules:node:child_process': [
        { path: 'node_modules/unenv/dist/runtime/node/child_process.mjs', original: 'node:child_process' },
      ],
      'node-built-in-modules:node:tty': [
        { path: 'node_modules/unenv/dist/runtime/node/tty.mjs', original: 'node:tty' },
      ],
      'node_modules/unenv/dist/runtime/node/child_process.mjs': [],
      'node_modules/unenv/dist/runtime/node/tty.mjs': [],
    },
    [
      'node-built-in-modules:node:child_process',
      'node_modules/unenv/dist/runtime/node/child_process.mjs',
      'better-sqlite3',
    ],
  );
  assert.deepEqual(nodeOnlyModules(meta, new Set()), [
    { module: 'ioredis', chain: ['worker.mjs', 'a.mjs', 'ioredis (external)'] },
    { module: 'node:tty', chain: ['worker.mjs', 'a.mjs', 'node:tty'] },
  ]);
});

test('nodeOnlyModules finds nothing in a bundle of supported built-ins and web packages', () => {
  const meta = metafile('src/main.js', {
    'src/main.js': [
      { path: 'node_modules/zod/index.js', kind: 'import-statement' },
      { path: 'node:async_hooks', kind: 'import-statement', external: true },
      { path: 'events', kind: 'require-call', external: true },
    ],
    'node_modules/zod/index.js': [],
  });
  assert.deepEqual(nodeOnlyModules(meta, new Set(['async_hooks', 'events'])), []);
});
