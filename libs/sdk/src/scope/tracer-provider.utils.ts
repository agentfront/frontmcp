interface OtelTraceApi {
  trace: { getTracerProvider(): unknown; setGlobalTracerProvider(provider: unknown): boolean };
  ProxyTracerProvider: abstract new (...args: never[]) => { getDelegateTracer(name: string): unknown };
}

/**
 * Whether a TracerProvider is registered. The global provider is always a `ProxyTracerProvider`,
 * registered or not; it has a delegate tracer once `register()` / `setGlobalTracerProvider()` ran.
 */
export function hasRegisteredTracerProvider({ trace, ProxyTracerProvider }: OtelTraceApi): boolean {
  const provider = trace.getTracerProvider();
  return !(provider instanceof ProxyTracerProvider) || provider.getDelegateTracer('frontmcp') !== undefined;
}

/** What the server uses of `@opentelemetry/sdk-trace`, an optional peer whose own types ask for more than it passes. */
export interface SdkTrace {
  TracerProvider: new (config: { sampler?: unknown; spanProcessors: unknown[] }) => unknown;
  SimpleSpanProcessor: new (options: { exporter: unknown }) => unknown;
}

/**
 * Registers a global provider that hands every span `sampler` keeps to `exporter` as it ends (the provider's default
 * sampler without one). `@opentelemetry/sdk-trace` takes span processors only through the constructor: its providers
 * have no `addSpanProcessor()` or `register()`.
 */
export function registerExportingTracerProvider(
  api: OtelTraceApi,
  sdk: SdkTrace,
  exporter: unknown,
  sampler?: unknown,
): void {
  api.trace.setGlobalTracerProvider(
    new sdk.TracerProvider({ sampler, spanProcessors: [new sdk.SimpleSpanProcessor({ exporter })] }),
  );
}
