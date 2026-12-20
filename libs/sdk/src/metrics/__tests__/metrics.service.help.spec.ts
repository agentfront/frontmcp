/**
 * `/metrics` prints a counter's description as its `# HELP` line, `metrics.enabled` without
 * `@frontmcp/observability` says what to install, and the service and routes are exported from the SDK.
 */
import { createCounter, resetTelemetrySnapshotForTesting } from '@frontmcp/observability';

import * as sdk from '../../index';
import { MetricsObservabilityMissingError } from '../metrics.errors';
import { MetricsService } from '../metrics.service';

describe('MetricsService counter help', () => {
  afterEach(() => {
    resetTelemetrySnapshotForTesting();
  });

  it('prints the description a counter was created with as its # HELP line', () => {
    createCounter('desk_orders_placed_total', 'Orders placed at the help desk').inc(3);
    createCounter('desk_orders_refunded_total').inc();

    const { body } = new MetricsService({ enabled: true, auth: 'public', include: ['tools'] }).getMetrics();
    const all = new MetricsService({ enabled: true, auth: 'public' }).getMetrics().body;

    expect(body).toBe('');
    expect(all).toContain(
      '# HELP desk_orders_placed_total Orders placed at the help desk\n# TYPE desk_orders_placed_total counter\ndesk_orders_placed_total 3',
    );
    expect(all).not.toContain('# HELP desk_orders_refunded_total');
    expect(all).toContain('# TYPE desk_orders_refunded_total counter\ndesk_orders_refunded_total 1');
  });
});

describe('MetricsService without @frontmcp/observability', () => {
  it('fails with what to install, not a bare "Cannot find module"', () => {
    jest.isolateModules(() => {
      jest.doMock('../../scope/optional-dependency.util', () => ({
        requireOptionalModule: () => {
          throw new Error("Cannot find module '@frontmcp/observability'");
        },
        probeOptionalDependency: () => ({ status: 'not-installed', error: 'Cannot find module' }),
      }));
      const isolated = require('../metrics.service') as typeof import('../metrics.service');
      const errors = require('../metrics.errors') as typeof import('../metrics.errors');

      const service = new isolated.MetricsService({ enabled: true, auth: 'public', include: ['tools'] });

      expect(() => service.getMetrics()).toThrow(errors.MetricsObservabilityMissingError);
      expect(() => service.getMetrics()).toThrow('npm install @frontmcp/observability');
    });
    jest.dontMock('../../scope/optional-dependency.util');
  });
});

describe('@frontmcp/sdk metrics exports', () => {
  it('exports the service, its routes and its errors', () => {
    expect(sdk.MetricsService).toBe(MetricsService);
    expect(typeof sdk.registerMetricsRoutes).toBe('function');
    expect(sdk.MetricsObservabilityMissingError).toBe(MetricsObservabilityMissingError);
    expect(typeof sdk.MetricsPathConflictError).toBe('function');
    expect(typeof sdk.MetricsTokenNotConfiguredError).toBe('function');
  });
});
