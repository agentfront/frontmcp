/**
 * `@opentelemetry/sdk-trace` is an optional peer: the package loads without it, and only
 * `createTestTracer()` needs it.
 */
import 'reflect-metadata';

function withoutSdkTrace<T>(load: () => T): T {
  let loaded: T | undefined;
  jest.isolateModules(() => {
    jest.doMock('@opentelemetry/sdk-trace', () => {
      throw new Error("Cannot find module '@opentelemetry/sdk-trace'");
    });
    loaded = load();
  });
  return loaded as T;
}

describe('without @opentelemetry/sdk-trace', () => {
  afterEach(() => {
    jest.dontMock('@opentelemetry/sdk-trace');
  });

  it('loads the package', () => {
    const observability = withoutSdkTrace(() => require('../index') as typeof import('../index'));

    expect(typeof observability.createCounter).toBe('function');
  });

  it('fails only when createTestTracer() needs it', () => {
    const testing = withoutSdkTrace(() => require('../testing') as typeof import('../testing'));

    expect(() => testing.createTestTracer()).toThrow("Cannot find module '@opentelemetry/sdk-trace'");
  });
});
