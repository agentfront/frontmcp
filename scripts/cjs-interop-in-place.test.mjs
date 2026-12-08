import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';

import { transformSync } from 'esbuild';

import { exportInPlace, shareInteropViews } from './cjs-interop-in-place.mjs';

const ENTRY = `export const a = 1; export function b() { return 2; } export * from 'dep';`;

function load(code) {
  const module = { exports: {} };
  const require = (name) => (name === 'dep' ? { c: 3 } : undefined);
  vm.runInNewContext(`(function (module, exports, require) {${code}\n})`)(module, module.exports, require);
  return module.exports;
}

test('exports the same names, values and __esModule flag as the copy esbuild makes', () => {
  const { code } = transformSync(ENTRY, { format: 'cjs', minifyWhitespace: true });
  const rewritten = exportInPlace(code);

  assert.ok(rewritten);
  const copied = load(code);
  const inPlace = load(rewritten);
  assert.deepEqual(Object.keys(inPlace), Object.keys(copied));
  assert.equal(inPlace.a, 1);
  assert.equal(inPlace.b(), 2);
  assert.equal(inPlace.c, 3);
  assert.equal(inPlace.__esModule, true);
  assert.equal(Object.keys(inPlace).includes('__esModule'), false);
});

test('leaves a file without the copy alone', () => {
  assert.equal(exportInPlace('module.exports = {};'), undefined);
  assert.equal(shareInteropViews('module.exports = {};'), undefined);
});

test('builds one view per required module, with the values and default esbuild gives it', () => {
  const entry = `import * as a from 'cjs'; import def from 'cjs'; export const first = a; export const second = def;`;
  const { code } = transformSync(entry, { format: 'cjs', minifyWhitespace: true });
  const rewritten = shareInteropViews(code);
  assert.ok(rewritten);

  const cjs = { value: 1 };
  const loadWith = (source) => {
    const module = { exports: {} };
    vm.runInNewContext(`(function (module, exports, require) {${source}\n})`)(module, module.exports, () => cjs);
    return module.exports;
  };
  const original = loadWith(code);
  const shared = loadWith(rewritten);
  assert.equal(shared.first.value, original.first.value);
  assert.equal(shared.first.default, cjs);
  assert.equal(shared.second, original.second);
});

test('hands back a module flagged __esModule itself, with the values esbuild reads through its view', () => {
  const entry = `import * as a from 'esm'; import def from 'esm'; export const first = a; export const second = def;`;
  const { code } = transformSync(entry, { format: 'cjs', minifyWhitespace: true });
  const rewritten = shareInteropViews(code);
  const esm = Object.defineProperty({ value: 1, default: 'd' }, '__esModule', { value: true });
  const loadWith = (source) => {
    const module = { exports: {} };
    vm.runInNewContext(`(function (module, exports, require) {${source}\n})`)(module, module.exports, () => esm);
    return module.exports;
  };
  const original = loadWith(code);
  const shared = loadWith(rewritten);
  assert.equal(shared.first, esm);
  assert.equal(shared.first.value, original.first.value);
  assert.equal(shared.second, original.second);
  assert.equal(shared.second, 'd');
});

test("rewrites both helpers when esbuild's lineLimit breaks them across lines", () => {
  const entry = `import * as a from 'cjs'; export const first = a; export const b = 2;`;
  const { code } = transformSync(entry, { format: 'cjs', minifyWhitespace: true, lineLimit: 10 });
  assert.ok(code.split('\n').length > 20);

  const rewritten = shareInteropViews(exportInPlace(code));

  assert.ok(rewritten);
  assert.match(rewritten, /__esmViews/);
  assert.doesNotMatch(rewritten, /__toCommonJS\n?\(/);
  const cjs = { value: 1 };
  const module = { exports: {} };
  vm.runInNewContext(`(function (module, exports, require) {${rewritten}\n})`)(module, module.exports, () => cjs);
  assert.equal(module.exports.first.value, 1);
  assert.equal(module.exports.b, 2);
  assert.equal(module.exports.__esModule, true);
});
