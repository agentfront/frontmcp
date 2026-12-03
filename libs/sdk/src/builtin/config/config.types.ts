import { type z } from '@frontmcp/lazy-zod';

/**
 * Options for ConfigPlugin initialization.
 */
export interface ConfigPluginOptions<TConfig extends object = Record<string, string>> {
  /**
   * Zod schema defining the configuration structure.
   * When provided, enables:
   * - Type inference for config paths
   * - Automatic env var mapping (database.url -> DATABASE_URL)
   * - Schema validation with defaults
   */
  schema?: z.ZodType<TConfig>;

  /**
   * Path to the .env file.
   * @default '.env'
   */
  envPath?: string;

  /**
   * Path to local override file.
   * Local file takes precedence over base env file.
   * @default '.env.local'
   */
  localEnvPath?: string;

  /**
   * Path to YAML config file.
   * @default 'config.yml'
   */
  configPath?: string;

  /**
   * Whether to load .env files.
   * Set to false if env is already loaded (e.g., by CLI).
   * @default true
   */
  loadEnv?: boolean;

  /**
   * Whether to load YAML config file.
   * @default false
   */
  loadYaml?: boolean;

  /**
   * Whether to populate process.env with loaded values.
   * @default true
   */
  populateProcessEnv?: boolean;

  /**
   * Whether a `PORT` in the .env files sets the server's port.
   *
   * FrontMCP reads `PORT` for `http.port` when the `@FrontMcp` options are parsed, before the plugin
   * loads its .env files at server start, so by default a `PORT` there is not the port the server
   * listens on. With `true`, `ConfigPlugin.init()` reads `PORT` from `.env` / `.env.local` while the
   * options are built, so the server listens on it. An `http.port` set in `@FrontMcp` and a `PORT`
   * already in the environment still win. Needs `loadEnv` and `populateProcessEnv`.
   *
   * Unset in 1.x, the server keeps its port, and startup warns once when the files' `PORT` differs
   * from it; `false` keeps that without the warning. In 2.0 the files' `PORT` applies by default.
   */
  applyPort?: boolean;

  /**
   * Which value `ConfigService` serves when a variable is set both in the process environment (the
   * shell, the container, the CLI) and in a `.env` file.
   * - `'process'`: the process environment wins, as `process.env` itself keeps it.
   * - `'file'`: the `.env` files win.
   *
   * Unset, the order depends on the mode: with a `schema` the process environment wins; without one
   * the `.env` files win, and the plugin logs a warning naming the variables set in both with
   * different values. In 2.0 the default becomes `'process'` in both modes.
   *
   * It doesn't change `process.env`: `populateProcessEnv` never overwrites a variable already set.
   */
  envPrecedence?: 'process' | 'file';

  /**
   * Whether settings that don't match the schema stop the server (`ConfigValidationError`).
   * With `false`, the plugin logs a warning and serves the settings as read, without the schema's defaults.
   * @default true
   */
  strict?: boolean;

  /**
   * Base path for resolving .env and config files.
   * @default process.cwd()
   */
  basePath?: string;
}

/**
 * Input options (what users provide to init()).
 * All fields are optional since we have defaults.
 */
export type ConfigPluginOptionsInput<T extends object = Record<string, string>> = Partial<ConfigPluginOptions<T>>;

/**
 * Parsed and validated environment configuration.
 */
export interface ParsedEnvConfig {
  /** Raw environment variables (string values) */
  raw: Record<string, string>;
  /** Parsed values (if schema provided) */
  parsed?: Record<string, unknown>;
}
