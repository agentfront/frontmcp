/**
 * Best-effort load of a user's `@FrontMcp()`-decorated entry to read its
 * decorator config at build time.
 *
 * Why it exists: `runAdapterBuild` and the adapter `validate` hook need
 * `@FrontMcp({ http, sqlite, redis })` *before* TypeScript compilation runs,
 * but the entry itself is usually `./src/main.ts` — `require()` can't load it
 * without a TS hook. Falling back to esbuild + `Module._compile` lets us
 * read the metadata regardless of whether the entry is `.ts` or `.js`.
 *
 * Returns `undefined` when the entry can't be loaded or doesn't carry a
 * decorator config (plain config object, missing decorator, etc.). Callers
 * should treat that as "no metadata available" and not as a build failure.
 */
import * as fs from 'fs';
import * as path from 'path';

import { setBuildExtractFlags } from './build-extract-flags';

const FRONTMCP_CONFIG_METADATA_KEY = '__frontmcp:config';

/**
 * Result returned alongside the runtime-evaluated decorator config. The
 * `keysSeenInSource` field carries top-level identifiers found in the
 * `@FrontMcp({...})` arg expression even when those keys' values are
 * conditional or env-gated — a `validate` hook can use it to fail loud
 * on `sqlite: process.env.X ? {...} : undefined` patterns that the
 * runtime config object alone can't catch (#375 round-2).
 */
export interface EntryDecoratorInfo {
  /** Best-effort runtime config object (when the decorator was evaluated). */
  decoratorConfig: Record<string, unknown> | undefined;
  /**
   * Top-level property names that appear in `@FrontMcp({...})` argument
   * expressions in the entry source — regardless of whether they're literals,
   * ternaries, function calls, or env-gated branches. Used by adapter
   * validators to reject runtime-incompatible options before bundling.
   */
  keysSeenInSource: string[];
  /**
   * Why the decorator config could not be read (the entry threw, an import did
   * not resolve, ...). Set only when `decoratorConfig` is `undefined` because
   * loading failed — callers must not present a default as what the server does.
   */
  loadError?: string;
}

interface ReflectLike {
  getMetadata?: (key: string, target: unknown) => unknown;
}

function readDecoratorMetadata(target: unknown): Record<string, unknown> | undefined {
  if (typeof target !== 'function') {
    if (target && typeof target === 'object') {
      // Plain config object — return as-is so the validate() can inspect
      // top-level fields like `sqlite`, `redis`, `http` directly.
      return target as Record<string, unknown>;
    }
    return undefined;
  }
  const reflect = (globalThis as { Reflect?: ReflectLike }).Reflect;
  if (!reflect?.getMetadata) return undefined;
  const config = reflect.getMetadata(FRONTMCP_CONFIG_METADATA_KEY, target);
  return (config ?? undefined) as Record<string, unknown> | undefined;
}

/**
 * Load the entry, extract its `@FrontMcp` decorator config, and return it.
 * Falls back to esbuild for TS entries.
 */
export async function loadEntryDecoratorConfig(entry: string): Promise<Record<string, unknown> | undefined> {
  const info = await loadEntryDecoratorInfo(entry);
  return info.decoratorConfig;
}

/**
 * Round-2 (#375): same as `loadEntryDecoratorConfig` but also returns the
 * set of top-level property names found in any `@FrontMcp({...})` argument
 * expression in the entry source. This catches conditional-config patterns
 * like `sqlite: process.env.X ? {...} : undefined` where the runtime config
 * object's `sqlite` key may evaluate to `undefined` at decorator-construction
 * time but the bundled output still ships a Node-only branch.
 */
