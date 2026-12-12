import { existsSync } from 'fs';
import { join } from 'path';

import { readJsonFile } from '@nx/devkit';

let cachedVersion: string | undefined;

function readPluginVersion(): string {
  if (cachedVersion) return cachedVersion;

  // Walk up from __dirname to find the @frontmcp/nx package.json.
  // In monorepo (src/utils/ or dist/utils/): ../../package.json
  // When published to npm (utils/): ../package.json
  let dir = __dirname;
  for (let i = 0; i < 4; i++) {
    dir = join(dir, '..');
    const candidate = join(dir, 'package.json');
    if (!existsSync(candidate)) continue;
    const pkg = readJsonFile<{ name?: string; version?: unknown }>(candidate);
    if (pkg.name === '@frontmcp/nx' && typeof pkg.version === 'string') {
      cachedVersion = pkg.version;
      return cachedVersion;
    }
  }

  throw new Error(`@frontmcp/nx package.json not found (searched from ${__dirname})`);
}

export function getFrontmcpVersion(): string {
  return readPluginVersion();
}

/** The range generated projects take each FrontMCP package at: the upgrade guide's `^`, from this plugin's version. */
export function getFrontmcpRange(): string {
  return `^${getFrontmcpVersion()}`;
}

export function getFrontmcpDependencies(): Record<string, string> {
  const range = getFrontmcpRange();
  return {
    '@frontmcp/sdk': range,
    frontmcp: range,
    'reflect-metadata': '^0.2.2',
    zod: '^4.6.7',
  };
}

export function getFrontmcpDevDependencies(): Record<string, string> {
  const range = getFrontmcpRange();
  return {
    '@frontmcp/testing': range,
  };
}

/** What `frontmcp test` and the generated `jest.config.cjs` need in the workspace. */
export function getJestDevDependencies(): Record<string, string> {
  return {
    '@swc/core': '~1.16.30',
    '@swc/helpers': '~0.5.24',
    '@swc/jest': '~0.2.39',
    '@types/jest': '^30.0.0',
    '@types/node': '^24.19.5',
    jest: '^30.5.2',
  };
}

const NX_VERSION = '24.1.1';

/**
 * The esbuild the generated workspace installs. It must satisfy the `esbuild` peer range of
 * `@frontmcp/uipack` (`>=0.27`) and matches the range the `frontmcp` CLI depends on, so the
 * workspace resolves a single copy. `versions.spec.ts` checks both against the monorepo.
 */
const ESBUILD_VERSION = '^0.28.2';

export function getNxVersion(): string {
  return NX_VERSION;
}

export function getEsbuildVersion(): string {
  return ESBUILD_VERSION;
}

/**
 * What `frontmcp build --target lambda` needs: the generated handler wraps the server with
 * `@codegenie/serverless-express`, and the build refuses to run without it.
 */
export function getLambdaDependencies(): Record<string, string> {
  return {
    '@codegenie/serverless-express': '^5.0.0',
  };
}

/** What the `@nx/esbuild` build targets of the generated UI packages need. */
export function getUiBuildDevDependencies(): Record<string, string> {
  return {
    '@nx/esbuild': NX_VERSION,
    esbuild: ESBUILD_VERSION,
  };
}

export function getNxDependencies(): Record<string, string> {
  return {
    nx: NX_VERSION,
    '@nx/devkit': NX_VERSION,
    '@nx/js': NX_VERSION,
    '@nx/eslint': NX_VERSION,
    '@nx/jest': NX_VERSION,
    '@nx/esbuild': NX_VERSION,
  };
}

export function getNxDevDependencies(): Record<string, string> {
  return {
    '@nx/workspace': NX_VERSION,
    '@swc-node/register': '~1.12.1',
    '@swc/core': '~1.16.30',
    '@swc/helpers': '~0.5.24',
    '@swc/jest': '~0.2.39',
    '@types/jest': '^30.0.0',
    '@types/node': '^24.19.5',
    jest: '^30.5.2',
    typescript: '~6.0.3',
    tslib: '^2.9.1',
    prettier: '~3.10.2',
  };
}
