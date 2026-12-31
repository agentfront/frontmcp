/** A browser or worker `#observability` resolves no package, so the missing-package check never reads `require`. */
import { MetricsObservabilityMissingError } from '../metrics.errors';
import { createProcessStatsCollectorIfEnabled, MetricsService } from '../metrics.service';

jest.mock('#observability', () => jest.requireActual('../../third-party/browser-observability'));

describe('MetricsService in a browser build without a registered @frontmcp/observability', () => {
  it('fails with what to install', () => {
    const service = new MetricsService({ enabled: true, auth: 'public', include: ['tools'] });

    expect(() => service.getMetrics()).toThrow(MetricsObservabilityMissingError);
    expect(() => createProcessStatsCollectorIfEnabled({ enabled: true })).toThrow(MetricsObservabilityMissingError);
  });

  it('fails the start also when the endpoint shows no process metrics', () => {
    expect(() => createProcessStatsCollectorIfEnabled({ enabled: true, include: ['tools'] })).toThrow(
      MetricsObservabilityMissingError,
    );
  });
});
