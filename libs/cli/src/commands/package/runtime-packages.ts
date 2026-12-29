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
 * the declared range when it is a registry range or tag, else with the default range.
 *
 * `better-sqlite3`, a native addon, is never bundled. Since 1.14 it is an optional
 * peer of `@frontmcp/storage-sqlite`, so installing that package no longer brings it:
 * it is installed when the project depends on it, and the SQLite stores keep running
 * on it; otherwise they run on `node:sqlite`.
 */

import * as fs from 'fs';
import * as path from 'path';

import { getSelfDependencyRange, getSelfVersion } from '../../core/version';
import { registryRangeOf } from './install-manifest';
import { type InstallSourceType } from './types';

/** Installed for every app. */
const REQUIRED_PACKAGES = ['@frontmcp/sdk', 'reflect-metadata'] as const;

/**
 * The optional peers of `@frontmcp/sdk`, `@frontmcp/utils` and `@frontmcp/protocol` (`peerDependenciesMeta` in
 * their package.json — a unit test keeps them in sync), but `@types/node`, which only their declarations read. These
 * packages load them lazily, so each is installed when the project declares it, and `frontmcp build` bundles each
 * only when it is installed. So is `@enclave-vm/core`, which the CodeCall and Skilled OpenAPI plugins load.
 */
export const OPTIONAL_RUNTIME_PEERS = [
  '@anthropic-ai/sdk',
  '@enclave-vm/core',
  '@frontmcp/host-express',
  '@frontmcp/observability',
  '@frontmcp/storage-sqlite',
  '@modelcontextprotocol/client',
  '@opentelemetry/api',
  '@opentelemetry/sdk-trace',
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

/** Whether `target` exists and, with symbolic links resolved, is inside `directory`. */
function isInsideDirectory(directory: string, target: string): boolean {
  try {
    const relative = path.relative(fs.realpathSync(directory), fs.realpathSync(target));
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

interface NormalizedRange {
  range: string;
  /** The declared range is not one npm installs from the registry, so the default range replaces it. */
  replaced: boolean;
}

/** Where the project was fetched from. */
export interface RuntimePackageSource {
  type: InstallSourceType;
  /** For a local source, the directory the user gave, which `frontmcp install` copies before reading it. */
  localRoot?: string;
  /** Install the `file:` targets of a local source with the default range, as for the other sources. */
  replaceFileTargets?: boolean;
}

/**
 * Turn a declared range into something `npm install` can resolve from the install directory. Registry ranges and
 * tags are kept. A `file:` target is kept, anchored to the project, only when the project is a local path whose
 * `file:` targets are not replaced, and the target, with symbolic links resolved, is inside the directory the user
 * gave or its copy. workspace:, link: and missing `file:` targets use the default range, and so does any other range,
 * with `replaced` set.
 */
function normalizeRange(
  name: string,
  declared: unknown,
  packageDir: string,
  source: RuntimePackageSource,
): NormalizedRange {
  const withDefaultRange = (replaced: boolean): NormalizedRange => ({ range: defaultRange(name), replaced });
  if (typeof declared !== 'string') return withDefaultRange(true);
  if (declared.startsWith('workspace:') || declared.startsWith('link:')) return withDefaultRange(false);
  if (declared.startsWith('file:')) {
    if (source.type !== 'local' || source.replaceFileTargets) return withDefaultRange(true);
    const absolute = path.resolve(packageDir, declared.slice('file:'.length));
    if (!fs.existsSync(absolute)) return withDefaultRange(false);
    const inSource =
      isInsideDirectory(packageDir, absolute) ||
      (source.localRoot !== undefined && isInsideDirectory(source.localRoot, absolute));
    return inSource ? { range: `file:${absolute}`, replaced: false } : withDefaultRange(true);
  }
  const registryRange = registryRangeOf(declared);
  return registryRange === undefined ? withDefaultRange(true) : { range: registryRange, replaced: false };
}

export interface RuntimePackageSpecs {
  required: string[];
  optional: string[];
}

export interface ResolvedRuntimePackages extends RuntimePackageSpecs {
  /** The packages whose declared range is not a registry range or tag, installed with the default range instead. */
  defaultedRanges: string[];
  /** The packages installed from a `file:` target of a local source, which runs their install scripts. */
  localPackages: string[];
}

/**
 * `name@range` specs for the runtime packages, preferring the versions the project declares when npm installs them
 * from the registry.
 *
 * @param packageDir - The project, whose package.json declares the ranges
 * @param nativeAddons - The build's `nativeAddons`, which the install adds as listed: a declared native addon among
 *   them is left out here, so it is installed once
 * @param source - Where the project was fetched from: `file:` ranges are kept only for a local path
 */
export function resolveRuntimePackageSpecs(
  packageDir: string,
  nativeAddons: readonly string[] = [],
  source: RuntimePackageSource = { type: 'npm' },
): ResolvedRuntimePackages {
  const { ranges, optional, runtime } = readDeclaredRanges(packageDir);
  const defaultedRanges: string[] = [];
  const localPackages: string[] = [];
  const specOf = (name: string): string => {
    const normalized = normalizeRange(name, ranges[name], packageDir, source);
    if (normalized.replaced) defaultedRanges.push(name);
    if (normalized.range.startsWith('file:')) localPackages.push(name);
    return `${name}@${normalized.range}`;
  };
  const required = REQUIRED_PACKAGES.map((name) => (ranges[name] ? specOf(name) : `${name}@${defaultRange(name)}`));
  const declaredPeers = OPTIONAL_RUNTIME_PEERS.filter((name) => ranges[name]);
  const declaredAddons = DECLARED_NATIVE_ADDONS.filter((name) => runtime.has(name) && !nativeAddons.includes(name));
  const declared = [...declaredPeers, ...declaredAddons];
  return {
    required: [...required, ...declared.filter((name) => !optional.has(name)).map(specOf)],
    optional: declared.filter((name) => optional.has(name)).map(specOf),
    defaultedRanges,
    localPackages,
  };
}
