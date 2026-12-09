import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

const require = createRequire(import.meta.url);
const { createNodes, typecheckTarget } = require('./nx-typecheck-plugin.js');

let root;

function write(file, value) {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
}

function project(dir, { lib = {}, spec = {}, top = {} } = {}) {
  write(`${dir}/project.json`, { name: path.basename(dir) });
  write(`${dir}/tsconfig.json`, {
    files: [],
    include: [],
    references: [{ path: './tsconfig.lib.json' }, { path: './tsconfig.spec.json' }],
    ...top,
  });
  write(`${dir}/tsconfig.lib.json`, { compilerOptions: { outDir: './dist', ...lib }, include: ['src/**/*.ts'] });
  write(`${dir}/tsconfig.spec.json`, {
    compilerOptions: { outDir: './out-tsc/spec', ...spec },
    include: ['src/**/*.spec.ts'],
  });
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'nx-typecheck-plugin-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test('checks the lib and spec configs with tsc --build, as Nx 22 inferred it', () => {
  project('libs/a');

  const target = typecheckTarget('libs/a/tsconfig.json', root);

  assert.equal(target.options.command, 'tsc --build tsconfig.json --emitDeclarationOnly');
  assert.equal(target.options.cwd, 'libs/a');
  assert.deepEqual(target.dependsOn, ['^typecheck', '^build']);
  assert.deepEqual(target.outputs, [
    '{projectRoot}/tsconfig.tsbuildinfo',
    '{projectRoot}/dist/**/*.{d.ts,d.cts,d.mts}',
    '{projectRoot}/dist/tsconfig.lib.tsbuildinfo',
    '{projectRoot}/out-tsc/spec/**/*.{d.ts,d.cts,d.mts}',
    '{projectRoot}/out-tsc/spec/tsconfig.spec.tsbuildinfo',
  ]);
});

test('lists declaration maps only for a config that emits them', () => {
  project('libs/a', { lib: { declarationMap: true } });

  assert.ok(
    typecheckTarget('libs/a/tsconfig.json', root).outputs.includes('{projectRoot}/dist/**/*.{d.ts,d.cts,d.mts}.map'),
  );
});

test('leaves a project with a noEmit config to @nx/js/typescript', () => {
  project('apps/b', { spec: { noEmit: true } });

  assert.equal(typecheckTarget('apps/b/tsconfig.json', root), undefined);
});

test('respects nx.addTypecheckTarget: false', () => {
  project('libs/c', { top: { nx: { addTypecheckTarget: false } } });

  assert.equal(typecheckTarget('libs/c/tsconfig.json', root), undefined);
});

test('infers nothing for the workspace root or a folder that is not a project', async () => {
  write('tsconfig.json', { files: [] });
  write('tools/tsconfig.json', { files: [] });
  project('libs/a');

  const results = await createNodes[1](
    ['tsconfig.json', 'tools/tsconfig.json', 'libs/a/tsconfig.json'],
    {},
    { workspaceRoot: root },
  );

  assert.deepEqual(
    results.map(([file]) => file),
    ['libs/a/tsconfig.json'],
  );
  assert.ok(results[0][1].projects['libs/a'].targets.typecheck);
});
