/**
 * setupOTel() — convenience function for configuring the OpenTelemetry SDK.
 *
 * This is a thin wrapper around @opentelemetry/sdk-node's NodeSDK.
 * Users can also configure OTel themselves — the ObservabilityPlugin
 * only needs @opentelemetry/api to read the global tracer.
 *
 * All SDK packages are peer dependencies and lazy-loaded.
 */

import * as otelApi from '@opentelemetry/api';
import type { SpanProcessor } from '@opentelemetry/sdk-trace';

import { isEdgeRuntime, registerOptionalModule, requireOptionalModule, runOutsideRequest } from '@frontmcp/utils';

import { exportAddress, mergeHeaders, type RequestLifetime } from '../otlp';
import type { OTelSetupOptions } from './otel.types';
import { RequestSpanProcessor } from './request-span-processor';
import { samplerFromEnv } from './sampler-from-env';

// The server requires it too, and `require()` finds nothing of a Worker's bundle
if (isEdgeRuntime()) registerOptionalModule('@opentelemetry/api', otelApi);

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
      traceExporter = new OTLPTraceExporter({ url: exportAddress(endpoint, '/v1/traces') });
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

/** `key=value` pairs, percent-encoded, as `OTEL_EXPORTER_OTLP_HEADERS` lists them. */
function headersFromEnv(variable: string): Record<string, string> {
  const headers: Array<Record<string, string>> = [];
  for (const pair of (process.env[variable] ?? '').split(',')) {
    const [name, ...value] = pair.split('=');
    // One header without a name would have every export refused
    if (name.trim() && value.length > 0) headers.push({ [name.trim()]: decoded(value.join('=').trim()) });
  }
  return mergeHeaders(...headers);
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Sends each request's spans when it ends, to the endpoint and with the headers the exporter for Node.js reads. */
function requestSpanProcessorFromEnv(request: RequestLifetime): SpanProcessor {
  const tracesEndpoint = process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'];
  const destination = tracesEndpoint
    ? { endpoint: tracesEndpoint, path: '', setting: 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT' }
    : {
        endpoint: process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] ?? '',
        path: '/v1/traces',
        setting: 'OTEL_EXPORTER_OTLP_ENDPOINT',
      };
  const headers = mergeHeaders(
    headersFromEnv('OTEL_EXPORTER_OTLP_HEADERS'),
    headersFromEnv('OTEL_EXPORTER_OTLP_TRACES_HEADERS'),
    { 'Content-Type': 'application/json' },
  );
  if (!/^https?:\/\//i.test(destination.endpoint)) {
    throw new Error(`${destination.setting} needs http:// or https:// before the collector's host.`);
  }
  const timeout = Number(process.env['OTEL_EXPORTER_OTLP_TRACES_TIMEOUT'] || process.env['OTEL_EXPORTER_OTLP_TIMEOUT']);
  const serviceName = process.env['OTEL_SERVICE_NAME'] || 'frontmcp-server';
  return new RequestSpanProcessor(
    { ...destination, headers, timeoutMs: timeout > 0 ? timeout : undefined },
    serviceName,
    request,
  );
}

/** `@opentelemetry/sdk-trace`, which the entry of a Worker hands over: `require()` finds nothing of its bundle. */
function requireSdkTrace(request: RequestLifetime | undefined): typeof import('@opentelemetry/sdk-trace') {
  try {
    return requireOptionalModule(SDK_TRACE_PACKAGE, () => require(SDK_TRACE_PACKAGE));
  } catch (error) {
    if (!request) throw error;
    throw new Error(
      `A Worker's entry has to import ${SDK_TRACE_PACKAGE} and call ` +
        `registerOptionalModule('${SDK_TRACE_PACKAGE}', sdkTrace).`,
      { cause: error },
    );
  }
}

/**
 * Register a global TracerProvider that sends each span, as it ends, to the OTLP/HTTP endpoint the standard
 * `OTEL_EXPORTER_OTLP_*` variables name (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, else `OTEL_EXPORTER_OTLP_ENDPOINT`
 * plus `/v1/traces`, with their headers and timeout), sampled as `OTEL_TRACES_SAMPLER` says. The server calls it at startup when one of them is set, unless
 * `observability.tracing.exportFromEnv` is false; for batching or other settings, use `setupOTel()` instead.
 *
 * On a Worker the server passes `request`: the spans of each request are sent together when it ends, without
 * `@opentelemetry/exporter-trace-otlp-http`.
 *
 * @throws when `@opentelemetry/sdk-trace` or, without `request`, `@opentelemetry/exporter-trace-otlp-http` is not
 * installed
 */
export function registerOtlpTracerProviderFromEnv(request?: RequestLifetime): void {
  const sdkTrace = requireSdkTrace(request);
  otelApi.trace.setGlobalTracerProvider(
    new sdkTrace.TracerProvider({
      sampler: samplerFromEnv(sdkTrace),
      spanProcessors: [request ? requestSpanProcessorFromEnv(request) : eachSpanProcessor(sdkTrace)],
    }),
  );
}

function eachSpanProcessor(sdkTrace: typeof import('@opentelemetry/sdk-trace')): SpanProcessor {
  // Loaded here, not at import: an optional peer. Its name goes through a constant so a bundler that bundles this
  // function (the server calls it at startup) leaves the require to run time instead of failing to resolve it.
  const { OTLPTraceExporter } = require(OTLP_TRACE_EXPORTER_PACKAGE) as {
    OTLPTraceExporter: new () => unknown;
  };
  const processor = new sdkTrace.SimpleSpanProcessor({ exporter: new OTLPTraceExporter() as never });
  const exportSpan = processor.onEnd.bind(processor);
  // Exports run outside the request of the span
  processor.onEnd = (span) => runOutsideRequest(() => exportSpan(span));
  return processor;
}