export async function loadEntryDecoratorInfo(entry: string): Promise<EntryDecoratorInfo> {
  const restoreFlags = setBuildExtractFlags();
  let decoratorConfig: Record<string, unknown> | undefined;
  // Issue #537: `require()`-ing a TypeScript entry made Node print
  // "Warning: Failed to load the ES module: …/src/main.ts. Make sure to set
  // "type": "module" …" on every build. That is a process warning, not a
  // throw, so the try/catch below could never swallow it, and the advice it
  // gives breaks the CommonJS layout the scaffold generates. A .ts entry can
  // only ever be read through the esbuild path anyway, so don't probe.
  const isTypeScriptEntry = /\.tsx?$/i.test(entry);
  let loadError: string | undefined;
  try {
    // Path 1: plain require() — works for compiled JS entries.
    if (!isTypeScriptEntry) {
      try {
        const mod = require(entry) as { default?: unknown } & Record<string, unknown>;
        const target = mod.default ?? mod;
        decoratorConfig = readDecoratorMetadata(target);
      } catch (err) {
        // require failed (e.g., an entry with unresolved imports).
        loadError = errorMessage(err);
      }
    }

    // Path 2: esbuild bundle + Module._compile, only if the entry is .ts/.tsx.
    if (!decoratorConfig && isTypeScriptEntry) {
      try {
        decoratorConfig = await loadTsEntryViaEsbuild(entry);
      } catch (err) {
        // Anything throws (esbuild parse error, runtime error in the entry, etc.) —
        // the caller's validate() falls back to a no-op and the regular tsc
        // compile produces the real error message. The reason is kept so the
        // caller does not present a default as what the server will do.
        loadError = errorMessage(err);
      }
    }
  } finally {
    restoreFlags();
  }

  // Source-level scan runs unconditionally (in addition to the runtime
  // load) because the runtime path can't see env-gated branches.
  const keysSeenInSource = scanFrontMcpDecoratorKeys(entry);
  return { decoratorConfig, keysSeenInSource, ...(decoratorConfig === undefined && loadError ? { loadError } : {}) };
}

function errorMessage(err: unknown): string {
  // esbuild's BuildFailure message is only "Build failed with N errors:"; the
  // reason is in `errors[0].text`.
  const firstBuildError = (err as { errors?: Array<{ text?: unknown }> } | undefined)?.errors?.[0]?.text;
  if (typeof firstBuildError === 'string') return firstBuildError;
  const message = err instanceof Error ? err.message : String(err);
  return message.split('\n')[0] ?? message;
}

/**
 * Read the entry source and collect property names that appear at the top
 * level of any `@FrontMcp({...})` argument expression — regardless of whether
 * the value is a literal, ternary, env-gated, or function call.
 *
 * Approach: locate `@FrontMcp(`, find the matching `)`, walk that slice
 * tracking braces and parens, and collect the `<key>:` identifiers of the
 * outer `{ ... }` and of the objects spread into it (`...(cond ? { redis:
 * {...} } : {})`). Comments and strings are stripped first so a literal
 * `// sqlite: { ... }` or a `'sqlite:'` string don't false-positive. Failures
 * (no decorator found, syntax we can't parse) return an empty list — never
 * throws, since this is a best-effort safety net layered on top of runtime
 * validation.
 */
