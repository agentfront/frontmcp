import { getCwd, getEnv } from '@frontmcp/utils';

import {
  DynamicPlugin,
  FrontMcpLogger,
  Plugin,
  ProviderScope,
  type FrontMcpConfigType,
  type ProviderType,
} from '../../common';
import { FrontMcpConfig } from '../../front-mcp/front-mcp.tokens';
import { ConfigPluginConfigToken } from './config.symbols';
import type { ConfigPluginOptions, ConfigPluginOptionsInput } from './config.types';
import { loadConfig } from './providers/config-loader';
import { ConfigService } from './providers/config.service';
import {
  applyPortFromEnvFiles,
  loadEnvFiles,
  populateProcessEnv,
  portFromEnvFiles,
  processEnvEntries,
} from './providers/env-loader';

/**
 * Without `applyPort`, say once at startup when the .env files set a `PORT` the server does not listen on: it
 * read `PORT` for `http.port` before the files loaded. Names the variable and the option, never the value.
 */
function warnOfUnappliedPort(
  options: ConfigPluginOptions<object>,
  logger: FrontMcpLogger,
  serverConfig: FrontMcpConfigType | undefined,
): void {
  if (options.applyPort !== undefined || !options.loadEnv || !options.populateProcessEnv) return;
  // A PORT already in the environment wins over the files, with the option too
  if (getEnv('PORT') !== undefined) return;
  const filePort = portFromEnvFiles(options.basePath ?? getCwd(), options.envPath, options.localEnvPath);
  if (filePort === undefined) return;
  const servedPort = serverConfig?.http?.port ?? 3000;
  if (Number(filePort) === servedPort) return;
  logger.warn(
    "[config] PORT is set in a .env file but is not the server's port: FrontMCP reads PORT before ConfigPlugin " +
      'loads the file. Set ConfigPlugin.init({ applyPort: true }) to listen on it (an http.port in @FrontMcp ' +
      "still wins), or applyPort: false to keep this without the warning. In 2.0 the file's PORT applies by default.",
  );
}

/** The warning for variables whose `.env` value wins over the process environment's without a schema. */
function fileWinsWarning(keys: readonly string[]): string {
  return (
    `[config] ${keys.join(', ')} ${keys.length === 1 ? 'is' : 'are'} set both in the environment and in a .env file, ` +
    'with different values; without a schema ConfigPlugin serves the .env value. ' +
    "Set envPrecedence: 'file' to keep that, or 'process' to let the environment win, as it does with a schema. " +
    "The default becomes 'process' in 2.0."
  );
}

/**
 * ConfigPlugin - Environment variable management for FrontMCP.
 *
 * Provides typed access to configuration with convict-style nested path support.
 * Loads from .env files, YAML config files, and validates with Zod schemas.
 *
 * @example
 * ```typescript
 * // Basic usage (flat env vars)
 * @FrontMcp({
 *   plugins: [
 *     ConfigPlugin.init({
 *       envPath: '.env',
 *       localEnvPath: '.env.local',
 *     }),
 *   ],
 * })
 * class MyServer {}
 *
 * // With typed schema (convict-style)
 * import { z } from '@frontmcp/lazy-zod';
 *
 * const configSchema = z.object({
 *   database: z.object({
 *     url: z.string(),
 *     port: z.number().default(5432),
 *   }),
 *   debug: z.boolean().default(false),
 * });
 *
 * @FrontMcp({
 *   plugins: [
 *     ConfigPlugin.init({
 *       schema: configSchema,
 *       basePath: __dirname,
 *     }),
 *   ],
 * })
 * class ProductionServer {}
 *
 * // In a tool:
 * class MyTool extends ToolContext {
 *   async execute(input) {
 *     // Typed access with dot notation
 *     const dbUrl = this.config.getOrThrow('database.url');
 *     const port = this.config.get('database.port', 5432);
 *     const debug = this.config.get('debug');
 *   }
 * }
 * ```
 */
@Plugin({
  name: 'config',
  description: 'Environment variable management with typed access',
  providers: [],
  // No `contextExtensions`: `this.config` is a getter of `ExecutionContextBase` itself, and declaring
  // the extension only logged that the property already exists.
})
export default class ConfigPlugin<TConfig extends object = Record<string, string>> extends DynamicPlugin<
  ConfigPluginOptions<TConfig>,
  ConfigPluginOptionsInput<TConfig>
