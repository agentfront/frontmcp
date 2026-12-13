/**
 * setupOTel() — convenience function for configuring the OpenTelemetry SDK.
 *
 * This is a thin wrapper around @opentelemetry/sdk-node's NodeSDK.
 * Users can also configure OTel themselves — the ObservabilityPlugin
 * only needs @opentelemetry/api to read the global tracer.
 *
 * All SDK packages are peer dependencies and lazy-loaded.
 */

import type { OTelSetupOptions } from './otel.types';
import { samplerFromEnv } from './sampler-from-env';

/**
 * Initialize the OpenTelemetry SDK with common defaults.
 *
 * This function lazy-loads @opentelemetry/sdk-node and exporter packages
 * to avoid bundling them unless explicitly called.
 *
 * @param options - Setup options (serviceName, exporter, endpoint)
 * @returns Shutdown function to gracefully stop the SDK
 *
 * @example
 * ```typescript
 * const shutdown = setupOTel({
 *   serviceName: 'my-mcp-server',
 *   exporter: 'otlp',
 *   endpoint: 'http://localhost:4318',
 * });
 *
 * // On process exit:
 * await shutdown();
 * ```
 */
export function setupOTel(options?: OTelSetupOptions): () => Promise<void> {
  const serviceName = options?.serviceName ?? process.env['OTEL_SERVICE_NAME'] ?? 'frontmcp-server';

  const exporterType = options?.exporter ?? 'console';

  const endpoint = options?.endpoint ?? process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] ?? 'http://localhost:4318';

  let traceExporter: unknown;

  if (exporterType === 'otlp') {
    try {
      const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
      traceExporter = new OTLPTraceExporter({ url: `${endpoint}/v1/traces` });
    } catch {
      throw new Error(
        'setupOTel: @opentelemetry/exporter-trace-otlp-http is required for OTLP export. ' +
          'Install it with: npm install @opentelemetry/exporter-trace-otlp-http',
      );
    }
  } else if (exporterType === 'console') {
    const { ConsoleSpanExporter } = require('@opentelemetry/sdk-trace');
    traceExporter = new ConsoleSpanExporter();
  }

  try {
    const { NodeSDK } = require('@opentelemetry/sdk-node');
    const { resourceFromAttributes } = require('@opentelemetry/resources');
    const { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } = require('@opentelemetry/semantic-conventions');

    const resource = resourceFromAttributes({
      [ATTR_SERVICE_NAME]: serviceName,
      ...(options?.serviceVersion ? { [ATTR_SERVICE_VERSION]: options.serviceVersion } : {}),
    });

    const sdk = new NodeSDK({
      resource,
      traceExporter,
    });

    sdk.start();

    return async () => {
      await sdk.shutdown();
    };
  } catch {
    throw new Error(
      'setupOTel: @opentelemetry/sdk-node is required. ' +
        'Install it with: npm install @opentelemetry/sdk-node @opentelemetry/resources @opentelemetry/semantic-conventions',
    );
  }
}

/** Optional peers `registerOtlpTracerProviderFromEnv()` loads at run time. */
const OTLP_TRACE_EXPORTER_PACKAGE = '@opentelemetry/exporter-trace-otlp-http';
const SDK_TRACE_PACKAGE = '@opentelemetry/sdk-trace';

/**
 * Register a global TracerProvider that sends each span, as it ends, to the OTLP/HTTP endpoint the standard
 * `OTEL_EXPORTER_OTLP_*` variables name (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, else `OTEL_EXPORTER_OTLP_ENDPOINT`
 * plus `/v1/traces`, with their headers and timeout), sampled as `OTEL_TRACES_SAMPLER` says. The server calls it at startup when one of them is set, unless
 * `observability.tracing.exportFromEnv` is false; for batching or other settings, use `setupOTel()` instead.
 *
 * @throws when `@opentelemetry/exporter-trace-otlp-http` or `@opentelemetry/sdk-trace` is not installed
 */
export function registerOtlpTracerProviderFromEnv(): void {
  // Loaded here, not at import: both are optional peers. The names go through constants so a bundler that bundles
  // this function (the server calls it at startup) leaves the requires to run time instead of failing to resolve them.
  const { OTLPTraceExporter } = require(OTLP_TRACE_EXPORTER_PACKAGE) as {
    OTLPTraceExporter: new () => unknown;
  };
  const sdkTrace = require(SDK_TRACE_PACKAGE) as typeof import('@opentelemetry/sdk-trace');
  const { trace } = require('@opentelemetry/api') as typeof import('@opentelemetry/api');
  trace.setGlobalTracerProvider(
    new sdkTrace.TracerProvider({
      sampler: samplerFromEnv(sdkTrace),
      spanProcessors: [new sdkTrace.SimpleSpanProcessor({ exporter: new OTLPTraceExporter() as never })],
    }),
  );
}