function scanFrontMcpDecoratorKeys(entry: string): string[] {
  let source: string;
  try {
    source = fs.readFileSync(entry, 'utf-8');
  } catch {
    return [];
  }
  // Strip block comments, line comments, and string literals so we don't
  // false-match on them.
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/`(?:\\.|[^`\\])*`/g, '``');

  const decoratorIdx = stripped.indexOf('@FrontMcp(');
  if (decoratorIdx === -1) return [];

  // Find the argument body that starts at the first `{` after `@FrontMcp(`.
  let i = decoratorIdx + '@FrontMcp('.length;
  while (i < stripped.length && stripped[i] !== '{') {
    if (stripped[i] === ')') return []; // empty/no-object arg
    i++;
  }
  if (stripped[i] !== '{') return [];

  // Walk the object literal, collecting its top-level keys. Each open `{` or `(` pushes a frame; keys are
  // collected in a `{` frame that holds the config's own keys: the outer `{ ... }`, and an object spread into it,
  // `...{ redis: {...} }` or `...(cond ? { redis: {...} } : {})`, whose ternary branches (and grouping parens)
  // are object literals of that spread. Deeper braces (nested values, call arguments, function bodies) are skipped.
  const keys = new Set<string>();
  const frames: Array<{ brace: boolean; ownKeys: boolean }> = [];
  // Detect property keys: an identifier (letters/_/$) followed by `:` in a frame of own keys.
  const keyRe = /[A-Za-z_$][A-Za-z0-9_$]*/y;
  /** The last non-space character before `index`, and whether `...` ends there. */
  const before = (index: number): { ch: string; spread: boolean } => {
    let j = index - 1;
    while (j >= 0 && /\s/.test(stripped[j])) j--;
    return { ch: stripped[j] ?? '', spread: stripped.slice(Math.max(0, j - 2), j + 1) === '...' };
  };
  while (i < stripped.length) {
    const ch = stripped[i];
    const top = frames[frames.length - 1];
    if (ch === '{' || ch === '(') {
      const prev = before(i);
      // A spread into the config, or a branch or group of one: not a call's argument list or a function body.
      const ofSpread =
        top === undefined ||
        (top.brace && top.ownKeys && prev.spread) ||
        (!top.brace && top.ownKeys && !/[A-Za-z0-9_$)\]]/.test(prev.ch));
      frames.push({ brace: ch === '{', ownKeys: ofSpread });
      i++;
      continue;
    }
    if (ch === '}' || ch === ')') {
      frames.pop();
      i++;
      if (frames.length === 0) break;
      continue;
    }
    if (top?.brace && top.ownKeys && /[A-Za-z_$]/.test(ch)) {
      keyRe.lastIndex = i;
      const m = keyRe.exec(stripped);
      if (m) {
        const after = m.index + m[0].length;
        // Skip whitespace, then expect ':'. (`?:` for optional spacing.)
        let j = after;
        while (j < stripped.length && /\s/.test(stripped[j])) j++;
        if (stripped[j] === ':') {
          keys.add(m[0]);
        }
        i = after;
        continue;
      }
    }
    i++;
  }
  return Array.from(keys);
}

/**
 * Bundle the entry with esbuild (in memory) and evaluate it.
 *
 * `bundle: true` inlines the entry's relative imports: transpiling only the
 * entry left `require('./app')` pointing at a `.ts` file Node cannot load, the
 * load failed silently, and the build reported the default MCP path instead of
 * the decorator's `http.entryPath` (#679). `packages: 'external'` keeps
 * `@frontmcp/sdk` and other dependencies as runtime `require()`s resolved from
 * the project's node_modules (one SDK copy, so the metadata key matches), and
 * esbuild reads the project's tsconfig.json for `experimentalDecorators`.
 */
async function loadTsEntryViaEsbuild(entryPath: string): Promise<Record<string, unknown> | undefined> {
  const esbuild = require('esbuild') as typeof import('esbuild');
  const built = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    packages: 'external',
    logLevel: 'silent',
  });
  const output = built.outputFiles?.[0];
  if (!output) throw new Error(`esbuild produced no output for ${entryPath}`);

  const Module = require('module') as typeof import('module');
  const m = new Module(entryPath, module);
  m.filename = entryPath;
  // Resolve user `import { ... } from '@frontmcp/sdk'` against the user's
  // node_modules, not the CLI's. Same trick as the config loader.
  m.paths = (Module as unknown as { _nodeModulePaths(p: string): string[] })._nodeModulePaths(
    path.dirname(entryPath),
  );
  const compilable = m as unknown as {
    _compile(code: string, filename: string): void;
    exports: { default?: unknown } & Record<string, unknown>;
  };
  compilable._compile(output.text, entryPath);
  const exported = compilable.exports;
  const target = exported.default ?? exported;
  return readDecoratorMetadata(target);
}
