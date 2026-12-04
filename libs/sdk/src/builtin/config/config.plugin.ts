import { getCwd } from '@frontmcp/utils';

import { DynamicPlugin, FrontMcpLogger, Plugin, ProviderScope, type ProviderType } from '../../common';
import { ConfigPluginConfigToken } from './config.symbols';
import type { ConfigPluginOptions, ConfigPluginOptionsInput } from './config.types';
import { loadConfig } from './providers/config-loader';
import { ConfigService } from './providers/config.service';
import { applyPortFromEnvFiles, loadEnvFiles, populateProcessEnv, processEnvEntries } from './providers/env-loader';

/** The entry of BREAKING_CHANGES.v2.md about the one port order that replaced `applyPort`. */
const PORT_ORDER_ENTRY =
  'https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md' +
  '#bc2-022-one-port-precedence-with-the-process-environment-first';

let warnedRemovedApplyPort = false;

/** Say once per process that `applyPort`, removed in 2.0, is ignored: a `.env` `PORT` always applies. */
function warnOfRemovedApplyPort(options: object): void {
  if (warnedRemovedApplyPort || !('applyPort' in options)) return;
  warnedRemovedApplyPort = true;
  console.warn(
    '[frontmcp] ConfigPlugin.init({ applyPort }) is no longer an option and is ignored: a PORT in a .env file ' +
      "applies unless the process environment has one, ahead of @FrontMcp's http.port. Remove applyPort. " +
      `See ${PORT_ORDER_ENTRY}`,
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

    // The .env files load when the server starts, after FrontMCP has read PORT for `http.port`: apply that one
    // variable now, while the server's options are still being built, so a `.env` `PORT` the process environment
    // does not have wins over `http.port` (BC2-022).
    warnOfRemovedApplyPort(options);
    if (this.options.loadEnv && this.options.populateProcessEnv) {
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
      inject: () => [ConfigPluginConfigToken, FrontMcpLogger] as const,
      useFactory: async (pluginConfig: ConfigPluginOptions<T>, logger: FrontMcpLogger): Promise<ConfigService<T>> => {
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

        // Merge with existing process.env: the process environment wins, as with a schema, unless
        // `envPrecedence` is 'file' (BC2-022)
        const processEnv = processEnvEntries();
        const merged = pluginConfig.envPrecedence === 'file' ? { ...processEnv, ...env } : { ...env, ...processEnv };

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
