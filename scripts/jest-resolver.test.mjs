/**
 * jest.resolver.js: an import that only TypeScript finds makes the resolver of @nx/jest load Nx, which replaces
 * `process.emit` of the process Jest copies for each test file. The listeners of the files after it are still reached.
 *
 * Run: node --test scripts/jest-resolver.test.mjs
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const sdk = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../libs/sdk');

test('an import of a .ts file by its .js name is found, and process.emit stays as it was', () => {
  const { resolver } = require('../jest.preset.js');
  const resolve = require(resolver);
  const { emit } = process;

  const found = resolve('./shutdown-signals.js', {
    rootDir: sdk,
    basedir: path.join(sdk, 'src/front-mcp'),
    defaultResolver: () => {
      throw new Error('Cannot find module');
    },
  });

  assert.equal(found, path.join(sdk, 'src/front-mcp/shutdown-signals.ts'));
  assert.equal(process.emit, emit);
  const loadsNx = Object.keys(require.cache).some((file) => /[\\/]nx[\\/].*native[\\/]index\.js$/.test(file));
  assert.ok(loadsNx, 'the resolver of @nx/jest no longer loads Nx: jest.resolver.js is not needed any more');
});
