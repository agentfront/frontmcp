import { metricsOptionsSchema } from '../../common/types/options/metrics';
import { EVENT_COUNTERS } from '../../event/delivery/event-metrics';
import { MetricsAuthRequiredError, MetricsPathConflictError, MetricsTokenNotConfiguredError } from '../metrics.errors';
import { createProcessStatsCollectorIfEnabled, MetricsService } from '../metrics.service';

describe('MetricsService (issue #397)', () => {
  describe('path-conflict guard', () => {
    it.each(['/mcp', '/sse', '/messages', '/mcp/streamable'])(
      'throws MetricsPathConflictError when path is %s',
      (path) => {
        expect(() => new MetricsService({ enabled: true, auth: 'public', path })).toThrow(MetricsPathConflictError);
      },
    );

    it('accepts non-MCP paths', () => {
      expect(() => new MetricsService({ enabled: true, auth: 'public', path: '/metrics' })).not.toThrow();
      expect(() => new MetricsService({ enabled: true, auth: 'public', path: '/internal/metrics' })).not.toThrow();
    });
  });

  describe('token auth', () => {
    const origEnv = { ...process.env };
    afterEach(() => {
      process.env = { ...origEnv };
    });

    it('refuses to start without metrics.auth, naming the option and its values', () => {
      process.env['FRONTMCP_METRICS_TOKEN'] = 'sekret';
      const config = metricsOptionsSchema.parse({ enabled: true });
      expect(() => new MetricsService(config)).toThrow(MetricsAuthRequiredError);
      expect(() => new MetricsService(config)).toThrow(/metrics\.auth is not set.*"token".*"public"/);
    });

    it("throws MetricsTokenNotConfiguredError when auth='token' and env var is unset or blank", () => {
      delete process.env['FRONTMCP_METRICS_TOKEN'];
      expect(() => new MetricsService({ enabled: true, auth: 'token' })).toThrow(MetricsTokenNotConfiguredError);
      process.env['FRONTMCP_METRICS_TOKEN'] = '   ';
      expect(() => new MetricsService({ enabled: true, auth: 'token' })).toThrow(MetricsTokenNotConfiguredError);
    });

    it('throws with the configured tokenEnv name when that env var is unset', () => {
      delete process.env['CUSTOM_TOKEN_ENV'];
      try {
        new MetricsService({ enabled: true, auth: 'token', tokenEnv: 'CUSTOM_TOKEN_ENV' });
        fail('expected throw');
      } catch (err) {
        expect(err).toBeInstanceOf(MetricsTokenNotConfiguredError);
        expect((err as MetricsTokenNotConfiguredError).tokenEnv).toBe('CUSTOM_TOKEN_ENV');
      }
    });

    it("succeeds when auth='token' env var is set", () => {
      process.env['FRONTMCP_METRICS_TOKEN'] = 'sekret';
      expect(() => new MetricsService({ enabled: true, auth: 'token' })).not.toThrow();
    });

    it('accepts an inline { token } literal without consulting env', () => {
      delete process.env['FRONTMCP_METRICS_TOKEN'];
      expect(() => new MetricsService({ enabled: true, auth: { token: 'inline-secret' } })).not.toThrow();
    });
  });

  describe('authorize()', () => {
    it("returns 200 for any header when auth='public'", () => {
      const service = new MetricsService({ enabled: true, auth: 'public' });
      expect(service.authorize(undefined)).toBe(200);
      expect(service.authorize('Bearer anything')).toBe(200);
    });

    it("returns 401 when auth='token' and no Authorization header is sent", () => {
      process.env['FRONTMCP_METRICS_TOKEN'] = 'sekret';
      const service = new MetricsService({ enabled: true, auth: 'token' });
      expect(service.authorize(undefined)).toBe(401);
      expect(service.authorize('NotABearer foo')).toBe(401);
    });

    it("returns 200 when the bearer token matches, 403 when it doesn't", () => {
      process.env['FRONTMCP_METRICS_TOKEN'] = 'sekret';
      const service = new MetricsService({ enabled: true, auth: 'token' });
      expect(service.authorize('Bearer sekret')).toBe(200);
      expect(service.authorize('Bearer wrong')).toBe(403);
    });

    it('accepts the inline { token } form for the same matching/mismatching behaviour', () => {
      const service = new MetricsService({ enabled: true, auth: { token: 'inline' } });
      expect(service.authorize('Bearer inline')).toBe(200);
      expect(service.authorize('Bearer other')).toBe(403);
    });

    it('reads the token case-insensitively after spaces or tabs, and answers 401 without one', () => {
      const service = new MetricsService({ enabled: true, auth: { token: 'inline' } });
      expect(service.authorize('bearer inline')).toBe(200);
      expect(service.authorize('Bearer \t inline')).toBe(200);
      expect(service.authorize('Bearer')).toBe(401);
      expect(service.authorize('Bearerinline')).toBe(401);
      expect(service.authorize('Bearer \t ')).toBe(401);
    });

    it('answers a header of 200,000 tabs and a newline in linear time', () => {
      const service = new MetricsService({ enabled: true, auth: { token: 'inline' } });
      const started = performance.now();
      expect(service.authorize(`Bearer${'\t'.repeat(200_000)}\n`)).toBe(401);
      expect(performance.now() - started).toBeLessThan(50);
    });
  });

  describe('getMetrics() with injected snapshotSource', () => {
    it('renders Prometheus format by default with the canonical Content-Type', () => {
      const service = new MetricsService({ enabled: true, auth: 'public' }, undefined, {
        snapshotSource: () => [{ name: 'tool_calls_total', count: 7, attributes: { tool: 'echo' } }],
      });
      const result = service.getMetrics();
      expect(result.contentType).toBe('text/plain; version=0.0.4; charset=utf-8');
      expect(result.body).toContain('# TYPE tool_calls_total counter');
      expect(result.body).toContain('tool_calls_total{tool="echo"} 7');
    });

    it("renders JSON when format='json'", () => {
      const service = new MetricsService({ enabled: true, auth: 'public', format: 'json' }, undefined, {
        snapshotSource: () => [{ name: 'tool_calls_total', count: 1, attributes: {} }],
      });
      const result = service.getMetrics();
      expect(result.contentType).toBe('application/json');
      const parsed = JSON.parse(result.body) as { counters: Array<{ name: string; count: number }> };
      expect(parsed.counters).toEqual([{ name: 'tool_calls_total', count: 1, attributes: {} }]);
    });

    it('applies include[] filter to counters (skills only)', () => {
      const service = new MetricsService({ enabled: true, auth: 'public', include: ['skills'] }, undefined, {
        snapshotSource: () => [
          { name: 'frontmcp_skills_bundle_pulls_total', count: 1, attributes: {} },
          { name: 'frontmcp_tool_calls_total', count: 1, attributes: {} },
          { name: 'frontmcp_http_requests_total', count: 1, attributes: {} },
        ],
      });
      const body = service.getMetrics().body;
      expect(body).toContain('frontmcp_skills_bundle_pulls_total 1');
      expect(body).not.toContain('frontmcp_tool_calls_total');
      expect(body).not.toContain('frontmcp_http_requests_total');
    });

    it("drops gauges entirely when include[] does not contain 'process'", () => {
      const service = new MetricsService(
        { enabled: true, auth: 'public', include: ['skills'] },
        {
          collect: () => [{ name: 'frontmcp_process_uptime_seconds', value: 10 }],
          close: () => undefined,
        } as unknown as ConstructorParameters<typeof MetricsService>[1],
        { snapshotSource: () => [] },
      );
      const body = service.getMetrics().body;
      expect(body).not.toContain('frontmcp_process_uptime_seconds');
    });

    it("keeps process gauges when include[] contains 'process'", () => {
      const service = new MetricsService(
        { enabled: true, auth: 'public', include: ['process'] },
        {
          collect: () => [{ name: 'frontmcp_process_uptime_seconds', value: 99 }],
          close: () => undefined,
        } as unknown as ConstructorParameters<typeof MetricsService>[1],
        { snapshotSource: () => [] },
      );
      const body = service.getMetrics().body;
      expect(body).toContain('frontmcp_process_uptime_seconds 99');
    });

    it("serves the event-loop stall counter under the 'process' category", () => {
      const stall = { name: 'frontmcp_event_loop_stall_seconds_total', count: 0.6, attributes: {} };
      const kept = new MetricsService({ enabled: true, auth: 'public', include: ['process'] }, undefined, {
        snapshotSource: () => [stall],
      });
      const dropped = new MetricsService({ enabled: true, auth: 'public', include: ['tools'] }, undefined, {
        snapshotSource: () => [stall],
      });

      expect(kept.getMetrics().body).toContain('frontmcp_event_loop_stall_seconds_total 0.6');
      expect(dropped.getMetrics().body).not.toContain('frontmcp_event_loop_stall_seconds_total');
    });

    it("serves every event counter under the 'events' category", () => {
      const eventCounters = Object.values(EVENT_COUNTERS).map((name) => ({ name, count: 2, attributes: {} }));
      const include = metricsOptionsSchema.parse({ enabled: true, include: ['events'] }).include;
      const kept = new MetricsService({ enabled: true, auth: 'public', include }, undefined, {
        snapshotSource: () => eventCounters,
      });
      const dropped = new MetricsService({ enabled: true, auth: 'public', include: ['process'] }, undefined, {
        snapshotSource: () => eventCounters,
      });

      for (const name of Object.values(EVENT_COUNTERS)) {
        expect(kept.getMetrics().body).toContain(`${name} 2`);
        expect(dropped.getMetrics().body).not.toContain(name);
      }
    });
  });

  describe('createProcessStatsCollectorIfEnabled', () => {
    it("returns a collector when 'include' is omitted (= every category)", () => {
      const collector = createProcessStatsCollectorIfEnabled({ enabled: true });
      expect(collector).toBeDefined();
      // Sanity: the returned object is callable as a collector.
      expect(typeof collector?.collect).toBe('function');
    });

    it("returns a collector when 'include' explicitly contains 'process'", () => {
      const collector = createProcessStatsCollectorIfEnabled({ enabled: true, include: ['process', 'tools'] });
      expect(collector).toBeDefined();
    });

    it("returns undefined when 'include' is set but excludes 'process'", () => {
      const collector = createProcessStatsCollectorIfEnabled({ enabled: true, include: ['tools', 'http'] });
      expect(collector).toBeUndefined();
    });

    it("returns a collector when 'include' is an empty array (= every category)", () => {
      const collector = createProcessStatsCollectorIfEnabled({ enabled: true, include: [] });
      expect(collector).toBeDefined();
    });
  });
});
