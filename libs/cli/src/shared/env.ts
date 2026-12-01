// file: libs/cli/src/shared/env.ts
// CLI-specific environment loading utilities

import * as fs from 'fs';
import * as path from 'path';

import { c } from '../core/colors';

/**
 * Parse a .env file content into key-value pairs.
 * Follows dotenv parsing rules:
 * - Supports KEY=value format
 * - Supports quoted values (single and double quotes)
 * - Supports # comments
 * - Trims whitespace
 * - Expands escape sequences in double-quoted values (\n, \r, \t)
 *
 * @param content - Raw content of a .env file
 * @returns Record of key-value pairs
 */
export function parseEnvContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.split('\n');

  for (const line of lines) {
    const trimmed = line.trim();

    // Skip empty lines and comments
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    // Match KEY=value pattern (KEY can contain letters, numbers, underscores)
    const match = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_]*)=(.*)$/);
    if (match) {
      const key = match[1];
      let value = match[2].trim();
      const originalValue = value;

      // Handle quoted values
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }

      // Expand escape sequences in double-quoted values
      // Order matters: handle double-backslash first (as a placeholder),
      // then other escapes, then convert placeholder back
      if (originalValue.startsWith('"')) {
        const PLACEHOLDER = '\x00BACKSLASH\x00';
        value = value
          .replace(/\\\\/g, PLACEHOLDER)
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\t/g, '\t')
          .replace(new RegExp(PLACEHOLDER, 'g'), '\\');
      }

      result[key] = value;
    }
  }

  return result;
}

/**
 * Load environment variables from .env files (synchronous).
 * Follows NestJS-style priority: .env.local overrides .env
 *
 * @param basePath - Base directory to resolve files from
 * @param envPath - Path to base .env file (relative to basePath)
 * @param localEnvPath - Path to local override file (relative to basePath)
 * @returns Record of merged environment variables
 */
export function loadEnvFilesSync(
  basePath = process.cwd(),
  envPath = '.env',
  localEnvPath = '.env.local',
): Record<string, string> {
  const result: Record<string, string> = {};

  // Load base .env file
  const envFile = path.resolve(basePath, envPath);
  if (fs.existsSync(envFile)) {
    const content = fs.readFileSync(envFile, 'utf8');
    Object.assign(result, parseEnvContent(content));
  }

  // Load .env.local (overrides base)
  const localFile = path.resolve(basePath, localEnvPath);
  if (fs.existsSync(localFile)) {
    const content = fs.readFileSync(localFile, 'utf8');
    Object.assign(result, parseEnvContent(content));
  }

  return result;
}

/**
 * Populate process.env with loaded values.
 * By default, does not override existing values.
 *
 * @param env - Environment variables to populate
 * @param override - Whether to override existing values (default: false)
 */
export function populateProcessEnv(env: Record<string, string>, override = false): void {
  for (const [key, value] of Object.entries(env)) {
    if (override || process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

/** Set the overlay's variables the environment does not already have, and return what removes them again. */
export function applyEnvOverlay(overlay: Record<string, string>): () => void {
  const added = Object.keys(overlay).filter((key) => process.env[key] === undefined);
  for (const key of added) process.env[key] = overlay[key];
  return () => {
    for (const key of added) delete process.env[key];
  };
}

/**
 * Load `.env` / `.env.local` into `process.env` for a CLI command, without
 * overriding anything the real environment already set (so CI secrets win).
 *
 * Issue #540: only `dev` used to do this, so `frontmcp test` ran specs that
 * could not see the very same `.env` the dev server reads — silently, since an
 * unconfigured value does not error, it just makes credential-gated suites
 * skip or assert against the wrong code path.
 *
 * @param cwd - Current working directory.
 * @param label - Command name used in the log line (`dev`, `test`, …).
 * @param log - Where the notice goes (stdout by default; `dev --stdio` passes stderr).
 * @returns The variables read from the files, for callers that also need to
 *   forward them into a child process.
 */
export function loadCommandEnv(
  cwd: string,
  label = 'dev',
  log: (msg: string) => void = (msg) => console.log(msg),
): Record<string, string> {
  try {
    const env = loadEnvFilesSync(cwd, '.env', '.env.local');
    const count = Object.keys(env).length;

    if (count > 0) {
      populateProcessEnv(env, false);
      log(`${c('cyan', `[${label}]`)} loaded ${count} environment variable${count === 1 ? '' : 's'} from .env files`);
    }
    return env;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`${c('yellow', `[${label}]`)} warning: failed to load .env files: ${message}`);
    return {};
  }
}

/**
 * Load environment variables for development.
 * Logs the number of loaded variables.
 *
 * @param cwd - Current working directory
 * @param log - Where the notice goes (see {@link loadCommandEnv}).
 */
export function loadDevEnv(cwd: string, log?: (msg: string) => void): void {
  loadCommandEnv(cwd, 'dev', log);
}
