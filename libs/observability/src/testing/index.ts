/**
 * Testing utilities for @frontmcp/observability.
 *
 * Provides helpers to set up OTel tracing in tests and assert
 * on exported spans without boilerplate.
 *
 * @example
 * ```typescript
 * import { createTestTracer, getFinishedSpans, assertSpanExists } from '@frontmcp/observability/testing';
 *
 * describe('my tool', () => {
 *   // Registered as the global TracerProvider, so FrontMCP's own spans (tool, flow, HTTP) land in `exporter`
 *   const { exporter, cleanup } = createTestTracer();
 *
 *   afterEach(() => {
 *     exporter.reset();
 *   });
 *
 *   afterAll(async () => {
 *     await cleanup();
 *   });
 *
 *   it('should create a span', async () => {
 *     // ... invoke tool ...
 *     const spans = getFinishedSpans(exporter);
 *     assertSpanExists(spans, 'tool get_weather');
 *   });
 * });
 * ```
 */

import { ProxyTracerProvider, trace, type Tracer } from '@opentelemetry/api';
import type * as SdkTraceBase from '@opentelemetry/sdk-trace-base';
import type { BasicTracerProvider, InMemorySpanExporter, ReadableSpan } from '@opentelemetry/sdk-trace-base';

/**
 * Result from createTestTracer().
 */
export interface TestTracer {
  /** OTel Tracer instance (from the test provider, not global) */
  tracer: Tracer;

  /** In-memory span exporter — call .getFinishedSpans() to inspect */
  exporter: InMemorySpanExporter;

  /** The test TracerProvider */
  provider: BasicTracerProvider;

  /** Cleanup function — call in afterAll/afterEach to shutdown the provider (and unregister it, if it was registered) */
  cleanup: () => Promise<void>;
}

/** The provider the last `createTestTracer()` registered globally, until its `cleanup()`. */
let registeredTestProvider: BasicTracerProvider | undefined;

/** Whether a provider other than a test tracer's is registered: the global one has a delegate once registered. */
function otherProviderRegistered(): boolean {
  if (registeredTestProvider) return false;
  const global = trace.getTracerProvider();
  return !(global instanceof ProxyTracerProvider) || global.getDelegateTracer('frontmcp') !== undefined;
}

/**
 * Create a test tracer with an in-memory span exporter.
 *
 * The provider is registered as the global TracerProvider, so the spans FrontMCP records (`tool <name>`,
 * the flow and HTTP spans) reach `exporter` as well as those of `tracer`. A later `createTestTracer()`
 * takes over the registration, and `cleanup()` removes it. A provider the test registered itself is left
 * in place: then only `tracer`'s spans reach `exporter`.
 *
 * @param name - Tracer name (default: 'test')
 */
export function createTestTracer(name = 'test'): TestTracer {
  // Loaded here, not at import: `@opentelemetry/sdk-trace-base` is an optional peer.
  const sdkTraceBase = require('@opentelemetry/sdk-trace-base') as typeof SdkTraceBase;
  const exporter = new sdkTraceBase.InMemorySpanExporter();
  const provider = new sdkTraceBase.BasicTracerProvider({
    spanProcessors: [new sdkTraceBase.SimpleSpanProcessor(exporter)],
  });
  const tracer = provider.getTracer(name);

  if (!otherProviderRegistered()) {
    // The OTel API registers a global provider only once until `disable()`
    if (registeredTestProvider) trace.disable();
    trace.setGlobalTracerProvider(provider);
    registeredTestProvider = provider;
  }

  return {
    tracer,
    exporter,
    provider,
    cleanup: async () => {
      if (registeredTestProvider === provider) {
        trace.disable();
        registeredTestProvider = undefined;
      }
      exporter.reset();
      await provider.forceFlush();
      await provider.shutdown();
    },
  };
}

/**
 * Get finished spans from an exporter.
 */
export function getFinishedSpans(exporter: InMemorySpanExporter): ReadableSpan[] {
  return exporter.getFinishedSpans();
}

/**
 * Assert that a span with the given name exists.
 *
 * @returns The matching span
 * @throws If no span with the name is found
 */
export function assertSpanExists(spans: ReadableSpan[], name: string): ReadableSpan {
  const match = spans.find((s) => s.name === name);
  if (!match) {
    const names = spans.map((s) => s.name).join(', ');
    throw new Error(`Expected span "${name}" but found: [${names}]`);
  }
  return match;
}

/**
 * Assert that a span has a specific attribute value.
 */
export function assertSpanAttribute(span: ReadableSpan, key: string, value: string | number | boolean): void {
  const actual = span.attributes[key];
  if (actual !== value) {
    throw new Error(
      `Expected span "${span.name}" attribute "${key}" to be ${JSON.stringify(value)} but got ${JSON.stringify(actual)}`,
    );
  }
}

/**
 * Find a span by name.
 */
export function findSpan(spans: ReadableSpan[], name: string): ReadableSpan | undefined {
  return spans.find((s) => s.name === name);
}

/**
 * Find all spans with a specific attribute value.
 */
export function findSpansByAttribute(
  spans: ReadableSpan[],
  key: string,
  value: string | number | boolean,
): ReadableSpan[] {
  return spans.filter((s) => s.attributes[key] === value);
}
