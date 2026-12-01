/**
 * Unified config resolver (issue #400).
 *
 * Single entry point each CLI command calls. Applies the precedence rules:
 *
 *   explicit CLI flag  >  frontmcp.config field  >  built-in default
 *
 * There are no per-field `FRONTMCP_<NAME>` overrides; the only env var read
 * here is `FRONTMCP_CONFIG` (the config file path).
 *
 * and returns a `ResolvedFrontMcpConfig` with all defaults applied, the
 * chosen deployment merged in, env overlays composed, and per-command
 * fields surfaced.
 *
 * Config-file resolution order (matches the plan's Phase 2):
 *   1. Explicit `--config <path>` CLI flag.
 *   2. `FRONTMCP_CONFIG` env var.
 *   3. Upward walk from `cwd` to the nearest `frontmcp.config.*`.
 *   4. None — caller uses defaults / falls back to package.json (handled
 *      by the existing `loadFrontMcpConfig` for the `build` command).
 *
 * Notes:
 *   - Resolve never throws when no config is present — it returns
 *     `{ config: undefined, ... }` with the merged env / transport values
 *     it could compute from CLI options.
 *   - The legacy exec-only config shape (top-level `cli` / `sea` /
 *     `esbuild`, no `deployments`) is still resolvable but produces a
 *     `config: undefined` so `loadExecConfig` can pick the file up.
 */

import { dirname, isAbsolute, pathResolve } from '@frontmcp/utils';

import { findConfigDir, tryLoadFrontMcpConfig, tryLoadFrontMcpConfigFromFile } from './frontmcp-config.loader';
import { type FrontMcpConfigParsed } from './frontmcp-config.schema';

/** Modes per command — used to choose which env overlay to apply. */
export type ResolveMode =
  | 'build:cli'
  | 'build:ship'
  | 'dev'
  | 'test'
  | 'inspector'
  | 'pm:start'
  | 'pm:socket'
  | 'skills'
  | 'registry'
  | 'check'
  | 'eval';

export interface ResolveConfigOptions {
  /** Working directory the command was invoked from. */
  cwd: string;
  /** Effective command (drives env-overlay selection). */
  mode: ResolveMode;
  /** Explicit `--config <path>` from the CLI. */
  configPath?: string;
  /** Environment vars at invocation time (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Already-parsed CLI options — values here win over the config. */
  cliOptions?: Record<string, unknown>;
}

export interface ResolvedFrontMcpConfig {
  /**
   * Parsed config when one was located + matched the schema. `undefined`
   * means "no config file found" or "file matched the legacy exec-only
   * shape" — callers must fall back to CLI/built-in defaults.
   */
  config?: FrontMcpConfigParsed;
  /** Directory that contained the resolved config. */
  configDir?: string;
  /** Absolute path to the resolved config file. */
  configPath?: string;
  /**
   * How the config was located: named explicitly (`--config` /
   * `FRONTMCP_CONFIG`) or found by walking up from `cwd`. A searched config may
   * sit in an ancestor of the cwd — see `enterConfigRoot`.
   */
  configSource?: 'explicit' | 'search';
  /**
   * `process.env` ⊕ `config.env.shared` ⊕ `config.env.<mode>` ⊕
   * `cliOptions.env` (later wins). `.env`/`.env.local` are NOT applied
   * here — `dev`/`test` load those separately so they win for parity
   * with existing behavior.
   */
  effectiveEnv: Record<string, string>;
}

/** Map a `ResolveMode` to the env-overlay key (`'dev'`, `'test'`, `'ship'`). */
function modeToEnvKey(mode: ResolveMode): 'dev' | 'test' | 'ship' | undefined {
  switch (mode) {
    case 'dev':
    case 'inspector':
      return 'dev';
    case 'test':
      return 'test';
    case 'build:ship':
    case 'pm:start':
    case 'pm:socket':
      return 'ship';
    case 'build:cli':
    case 'skills':
    case 'registry':
    case 'check':
    case 'eval':
      return undefined;
  }
}

