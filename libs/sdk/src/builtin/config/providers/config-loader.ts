import { type z } from '@frontmcp/lazy-zod';
import { fileExists, getCwd, loadYaml as parseYaml, pathResolve, readFile } from '@frontmcp/utils';

import { ConfigValidationError } from './config.service';
import {
  canReadConfigFiles,
  extractSchemaPaths,
  loadEnvFiles,
  mapEnvToNestedConfig,
  populateProcessEnv,
  processEnvEntries,
} from './env-loader';

/**
 * Options for the config loader.
 */
export interface ConfigLoaderOptions {
  /** Base path for resolving files (default: process.cwd()) */
  basePath?: string;
  /** Path to .env file (default: '.env') */
  envPath?: string;
  /** Path to local override file (default: '.env.local') */
  localEnvPath?: string;
  /** Path to YAML config file (default: 'config.yml') */
  configPath?: string;
  /** Whether to load .env files (default: true) */
  loadEnv?: boolean;
  /** Whether to load YAML config (default: false - opt-in) */
  loadYaml?: boolean;
  /** Whether to populate process.env (default: true) */
  populateProcessEnv?: boolean;
  /** Which wins for a variable set in both process.env and a .env file (default: 'process') */
  envPrecedence?: 'process' | 'file';
  /**
   * Whether settings that don't match the schema throw `ConfigValidationError` (default: true).
   * With `false`, they are returned as read, without the schema's defaults, after `onInvalid`.
   */
  strict?: boolean;
  /** Called with the validation error when `strict` is `false` and the settings don't match the schema. */
  onInvalid?: (error: ConfigValidationError) => void;
}

/**
 * Load configuration from multiple sources and merge.
 * Priority: env > yaml > schema defaults
 *
 * @param schema - Zod schema defining the configuration structure
 * @param options - Loader options
 * @returns Validated and merged configuration
 */
export async function loadConfig<T extends object>(
  schema: z.ZodType<T>,
  options: ConfigLoaderOptions = {},
): Promise<T> {
  const {
    basePath = getCwd(),
    envPath = '.env',
    localEnvPath = '.env.local',
    configPath = 'config.yml',
    loadEnv = true,
    loadYaml = false,
    populateProcessEnv: shouldPopulate = true,
    envPrecedence = 'process',
    strict = true,
    onInvalid,
  } = options;

  // Start with empty config (schema defaults will fill gaps)
  let config: Record<string, unknown> = {};

  // 1. Load YAML config file (lowest priority after defaults)
  if (loadYaml) {
    const yamlConfig = await loadYamlConfig(basePath, configPath);
    config = deepMerge(config, yamlConfig);
  }

  // 2. Load environment variables (highest priority)
  if (loadEnv) {
    // Load .env files
    const envFromFiles = await loadEnvFiles(basePath, envPath, localEnvPath);

    // Populate process.env if requested
    if (shouldPopulate) {
      populateProcessEnv(envFromFiles, false);
    }

    // Merge with process.env (process.env takes precedence unless envPrecedence is 'file')
    const allEnv =
      envPrecedence === 'file'
        ? { ...processEnvEntries(), ...envFromFiles }
        : { ...envFromFiles, ...processEnvEntries() };

    // Map flat env vars to nested structure using schema paths
    const paths = extractSchemaPaths(schema);
    const envConfig = mapEnvToNestedConfig(allEnv, paths, schema);
    config = deepMerge(config, envConfig);
  }

  // 3. Parse with schema (applies defaults and validates)
  const result = schema.safeParse(config);
  if (result.success) return result.data;

  const error = new ConfigValidationError('Configuration validation failed', result.error);
  if (strict) throw error;
  onInvalid?.(error);
  return config as T;
}

/**
 * Load and parse a YAML config file.
 */
async function loadYamlConfig(basePath: string, configPath: string): Promise<Record<string, unknown>> {
  if (!canReadConfigFiles()) return {};
  // Try multiple extensions
  const extensions = ['', '.yml', '.yaml'];
  const baseName = configPath.replace(/\.(ya?ml)$/, '');

  for (const ext of extensions) {
    const fullPath = pathResolve(basePath, baseName + ext);

    if (await fileExists(fullPath)) {
      const content = await readFile(fullPath);
      const parsed = parseYaml(content, { filename: fullPath });

      if (parsed && typeof parsed === 'object') {
        return parsed as Record<string, unknown>;
      }
      return {};
    }
  }

  return {};
}

/** Keys that reach a prototype rather than the object in hand. */
const UNSAFE_MERGE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Copy a value with every unsafe key removed, at any depth.
 *
 * Skipping unsafe keys during the merge is not enough on its own: a subtree the
 * target does not already have is assigned WHOLESALE, so it would arrive
 * straight from the YAML with its keys intact. `js-yaml` keeps `__proto__` as an
 * ordinary own property, and an object carrying one pollutes whatever it is
 * later spread or merged into.
 */
function stripUnsafeKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripUnsafeKeys);
  // Only PLAIN objects are rebuilt. YAML also yields `Date` (and a custom schema
  // can yield anything else); rebuilding those would replace the value with an
  // empty object and lose it before the schema ever sees it.
  if (!isPlainObject(value)) return value;

  const clean: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    if (UNSAFE_MERGE_KEYS.has(key)) continue;
    clean[key] = stripUnsafeKeys(nested);
  }
  return clean;
}

/** A `{}`-style object — not a Date, RegExp, Map, class instance, or null. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Deep merge two objects, with source values taking precedence.
 * Arrays are replaced, not merged.
 *
 * Prototype keys are skipped, matching the guard in `env-loader.ts`. The sources
 * here are a trusted on-disk config file and already-sanitized env vars, so this
 * is not a live vector — but a merge that walks arbitrary keys should not be the
 * one place in the repo that omits the check.
 */
function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const result = { ...target };

  for (const key in source) {
    if (UNSAFE_MERGE_KEYS.has(key)) continue;
    const sourceVal = source[key];
    const targetVal = result[key];

    if (sourceVal !== undefined && sourceVal !== null) {
      if (
        typeof sourceVal === 'object' &&
        !Array.isArray(sourceVal) &&
        typeof targetVal === 'object' &&
        !Array.isArray(targetVal) &&
        targetVal !== null
      ) {
        // Both are objects - deep merge
        result[key] = deepMerge(targetVal as Record<string, unknown>, sourceVal as Record<string, unknown>);
      } else {
        // Replace value — sanitized, because an unmerged subtree arrives exactly
        // as the source had it.
        result[key] = stripUnsafeKeys(sourceVal);
      }
    }
  }

  return result;
}

export { deepMerge };
