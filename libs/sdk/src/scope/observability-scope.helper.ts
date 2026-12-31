import {
  getRuntimeContext,
  isDevelopment,
  isEdgeRuntime,
  redactSecrets,
  requireOptionalModule,
  sha256Hex,
} from '@frontmcp/utils';

import { requireObservability, resolveObservability } from '#observability';

import { type FrontMcpLogger, type PluginType } from '../common';
import { type ObservabilityOptionsInput } from '../common/types/options/observability/schema';
import { FrontMcpContextStorage } from '../context';
import { keepRequestAlive } from '../context/frontmcp-context-storage';
import LoggerRegistry from '../logger/logger.registry';
import type ProviderRegistry from '../provider/provider.registry';
import { probeOptionalDependency } from './optional-dependency.util';
import { hasRegisteredTracerProvider, registerExportingTracerProvider, type SdkTrace } from './tracer-provider.utils';

export interface ObservabilityScopeOptions {
  config: Exclude<ObservabilityOptionsInput, false | undefined>;
  logger: FrontMcpLogger;
  globalProviders: ProviderRegistry;
  /** The config is the one `frontmcp dev` implies for dev events, not one the server set. */
  implied?: boolean;
}

/** The sink `observability.logging` writes to when it names none: NDJSON on stdout, or the console in a browser. */
function defaultLogSinks(): Array<{ type: string }> {
  return [{ type: getRuntimeContext().runtime === 'browser' ? 'console' : 'stdout' }];
}

/** `observability.tracing.exportFromEnv`, when the tracing options are an object that sets it to a boolean. */
function exportFromEnvOption(tracing: unknown): boolean | undefined {
  if (!tracing || typeof tracing !== 'object') return undefined;
  const value = (tracing as Record<string, unknown>)['exportFromEnv'];
  return typeof value === 'boolean' ? value : undefined;
}

/** The OTLP endpoint the standard OpenTelemetry variables name for traces, if any. */
function otlpEndpointFromEnv(): string | undefined {
  if (typeof process === 'undefined') return undefined;
  return process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'] || process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] || undefined;
}

/** The running request, for exports on a platform that stops a request's work once it is answered; else undefined. */
function requestLifetime(storage: FrontMcpContextStorage | undefined) {
  if (!isEdgeRuntime()) return undefined;
  return {
    current: () => {
      const context = storage?.getStore();
      return context?.bindingsOnly ? undefined : context;
    },
    keepAlive: keepRequestAlive,
  };
}

/**
 * Register, through `@frontmcp/observability`, a global provider that sends each span to the OTLP/HTTP endpoint
 * the standard `OTEL_EXPORTER_OTLP_*` variables name.
 */
function registerOtlpTracerProvider(
  observability: unknown,
  endpoint: string,
  logger: FrontMcpLogger,
  request: ReturnType<typeof requestLifetime>,
): void {
  const register = (observability as { registerOtlpTracerProviderFromEnv?: (lifetime: typeof request) => void })
    .registerOtlpTracerProviderFromEnv;
  if (typeof register !== 'function') {
    logger.warn(
      'observability: tracing.exportFromEnv needs a newer @frontmcp/observability, one that exports ' +
        'registerOtlpTracerProviderFromEnv(); no traces are exported. Update it to the version of @frontmcp/sdk.',
    );
    return;
  }
  try {
    register(request);
  } catch (e) {
    logger.warn(
      'observability: tracing.exportFromEnv is set, but the OTLP exporter could not be set up, so no traces are ' +
        (request
          ? "exported. The Worker's entry has to hand over @opentelemetry/sdk-trace, and the endpoint needs its scheme."
          : 'exported. It needs @opentelemetry/exporter-trace-otlp-http and @opentelemetry/sdk-trace installed.'),
      { error: redactSecrets(e instanceof Error ? e.message : String(e), [endpoint]) },
    );
    return;
  }
  logger.info(`observability: exporting traces over OTLP to ${shownAddress(endpoint)}`);
}

