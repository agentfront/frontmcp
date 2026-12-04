/**
 * Counters are shared by every copy of `@frontmcp/observability` in the process. An ES-module project
 * increments a counter on the package's ESM build, while the SDK `require()`s the CommonJS build to serve
 * `/metrics`: with a store per copy, the counter never reached the scrape.
 */
type Counters = typeof import('../telemetry/telemetry.counters');

/** A fresh copy of the counters module, as a second build of the package would load. */
function loadCopy(): Counters {
  let copy: Counters | undefined;
  jest.isolateModules(() => {
    copy = require('../telemetry/telemetry.counters') as Counters;
  });
  return copy as Counters;
}

describe('counters across copies of the package', () => {
  afterEach(() => {
    loadCopy().resetTelemetrySnapshotForTesting();
  });

  it('reports in one copy what another copy counted', () => {
    const projectCopy = loadCopy();
    const sdkCopy = loadCopy();
    expect(projectCopy).not.toBe(sdkCopy);

    projectCopy.createCounter('my_orders_total').inc(3, { status: 'ok' });

    expect(sdkCopy.getMetricSnapshot()).toEqual([{ name: 'my_orders_total', count: 3, attributes: { status: 'ok' } }]);
    expect(sdkCopy.getCounterTotal('my_orders_total')).toBe(3);
  });
});
