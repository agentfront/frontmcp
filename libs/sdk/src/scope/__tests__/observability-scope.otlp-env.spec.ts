/**
 * `OTEL_EXPORTER_OTLP_ENDPOINT` and `observability.tracing.exportFromEnv`. The variable alone exported nothing,
 * though startup said setting it was enough. With `exportFromEnv: true` it registers an OTLP exporter; unset,
 * 1.x keeps exporting nothing and warns once at startup that the variable is ignored.
 */
import 'reflect-metadata';

import { trace } from '@opentelemetry/api';
import { BasicTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';

import { observabilityPlugins } from '../observability-scope.helper';

const init = jest.fn();
const exporters: unknown[] = [];

/** Stands in for @frontmcp/observability's registration: a provider with an exporter of its own. */
function registerOtlpTracerProviderFromEnv(): void {
  const exporter = {
    export: (_spans: unknown, done: (result: { code: number }) => void) => done({ code: 0 }),
    shutdown: () => Promise.resolve(),
  };
  exporters.push(exporter);
  trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
}

jest.mock('../optional-dependency.util', () => ({
  requireOptionalModule: () => ({ ObservabilityPlugin: { init }, registerOtlpTracerProviderFromEnv }),
  probeOptionalDependency: () => ({ status: 'not-installed' }),
}));

const ENDPOINT = 'http://collector.internal:4318';

describe('observability tracing and OTEL_EXPORTER_OTLP_ENDPOINT', () => {
  const logger = { warn: jest.fn(), info: jest.fn(), verbose: jest.fn() };
  const savedEnv = { ...process.env };

  function start(tracing: unknown): void {
    observabilityPlugins({
      config: { tracing, logging: false } as never,
      logger: logger as never,
      globalProviders: { get: () => undefined } as never,
    });
  }

  beforeEach(() => {
    trace.disable();
    exporters.length = 0;
    logger.warn.mockReset();
    logger.info.mockReset();
    process.env['NODE_ENV'] = 'production';
    process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = ENDPOINT;
    delete process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'];
  });

  afterAll(() => {
    trace.disable();
    process.env = savedEnv;
  });

  it('by default exports nothing, and warns once that the variable is ignored and the default changes in 2.0', () => {
    start({});

    expect(exporters).toHaveLength(0);
    expect(trace.getTracer('probe').startSpan('probe').isRecording()).toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('tracing.exportFromEnv: true'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('In 2.0 the variable alone'));
  });

  it('with exportFromEnv: true, registers an OTLP exporter for the endpoint', () => {
    start({ exportFromEnv: true });

    expect(exporters).toHaveLength(1);
    expect(trace.getTracer('probe').startSpan('probe').isRecording()).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(`observability: exporting traces over OTLP to ${ENDPOINT}`);
  });

  it('with exportFromEnv: false, exports nothing and does not warn about the variable', () => {
    start({ exportFromEnv: false });

    expect(exporters).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('OTEL_EXPORTER_OTLP_ENDPOINT is set'));
  });

  it('without the variable, warns that no TracerProvider is configured, naming what to do', () => {
    delete process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];

    start({ exportFromEnv: true });

    expect(exporters).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no TracerProvider configured'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('exportFromEnv: true'));
  });
});
