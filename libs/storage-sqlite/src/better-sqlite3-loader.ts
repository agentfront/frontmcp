/**
 * better-sqlite3 loader
 *
 * Resolving `better-sqlite3` is tricky because this package ships in BOTH
 * CommonJS (`dist/index.js`) and ESM (`dist/esm/index.mjs`) flavors via esbuild
 * with `better-sqlite3` marked `external`.
 *
 * In the ESM bundle, a bare `require(...)` is rewritten by esbuild into a
 * `__require` shim that throws **"Dynamic require of \"fs\" is not supported"**
 * the moment better-sqlite3 (a native addon) reaches for `fs`/`path`/`bindings`
 * internally — UNLESS a real `require` exists in module scope for the shim to
 * delegate to. The ESM build therefore injects a banner that defines
 *
 * ```js
 * import { createRequire } from 'module';
 * const require = createRequire(import.meta.url);
 * ```
 *
 * (see `scripts/inject-esm-require-banner.js`). With that banner in place, the
 * plain `require('better-sqlite3')` below resolves the addon **relative to the
 * emitted bundle file** in both the CJS and ESM outputs, and better-sqlite3's
 * own transitive `require('fs')` resolves natively.
 *
 * Node looks for the module in the `node_modules` of every folder above the bundle, so a copy is loaded only from
 * the application's own install (the `node_modules` the package is installed in), or from a folder no other user
 * can replace, from the module up to the filesystem root.
 */

import { fileExistsSync, findReplaceableDirectorySync, pathJoin, sep } from '@frontmcp/utils';

import type { SqliteDatabase } from './sqlite-driver';

/** better-sqlite3's `Database` constructor, declared here so that the declarations need no better-sqlite3 (BC2-168). */
export type BetterSqlite3Constructor = new (path: string, options?: object) => SqliteDatabase;

let cached: BetterSqlite3Constructor | null = null;

/** better-sqlite3 was found, but in a folder outside the application's install that another user can replace. */
export class BetterSqlite3LocationError extends Error {
  readonly code = 'BETTER_SQLITE3_UNTRUSTED_LOCATION';

  constructor(
    /** The module file Node resolved. */
    readonly resolved: string,
    /** The folder on its way up that another user can replace. */
    readonly directory: string,
  ) {
    super(
      `better-sqlite3 resolves to ${resolved}, outside the application's node_modules, and another user can ` +
        `replace ${directory}: install better-sqlite3 in the application (npm install better-sqlite3)`,
    );
    this.name = 'BetterSqlite3LocationError';
  }
}

const NODE_MODULES = `${sep}node_modules`;

/**
 * The `node_modules` folder of the application this package runs in, from the folders Node looks in (nearest first):
 * the one an install of the package is under, or, for a bundle of the application, the one beside the nearest folder
 * above it with a `package.json`.
 */
export function applicationNodeModules(
  lookupPaths: readonly string[],
  hasManifest: (directory: string) => boolean = (directory) => fileExistsSync(pathJoin(directory, 'package.json')),
): string | undefined {
  const [nearest] = lookupPaths;
  if (!nearest) return undefined;
  const parts = nearest.split(sep);
  const first = parts.indexOf('node_modules');
  if (first >= 0 && first < parts.length - 1) return parts.slice(0, first + 1).join(sep);
  return lookupPaths.find(
    (folder) => folder.endsWith(NODE_MODULES) && hasManifest(folder.slice(0, -NODE_MODULES.length) || sep),
  );
}

/** Why `resolved` must not be loaded, or undefined when it is in the application's install or a folder nobody else can replace. */
function untrustedLocation(resolved: string): BetterSqlite3LocationError | undefined {
  const folder = applicationNodeModules(require.resolve.paths?.('better-sqlite3') ?? []);
  if (folder && resolved.startsWith(folder + sep)) return undefined;
  const moduleFolder = resolved.slice(0, resolved.lastIndexOf(sep)) || sep;
  if (process.platform === 'win32') return new BetterSqlite3LocationError(resolved, moduleFolder);
  const replaceable = findReplaceableDirectorySync(moduleFolder);
  return replaceable ? new BetterSqlite3LocationError(resolved, replaceable.directory) : undefined;
}

/**
 * Resolve the `better-sqlite3` constructor in a way that works under both the
 * CommonJS and ESM builds of this package.
 *
 * @throws Error if `better-sqlite3` cannot be resolved/loaded, and a {@link BetterSqlite3LocationError} if it
 *   resolves outside the application's install to a folder another user can replace.
 */
export function loadBetterSqlite3(): BetterSqlite3Constructor {
  if (cached) {
    return cached;
  }

  // In CJS this is the native module `require`. In the ESM bundle this token is
  // satisfied by the `createRequire(import.meta.url)` banner, so resolution is
  // anchored to the bundle's own location (NOT process.cwd()).
  const untrusted = untrustedLocation(require.resolve('better-sqlite3'));
  if (untrusted) throw untrusted;
  const mod = require('better-sqlite3') as BetterSqlite3Constructor;
  cached = mod;
  return mod;
}