/**
 * The `env` overlay of `mode` alone: `env.shared` ⊕ `env.<mode key>` (later wins),
 * without the process environment. Callers that spawn a server layer the real
 * environment on top, so OS / CI / `.env` values keep winning (#680).
 */
export function envOverlayFor(config: FrontMcpConfigParsed | undefined, mode: ResolveMode): Record<string, string> {
  const overlay = config?.env;
  const modeKey = modeToEnvKey(mode);
  return { ...(overlay?.shared ?? {}), ...((modeKey && overlay?.[modeKey]) ?? {}) };
}

/**
 * Resolve the config + env for the current command.
 *
 * Side-effect-free — call sites apply the returned `effectiveEnv` to the
 * spawned child themselves (`dev` adds `.env`/`.env.local` on top, etc.).
 */
export async function resolveConfig(options: ResolveConfigOptions): Promise<ResolvedFrontMcpConfig> {
  const env = options.env ?? process.env;
  // Only string values flow into the spawned child's env — non-strings
  // here mean a misconfigured `cliOptions.env`, so we silently drop them
  // rather than corrupting the merged record with `Object`/`number`/etc.
  const cliEnvRaw = options.cliOptions?.['env'];
  const cliEnv: Record<string, string> =
    typeof cliEnvRaw === 'object' && cliEnvRaw !== null
      ? Object.fromEntries(
          Object.entries(cliEnvRaw as Record<string, unknown>).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        )
      : {};

  // ── Locate the config file ──
  const explicitPath = options.configPath ?? env['FRONTMCP_CONFIG'];
  let config: FrontMcpConfigParsed | undefined;
  let configPath: string | undefined;
  let configDir: string | undefined;
  let configSource: ResolvedFrontMcpConfig['configSource'];

  if (explicitPath) {
    configSource = 'explicit';
    // Normalize to an absolute path so callers always see canonical metadata
    // regardless of how the caller-supplied path was spelt (relative, absolute,
    // or env-var-derived). `configDir` mirrors the auto-discovery branch.
    configPath = isAbsolute(explicitPath) ? explicitPath : pathResolve(options.cwd, explicitPath);
    configDir = dirname(configPath);
    try {
      // Soft variant: legacy exec-only configs (top-level `cli` / `sea` /
      // `esbuild`, no `deployments`) resolve to `config: undefined` so
      // `loadExecConfig` can still pick them up — same behaviour as the
      // auto-discovery branch below, per the file-header contract. Real
      // parse/schema failures still propagate as a hard error.
      config = await tryLoadFrontMcpConfigFromFile(configPath);
    } catch (err) {
      throw new Error(`Failed to load config from "${explicitPath}": ${(err as Error).message}`, { cause: err });
    }
  } else {
    configDir = await findConfigDir(options.cwd);
    if (configDir) {
      configSource = 'search';
      try {
        config = await tryLoadFrontMcpConfig(configDir);
      } catch (err) {
        // Surface schema/load errors — silent fallback was the corruption
        // mode #365 worked to eliminate. The legacy-shape branch inside
        // `tryLoadFrontMcpConfig` already returns `undefined` for old
        // exec-only configs, so anything reaching this catch is a real
        // parse failure that the caller needs to see.
        throw new Error(`Failed to load frontmcp.config in ${configDir}: ${(err as Error).message}`, { cause: err });
      }
    }
  }

  // ── Compose effective env ──
  // Start from `process.env` so OS / CI / shell env still apply, then layer
  // shared + mode overlays + CLI-supplied env (later wins).
  const effectiveEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') effectiveEnv[key] = value;
  }
  Object.assign(effectiveEnv, envOverlayFor(config, options.mode), cliEnv);

  return { config, configDir, configPath, configSource, effectiveEnv };
}
