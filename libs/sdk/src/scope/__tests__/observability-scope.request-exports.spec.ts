/**
 * What `observability` hands to @frontmcp/observability for its exports: the running request on a Worker, which sends
 * its own records, and nothing on Node. The start goes on without `@opentelemetry/api`, and prints no credential.
 */
import 'reflect-metadata';

import { trace } from '@opentelemetry/api';

import { FrontMcpContextStorage, type FrontMcpContext } from '../../context';
import LoggerRegistry from '../../logger/logger.registry';
import { observabilityPlugins } from '../observability-scope.helper';

interface RequestLifetime {
  current(): object | undefined;
  keepAlive(work: Promise<unknown>): void;
}

const init = jest.fn(() => ({ name: 'observability' }));
const createSinks = jest.fn((_configs: unknown, _request?: RequestLifetime) => []);
const registerOtlpTracerProviderFromEnv = jest.fn((_request?: RequestLifetime) => undefined);
let isWorker = false;
let isApiMissing = false;

jest.mock('#observability', () => ({
  requireObservability: () => ({
    ObservabilityPlugin: { init },
    StructuredLogTransport: class {},
    createSinks,
    registerOtlpTracerProviderFromEnv,
  }),
}));

jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  isEdgeRuntime: () => isWorker,
  requireOptionalModule: (moduleName: string, load: () => unknown) => {
    if (isApiMissing) throw new Error(`No such module "${moduleName}".`);
    return load();
  },
}));

describe('observability exports of a request', () => {
  const logger = { warn: jest.fn(), info: jest.fn(), verbose: jest.fn() };
  const storage = new FrontMcpContextStorage();
  const savedEnv = { ...process.env };

  function start() {
    const loggerRegistry = { addTransport: jest.fn() };
    return observabilityPlugins({
      config: { tracing: true, logging: { sinks: [{ type: 'otlp' }] } } as never,
      logger: logger as never,
      globalProviders: { get: (token: unknown) => (token === LoggerRegistry ? loggerRegistry : storage) } as never,
    });
  }

  beforeEach(() => {
    trace.disable();
    jest.clearAllMocks();
    isWorker = false;
    isApiMissing = false;
    process.env['NODE_ENV'] = 'production';
    process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = 'https://ops:pa55word@collector.internal/otlp?key=k-123456';
    delete process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'];
  });

  afterAll(() => {
    process.env = savedEnv;
  });

  it('on a Worker, hands the running request to the log sinks and to the span export', async () => {
    isWorker = true;
    start();

    const [, request] = createSinks.mock.calls[0];
    expect(registerOtlpTracerProviderFromEnv).toHaveBeenCalledWith(request);
    expect(request?.current()).toBeUndefined();
    await storage.run({ sessionId: 's', scopeId: 'root', platformEnv: {} }, async () => {
      const context = storage.getStoreOrThrow();
      expect(request?.current()).toBe(context);
      const shared = context.forSharedWork() as FrontMcpContext;
      expect(shared.bindingsOnly).toBe(true);
      await storage.runWithContext(shared, async () => expect(request?.current()).toBeUndefined());
    });
  });

  it('on Node, hands over no request', () => {
    start();

    expect(createSinks).toHaveBeenCalledWith([{ type: 'otlp' }], undefined);
    expect(registerOtlpTracerProviderFromEnv).toHaveBeenCalledWith(undefined);
  });

  it('logs the scheme and host of the endpoint alone', () => {
    start();

    expect(logger.info).toHaveBeenCalledWith('observability: exporting traces over OTLP to https://collector.internal');
  });

  it.each(['127.0.0.1:4318', 'localhost:4318', 'https://ops:pa55word@:collector'])(
    'registers the exporter for the endpoint %s too, and logs none of it',
    (endpoint) => {
      process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = endpoint;

      start();

      expect(registerOtlpTracerProviderFromEnv).toHaveBeenCalledTimes(1);
      expect(logger.info).toHaveBeenCalledWith('observability: exporting traces over OTLP to the configured endpoint');
    },
  );

  it('logs why the exporter could not be set up, without the endpoint', () => {
    const endpoint = process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];
    registerOtlpTracerProviderFromEnv.mockImplementationOnce(() => {
      throw new Error(`Could not parse '${endpoint}'`);
    });

    start();

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no traces are exported'), {
      error: "Could not parse '[REDACTED]'",
    });
    expect(logger.info).not.toHaveBeenCalled();
  });

  it.each([
    [true, "Worker's entry has to hand over @opentelemetry/sdk-trace", false],
    [false, '@opentelemetry/exporter-trace-otlp-http and @opentelemetry/sdk-trace installed', true],
  ])('on a Worker: %s, says what the export needs there', (onWorker, needed, namesNodeExporter) => {
    isWorker = onWorker;
    registerOtlpTracerProviderFromEnv.mockImplementationOnce(() => {
      throw new Error('no trace SDK');
    });

    start();

    const warnings = logger.warn.mock.calls.map(([message]) => String(message)).join();
    expect(warnings).toContain(needed);
    expect(warnings.includes('exporter-trace-otlp-http')).toBe(namesNodeExporter);
  });

  it.each([false, true])('starts with the plugin and without traces when @opentelemetry/api is missing', (onWorker) => {
    isWorker = onWorker;
    isApiMissing = true;

    expect(start()).toHaveLength(1);
    expect(registerOtlpTracerProviderFromEnv).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('spans are not recorded'), expect.anything());
  });
});
