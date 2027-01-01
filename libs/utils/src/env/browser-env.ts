/**
 * Browser environment stubs.
 *
 * Returns safe defaults when running in a browser context
 * where `process` is not available. Vercel's edge runtime gets
 * this build too: its variables are read.
 */

import { hasEdgeGlobalScope } from './edge-scope';
import { isEnvFlagOn } from './env-flag';

/** A computed key: bundlers only replace the literal `process.env.NODE_ENV` member expression. */
const NODE_ENV_KEY = 'NODE_ENV';

type ProcessShim = { env?: Record<string, string | undefined> };

function bundlerDefinedNodeEnv(): string | undefined {
  try {
    return process.env['NODE_ENV'] || undefined;
  } catch {
    return undefined;
  }
}

/** The `process.env` of a runtime that defines `EdgeRuntime`, as Vercel's does; none in a page, also in one with a `process` shim. */
function edgeRuntimeEnv(): ProcessShim['env'] {
  return 'EdgeRuntime' in globalThis ? (globalThis as { process?: ProcessShim }).process?.env : undefined;
}

export function getEnv(key: string): string | undefined;
export function getEnv(key: string, defaultValue: string): string;
export function getEnv(key: string, defaultValue?: string): string | undefined {
  return edgeRuntimeEnv()?.[key] ?? defaultValue;
}

export function getCwd(): string {
  return '/';
}

/**
 * The NODE_ENV the page runs with: a `process` shim's live value first, then the value a
 * bundler inlined for `process.env.NODE_ENV`, else none. `isProduction()`, `isDevelopment()`
 * and the runtime context's `env` all read it (#770). As on Node, with no NODE_ENV the
 * runtime context reports `development` while `isDevelopment()` stays false and
 * `isProduction()` is true.
 */
export function getNodeEnv(): string | undefined {
  const shim = (globalThis as { process?: ProcessShim }).process;
  return shim?.env?.[NODE_ENV_KEY] || bundlerDefinedNodeEnv();
}

/** FRONTMCP_DEV `1` or `true` on a `process` shim, the only place a page can set it. */
function devFlagOnShim(): boolean {
  return isEnvFlagOn((globalThis as { process?: ProcessShim }).process?.env?.['FRONTMCP_DEV']);
}

/** As on Node: development behaviour only when NODE_ENV is `development` or `test`, or FRONTMCP_DEV is `1` or `true`; anything else is production. */
export function isProduction(): boolean {
  const env = getNodeEnv();
  if (env === 'production') return true;
  return env !== 'development' && env !== 'test' && !devFlagOnShim();
}

export function isDevelopment(): boolean {
  return getNodeEnv() === 'development';
}

export function getEnvFlag(key: string): boolean {
  return isEnvFlagOn(getEnv(key));
}

export function isDebug(): boolean {
  return getEnvFlag('DEBUG');
}

export function setEnv(_key: string, _value: string): void {}

export function isEdgeRuntime(): boolean {
  return hasEdgeGlobalScope();
}

export function isServerless(): boolean {
  return false;
}

export function supportsAnsi(): boolean {
  return false;
}