> {
  static defaultOptions: ConfigPluginOptions = {
    envPath: '.env',
    localEnvPath: '.env.local',
    configPath: 'config.yml',
    loadEnv: true,
    loadYaml: false,
    populateProcessEnv: true,
    strict: true,
  };

  options: ConfigPluginOptions<TConfig>;

  constructor(options: ConfigPluginOptionsInput<TConfig> = {}) {
    super();
    this.options = {
      ...ConfigPlugin.defaultOptions,
      ...options,
    } as ConfigPluginOptions<TConfig>;

    // The .env files load when the server starts, after FrontMCP has read PORT for `http.port`:
    // with `applyPort`, apply that one variable now, while the server's options are still being built.
    if (this.options.applyPort === true && this.options.loadEnv && this.options.populateProcessEnv) {
      applyPortFromEnvFiles(this.options.basePath ?? getCwd(), this.options.envPath, this.options.localEnvPath);
    }
  }

  /**
   * Dynamic providers based on plugin options.
   */
  static override dynamicProviders = <T extends object>(options: ConfigPluginOptionsInput<T>): ProviderType[] => {
    const providers: ProviderType[] = [];
    const config: ConfigPluginOptions<T> = {
      ...(ConfigPlugin.defaultOptions as ConfigPluginOptions<T>),
      ...options,
    };

    // ─────────────────────────────────────────────────────────────────────────
    // Config Options Provider
    // ─────────────────────────────────────────────────────────────────────────

    providers.push({
      name: 'config:options',
      provide: ConfigPluginConfigToken,
      useValue: config,
    });

    // ─────────────────────────────────────────────────────────────────────────
    // ConfigService Provider (GLOBAL scope - singleton)
    // ─────────────────────────────────────────────────────────────────────────

    providers.push({
      name: 'config:service',
      provide: ConfigService,
      scope: ProviderScope.GLOBAL,
      inject: () => [ConfigPluginConfigToken, FrontMcpLogger, FrontMcpConfig] as const,
      useFactory: async (
        pluginConfig: ConfigPluginOptions<T>,
        logger: FrontMcpLogger,
        serverConfig?: FrontMcpConfigType,
      ): Promise<ConfigService<T>> => {
        warnOfUnappliedPort(pluginConfig, logger, serverConfig);

        // If schema provided, use the new loader with nested path support
        if (pluginConfig.schema) {
          const loadedConfig = await loadConfig(pluginConfig.schema, {
            basePath: pluginConfig.basePath,
            envPath: pluginConfig.envPath,
            localEnvPath: pluginConfig.localEnvPath,
            configPath: pluginConfig.configPath,
            loadEnv: pluginConfig.loadEnv,
            loadYaml: pluginConfig.loadYaml,
            populateProcessEnv: pluginConfig.populateProcessEnv,
            envPrecedence: pluginConfig.envPrecedence,
            strict: pluginConfig.strict,
            onInvalid: (error) =>
              logger.warn(`[config] ${error.message}; strict is false, so the settings are used as read`),
          });
          return new ConfigService<T>(loadedConfig);
        }

        // Legacy mode: flat env vars without schema
        let env: Record<string, string> = {};

        if (pluginConfig.loadEnv) {
          const basePath = pluginConfig.basePath ?? getCwd();
          env = await loadEnvFiles(basePath, pluginConfig.envPath, pluginConfig.localEnvPath);
        }

        // Merge with existing process.env. The env files win here unless `envPrecedence` is 'process',
        // which is the order with a schema: 2.0 makes it the default, so say where the two orders differ.
        const processEnv = processEnvEntries();
        const merged = pluginConfig.envPrecedence === 'process' ? { ...env, ...processEnv } : { ...processEnv, ...env };
        if (pluginConfig.envPrecedence === undefined) {
          const differing = Object.keys(env).filter((key) => key in processEnv && processEnv[key] !== env[key]);
          if (differing.length > 0) logger.warn(fileWinsWarning(differing));
        }

        // Populate process.env if enabled
        if (pluginConfig.populateProcessEnv) {
          populateProcessEnv(env, false);
        }

        return new ConfigService<T>(merged as unknown as T);
      },
    });

    return providers;
  };
}