/** The scheme and host of an address: a key can be in every other part of it. */
function shownAddress(endpoint: string): string {
  const url = URL.canParse(endpoint) ? new URL(endpoint) : undefined;
  return url?.host ? `${url.protocol}//${url.host}` : 'the configured endpoint';
}

/** The ObservabilityPlugin `observability` asks for, wired to the SDK logger and tracing; none if it fails to load. */
export function observabilityPlugins({
  config: observabilityConfig,
  logger,
  globalProviders,
  implied = false,
}: ObservabilityScopeOptions): PluginType[] {
  const plugins: PluginType[] = [];
  let ObservabilityPluginModule: any;
  try {
    ObservabilityPluginModule = requireObservability();
  } catch (err) {
    // Don't blindly report "not installed" — `require()` also throws when the
    // package resolves but fails to load (export-condition / transpile / peer
    // mismatch, e.g. tsx + yarn resolving the source entry). Re-probe with the
    // runtime resolver so the warning matches reality and is debuggable (#453).
    const probe = probeOptionalDependency('@frontmcp/observability', err, resolveObservability);
    if (probe.status === 'not-installed' && implied) {
      logger.info(
        'frontmcp dev writes call timings, failures and stalls to its events file with @frontmcp/observability; ' +
          'install it to get them: npm install @frontmcp/observability',
      );
    } else if (probe.status === 'not-installed') {
      logger.warn(
        'observability config is set but @frontmcp/observability is not installed. ' +
          'Install it with: npm install @frontmcp/observability',
      );
    } else {
      logger.warn(
        'observability config is set and @frontmcp/observability resolved but failed to load — ' +
          'telemetry is disabled. Reinstalling will not help: this is usually an export-condition or ' +
          'transpile mismatch (e.g. a dev runtime resolving the package source instead of its built ' +
          'entry) or a failing transitive peer dependency. Inspect the resolved path and error below.',
        { resolvedPath: probe.resolvedPath, error: probe.error },
      );
    }
  }
  if (ObservabilityPluginModule)
    try {
      const { ObservabilityPlugin } = ObservabilityPluginModule;
      const pluginOptions = observabilityConfig === true ? {} : observabilityConfig;
      plugins.push(ObservabilityPlugin.init(pluginOptions));
      logger.verbose('observability: auto-loaded ObservabilityPlugin from config');

      // Wire StructuredLogTransport into the SDK logger pipeline so that
      // every logger.info() call flows through it with trace correlation.
      let contextStorage: FrontMcpContextStorage | undefined;
      try {
        contextStorage = globalProviders.get(FrontMcpContextStorage);
      } catch {
        /* not available */
      }
      const request = requestLifetime(contextStorage);
      const loggingEnabled = pluginOptions.logging !== false;
      if (loggingEnabled) {
        try {
          const { StructuredLogTransport, createSinks } = ObservabilityPluginModule;
          let loggerRegistry: any;
          try {
            loggerRegistry = globalProviders.get(LoggerRegistry);
          } catch {
            /* not available */
          }
          if (
            loggerRegistry &&
            typeof loggerRegistry.addTransport === 'function' &&
            !loggerRegistry._hasStructuredTransport
          ) {
            const rawLogging = pluginOptions.logging;
            const loggingOpts: Record<string, unknown> =
              rawLogging === true ? {} : typeof rawLogging === 'object' ? rawLogging : {};
            // Without `logging`, the transport only feeds request logs; `logging` without `sinks` writes NDJSON
            const sinkConfigs = loggingOpts['sinks'] ?? (rawLogging === undefined ? [] : defaultLogSinks());
            const sinks = createSinks(sinkConfigs, request);
            const contextAccessor = contextStorage
              ? () => {
                  const ctx = contextStorage.getStore();
                  if (!ctx || ctx.bindingsOnly) return undefined;
                  return {
                    requestId: ctx.requestId,
                    traceContext: ctx.traceContext,
                    sessionIdHash: sha256Hex(ctx.sessionId).slice(0, 12),
                    scopeId: ctx.scopeId,
                    flowName: ctx.flow?.name,
                    elapsed: ctx.elapsed(),
                  };
                }
              : undefined;

            const transport = new StructuredLogTransport(
              sinks,
              {
                redactFields: loggingOpts['redactFields'] as string[] | undefined,
                includeStacks: loggingOpts['includeStacks'] as boolean | undefined,
                staticFields: loggingOpts['staticFields'] as Record<string, unknown> | undefined,
              },
              contextAccessor,
            );

            // Each entry logged during a request joins that request's log (`observability.requestLogs`)
            transport.onEntry = (entry: unknown) => {
              const requestLog = contextStorage
                ?.getStore()
                ?.get(Symbol.for('frontmcp:observability:request-log-collector'));
              (requestLog as { addEntry?: (logged: unknown) => void } | undefined)?.addEntry?.(entry);
            };
            // An earlier @frontmcp/observability has no close()
            loggerRegistry.addTransport(transport, async () => transport.close?.());
            loggerRegistry._hasStructuredTransport = true;
            logger.verbose('observability: wired StructuredLogTransport into SDK logger');
          }
        } catch (e) {
          logger.warn('observability: failed to wire structured logging', {
            error: e instanceof Error ? e.message : 'Unknown error',
          });
        }
      }

      // Auto-configure tracing exporter if none is set
      if (pluginOptions.tracing !== false) {
        try {
          const otelApi = requireOptionalModule('@opentelemetry/api', () => require('@opentelemetry/api'));
          if (!hasRegisteredTracerProvider(otelApi)) {
            // The OTLP variables alone turn the export on unless `exportFromEnv` is false (BC2-048)
            const exportFromEnv = exportFromEnvOption(pluginOptions.tracing) ?? true;
            const otlpEndpoint = otlpEndpointFromEnv();
            if (otlpEndpoint && exportFromEnv) {
              registerOtlpTracerProvider(ObservabilityPluginModule, otlpEndpoint, logger, request);
            } else {
              if (isDevelopment()) {
                const sdkTrace = requireOptionalModule<SdkTrace & { ConsoleSpanExporter: new () => unknown }>(
                  '@opentelemetry/sdk-trace',
                  () => require('@opentelemetry/sdk-trace'),
                );
                const { PrettySpanExporter, samplerFromEnv } = ObservabilityPluginModule;
                const exporter = PrettySpanExporter ? new PrettySpanExporter() : new sdkTrace.ConsoleSpanExporter();
                // `@opentelemetry/sdk-trace` 3 reads no environment: the provider takes OTEL_TRACES_SAMPLER from here
                const sampler = typeof samplerFromEnv === 'function' ? samplerFromEnv(sdkTrace) : undefined;
                registerExportingTracerProvider(otelApi, sdkTrace, exporter, sampler);
                logger.info('observability: auto-configured tracing (development mode)');
              } else {
                logger.warn(
                  'observability: tracing enabled but no TracerProvider configured. Call setupOTel() before ' +
                    'server start, or set OTEL_EXPORTER_OTLP_ENDPOINT' +
                    (exportFromEnv ? '.' : ' and leave observability.tracing.exportFromEnv unset.'),
                );
              }
            }
          }
        } catch (e) {
          logger.warn('observability: could not set up development tracing; spans are not recorded', {
            error: e instanceof Error ? e.message : 'Unknown error',
          });
        }
      }
    } catch (e) {
      // Options @frontmcp/observability refuses fail the boot, as an invalid config does.
      if ((e as { code?: unknown } | undefined)?.code === 'OBSERVABILITY_CONFIGURATION') throw e;
      logger.warn('observability: plugin initialization failed', {
        error: e instanceof Error ? e.message : 'Unknown error',
      });
    }
  return plugins;
}
