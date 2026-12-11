/**
 * Runtime packages an installed app needs next to its bundle.
 *
 * `frontmcp build` externalizes the FrontMCP runtime (single-copy semantics), so
 * the bundle copied into `~/.frontmcp/apps/<name>/` cannot run without them.
 * `@frontmcp/sdk` brings `@frontmcp/di`, `utils`, `auth`, ... as dependencies.
 *
 * `vectoriadb`, which the skill search loads, is a regular SDK dependency and
 * declares its own `tslib`, so it arrives with the SDK.
 *
 * The SDK `import()`s its optional peers lazily from its own location, so a peer
 * the project had installed is missing next to the installed SDK unless it is
 * installed there too (#679): any optional SDK peer the project declares
 * (`@frontmcp/storage-sqlite`, `@frontmcp/observability`, ...) is installed with
 * the declared range.
 *
 * `better-sqlite3`, a native addon, is never bundled. Since 1.14 it is an optional
 * peer of `@frontmcp/storage-sqlite`, so installing that package no longer brings it:
 * it is installed when the project depends on it, and the SQLite stores keep running
 * on it; otherwise they run on `node:sqlite`.
 */

import * as fs from 'fs';
import * as path from 'path';

import { getSelfDependencyRange, getSelfVersion } from '../../core/version';

/** Installed for every app. */
const REQUIRED_PACKAGES = ['@frontmcp/sdk', 'reflect-metadata'] as const;

/**
 * The optional peers of `@frontmcp/sdk`, `@frontmcp/utils` and `@frontmcp/protocol` (`peerDependenciesMeta` in
 * their package.json — a unit test keeps them in sync), but `@types/node`, which only their declarations read. These
 * packages load them lazily, so each is installed when the project declares it, and `frontmcp build` bundles each
 * only when it is installed.
 */
export const OPTIONAL_RUNTIME_PEERS = [
  '@anthropic-ai/sdk',
  '@enclave-vm/core',
  '@frontmcp/host-express',
  '@frontmcp/observability',
  '@frontmcp/storage-sqlite',
  '@modelcontextprotocol/client',
  '@opentelemetry/api',
  '@opentelemetry/sdk-trace-base',
  '@upstash/redis',
  'croner',
  'ioredis',
  'openai',
  'vectoriadb',
] as const;

/**
 * Native addons installed when the project lists them in `dependencies` or `optionalDependencies`
 * (optional in the latter), unless the build's `nativeAddons` already installs them.
 */
export const DECLARED_NATIVE_ADDONS = ['better-sqlite3'] as const;

const FALLBACK_RANGES: Record<string, string> = {
  'reflect-metadata': '^0.2.2',
};

interface DeclaredRanges {
  ranges: Record<string, string>;
  optional: Set<string>;
  /** The names in `dependencies` or `optionalDependencies`: what the project needs at runtime. */
  runtime: Set<string>;
}

/** Declared ranges by name, with npm's precedence: optionalDependencies > dependencies > dev/peer. */
function readDeclaredRanges(packageDir: string): DeclaredRanges {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf-8')) as Record<
      string,
      Record<string, string> | undefined
    >;
    const optionalDependencies = pkg['optionalDependencies'] ?? {};
    const dependencies = pkg['dependencies'] ?? {};
    return {
      ranges: {
        ...pkg['peerDependencies'],
        ...pkg['devDependencies'],
        ...dependencies,
        ...optionalDependencies,
      },
      optional: new Set(Object.keys(optionalDependencies)),
      runtime: new Set([...Object.keys(dependencies), ...Object.keys(optionalDependencies)]),
    };
  } catch {
    return { ranges: {}, optional: new Set(), runtime: new Set() };
  }
}

/** Range used when the project does not declare a required package. */
function defaultRange(name: string): string {
  if (name.startsWith('@frontmcp/')) return getSelfVersion();
  // The CLI depends on these too; its range is what projects run with.
  return getSelfDependencyRange(name) ?? FALLBACK_RANGES[name] ?? 'latest';
}

/**
 * Turn a declared range into something `npm install` can resolve from the install
 * directory: relative `file:` targets are anchored to the project, and workspace/link
 * (or missing local) targets fall back to the default range.
 */
function normalizeRange(name: string, range: string, packageDir: string): string {
  if (range.startsWith('workspace:') || range.startsWith('link:')) return defaultRange(name);
  if (range.startsWith('file:')) {
    const target = range.slice('file:'.length);
    const absolute = path.resolve(packageDir, target);
    return fs.existsSync(absolute) ? `file:${absolute}` : defaultRange(name);
  }
  return range;
}

export interface RuntimePackageSpecs {
  required: string[];
  optional: string[];
}

/**
 * `name@range` specs for the runtime packages, preferring the versions the project declares.
 *
 * @param packageDir - The project, whose package.json declares the ranges
 * @param nativeAddons - The build's `nativeAddons`, which the install adds as listed: a declared native addon among
 *   them is left out here, so it is installed once
 */
export function resolveRuntimePackageSpecs(
  packageDir: string,
  nativeAddons: readonly string[] = [],
): RuntimePackageSpecs {
  const { ranges, optional, runtime } = readDeclaredRanges(packageDir);
  const required = REQUIRED_PACKAGES.map((name) => {
    const range = ranges[name];
    return `${name}@${range ? normalizeRange(name, range, packageDir) : defaultRange(name)}`;
  });
  const declaredPeers = OPTIONAL_RUNTIME_PEERS.filter((name) => ranges[name]);
  const declaredAddons = DECLARED_NATIVE_ADDONS.filter((name) => runtime.has(name) && !nativeAddons.includes(name));
  const declared = [...declaredPeers, ...declaredAddons];
  const specOf = (name: string): string => `${name}@${normalizeRange(name, ranges[name], packageDir)}`;
  return {
    required: [...required, ...declared.filter((name) => !optional.has(name)).map(specOf)],
    optional: declared.filter((name) => optional.has(name)).map(specOf),
  };
}
