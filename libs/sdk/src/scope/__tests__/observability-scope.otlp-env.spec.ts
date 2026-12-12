/**
 * `OTEL_EXPORTER_OTLP_ENDPOINT` and `observability.tracing.exportFromEnv`. With no TracerProvider registered, the
 * variable alone registers an OTLP exporter (BC2-048); `exportFromEnv: false` exports nothing, as 1.x did.
 */
import 'reflect-metadata';

import { trace } from '@opentelemetry/api';
import { SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';

import type { ObservabilityOptionsInterface } from '../../common/types/options/observability';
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
  trace.setGlobalTracerProvider(
    new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: exporter })] }),
  );
}

jest.mock('../optional-dependency.util', () => ({
  requireOptionalModule: () => ({ ObservabilityPlugin: { init }, registerOtlpTracerProviderFromEnv }),
  probeOptionalDependency: () => ({ status: 'not-installed' }),
}));

const ENDPOINT = 'http://collector.internal:4318';

describe('observability tracing and OTEL_EXPORTER_OTLP_ENDPOINT', () => {
  const logger = { warn: jest.fn(), info: jest.fn(), verbose: jest.fn() };
  const savedEnv = { ...process.env };

  function start(tracing: ObservabilityOptionsInterface['tracing']): void {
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

  it('by default registers an OTLP exporter for the endpoint', () => {
    start({});

    expect(exporters).toHaveLength(1);
    expect(trace.getTracer('probe').startSpan('probe').isRecording()).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(`observability: exporting traces over OTLP to ${ENDPOINT}`);
  });

  it('with tracing: true, registers it too', () => {
    start(true);

    expect(exporters).toHaveLength(1);
  });

  it('with exportFromEnv: true, registers it too', () => {
    start({ exportFromEnv: true });

    expect(exporters).toHaveLength(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('with exportFromEnv: false, exports nothing and says so once', () => {
    start({ exportFromEnv: false });

    expect(exporters).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('leave observability.tracing.exportFromEnv unset'),
    );
  });

  it('without the variable, warns that no TracerProvider is configured, naming what to do', () => {
    delete process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];

    start({});

    expect(exporters).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no TracerProvider configured'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('set OTEL_EXPORTER_OTLP_ENDPOINT.'));
  });
});
