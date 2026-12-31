/**
 * @file metrics.service.ts
 * @description Core service backing the `/metrics` endpoint (issue #397).
 */

import { parseBearerToken, secretFromEnv, sha256, timingSafeEqual } from '@frontmcp/utils';

import { requireObservability, resolveObservability } from '#observability';

import type { MetricsCategory, MetricsOptionsInterface } from '../common';
import { probeOptionalDependency } from '../scope/optional-dependency.util';
import {
  MetricsAuthRequiredError,
  MetricsObservabilityMissingError,
  MetricsPathConflictError,
  MetricsTokenNotConfiguredError,
} from './metrics.errors';

// Local mirrors of @frontmcp/observability public types. The SDK cannot
// import these from @frontmcp/observability because observability depends
// on @frontmcp/sdk, and libs/sdk/project.json explicitly excludes
// observability from sdk's build deps (`implicitDependencies: ["!observability"]`).
// Keep these structurally identical to the upstream exports.
interface CounterSnapshotEntry {
  name: string;
  count: number;
  attributes: Record<string, string>;
}

interface GaugeSnapshotEntry {
  name: string;
  value: number;
  attributes?: Record<string, string>;
  help?: string;
}

interface ProcessStatsCollector {
  collect(): GaugeSnapshotEntry[];
}

// Canonical Prometheus 0.0.4 content type. Pinned here to avoid a runtime
// import of @frontmcp/observability at module-init time (sdk → observability
// → sdk circular load). Must stay byte-identical to
// `PROMETHEUS_CONTENT_TYPE` exported from @frontmcp/observability.
const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

// Lazy-loaded handles to break the import cycle between @frontmcp/sdk and
// @frontmcp/observability. The observability bundle imports HttpHook from
// @frontmcp/sdk at module init; if metrics.service.ts pulled observability
// at import time, sdk's init would re-enter observability while observability
// was still resolving HttpHook, producing `HttpHook is undefined` at decorator
// application time. require() at first call resolves the cycle naturally.
interface ProcessStatsCollectorCtorOptions {
  options?: {
    eventLoopLag?: boolean;
    fdCount?: boolean;
    activeHandles?: boolean;
  };
}

type ObservabilityRuntime = {
  getMetricSnapshot: () => CounterSnapshotEntry[];
  /** Each counter's description by name; absent from an older @frontmcp/observability. */
  getCounterHelp?: () => Record<string, string>;
  renderPrometheusExposition: (
    counters: CounterSnapshotEntry[],
    gauges?: GaugeSnapshotEntry[],
    options?: { counterHelp?: Record<string, string> },
  ) => string;
  renderJsonExposition: (
    counters: CounterSnapshotEntry[],
    gauges?: GaugeSnapshotEntry[],
  ) => { counters: CounterSnapshotEntry[]; gauges: GaugeSnapshotEntry[] };
  ProcessStatsCollector: new (init?: ProcessStatsCollectorCtorOptions) => ProcessStatsCollector;
};

let observabilityRuntime: ObservabilityRuntime | undefined;
function loadObservability(): ObservabilityRuntime {
  if (!observabilityRuntime) {
    try {
      observabilityRuntime = requireObservability<ObservabilityRuntime>();
    } catch (cause) {
      // Say what to install, not a bare "Cannot find module"; a package that resolves but fails to load keeps its error
      if (probeOptionalDependency('@frontmcp/observability', cause, resolveObservability).status === 'not-installed') {
        throw new MetricsObservabilityMissingError(cause);
      }
      throw cause;
    }
  }
  return observabilityRuntime;
}

/**
 * Lazily build a `ProcessStatsCollector` when the metrics config selects the
 * `process` category (or omits `include` entirely, which means "every
 * category"). Returns `undefined` when process metrics are filtered out so
 * the per-scrape `process.cpuUsage()` / `monitorEventLoopDelay()` calls don't
 * run for nothing.
 *
 * Uses the same lazy `require('@frontmcp/observability')` as the snapshot
 * source so the SDK ↔ observability import cycle stays broken at module
 * init.
 */
export function createProcessStatsCollectorIfEnabled(
  config: MetricsOptionsInterface,
): ProcessStatsCollector | undefined {
  // Also without process metrics: a missing package fails the start, not the first scrape
  const obs = loadObservability();
  const include = config.include;
  const processEnabled = !include || include.length === 0 || include.includes('process');
  if (!processEnabled) return undefined;
  return new obs.ProcessStatsCollector({ options: config.process });
}

const MCP_RESERVED_PATH_PREFIXES = ['/mcp', '/sse', '/messages'];

/** Default category → counter-prefix mapping used when `include` is set. */
const COUNTER_CATEGORY_PREFIX: Record<MetricsCategory, string[]> = {
  process: ['frontmcp_process_', 'frontmcp_nodejs_', 'frontmcp_event_loop_'],
  skills: ['frontmcp_skills_'],
  tools: ['frontmcp_tool_'],
  resources: ['frontmcp_resource_'],
  http: ['frontmcp_http_'],
  storage: ['frontmcp_storage_'],
  auth: ['frontmcp_auth_'],
  sessions: ['frontmcp_session_'],
  events: ['frontmcp_events_'],
};

/**
 * Resolved metrics body + content type, returned by `getMetrics()`.
 */
export interface MetricsResponse {
  contentType: string;
  body: string;
}

/**
 * Test-injection seam for the counter snapshot source — production callers
 * never set this.
 */
export interface MetricsServiceOptions {
  snapshotSource?: () => CounterSnapshotEntry[];
}

export class MetricsService {
  private readonly config: MetricsOptionsInterface;
  private readonly processCollector?: ProcessStatsCollector;
  private readonly snapshotSource: () => CounterSnapshotEntry[];
  private readonly resolvedToken?: string;

  constructor(
    config: MetricsOptionsInterface,
    processCollector?: ProcessStatsCollector,
    options: MetricsServiceOptions = {},
  ) {
    this.config = config;
    this.processCollector = processCollector;
    this.snapshotSource = options.snapshotSource ?? (() => loadObservability().getMetricSnapshot());

    const path = config.path ?? '/metrics';
    for (const prefix of MCP_RESERVED_PATH_PREFIXES) {
      if (path === prefix || path.startsWith(`${prefix}/`)) {
        throw new MetricsPathConflictError(path);
      }
    }

    if (config.auth === undefined) throw new MetricsAuthRequiredError();
    if (config.auth === 'token') {
      const envName = config.tokenEnv ?? 'FRONTMCP_METRICS_TOKEN';
      const value = secretFromEnv(envName);
      if (!value) {
        throw new MetricsTokenNotConfiguredError(envName);
      }
      this.resolvedToken = value;
    } else if (typeof config.auth === 'object' && config.auth !== null && 'token' in config.auth) {
      this.resolvedToken = config.auth.token;
    }
  }

  /**
   * Render the current metrics scrape in the configured format.
   */
  getMetrics(): MetricsResponse {
    const format = this.config.format ?? 'prometheus';
    const include = this.config.include;

    let counters = this.snapshotSource();
    let gauges: GaugeSnapshotEntry[] = this.processCollector?.collect() ?? [];

    if (include && include.length > 0) {
      const includeSet = new Set(include);
      const allowedPrefixes = include.flatMap((category) => COUNTER_CATEGORY_PREFIX[category] ?? []);
      const matchesAllowed = (name: string) => allowedPrefixes.some((prefix) => name.startsWith(prefix));
      counters = counters.filter((c) => matchesAllowed(c.name));
      if (!includeSet.has('process')) {
        gauges = [];
      } else {
        gauges = gauges.filter((g) => matchesAllowed(g.name));
      }
    }

    const obs = loadObservability();
    if (format === 'json') {
      return {
        contentType: 'application/json',
        body: JSON.stringify(obs.renderJsonExposition(counters, gauges)),
      };
    }
    // A counter's description (`createCounter(name, description)`) is its `# HELP` line
    return {
      contentType: PROMETHEUS_CONTENT_TYPE,
      body: obs.renderPrometheusExposition(counters, gauges, { counterHelp: obs.getCounterHelp?.() ?? {} }),
    };
  }

  /**
   * Check the supplied `Authorization` header against the configured auth
   * policy. Returns the HTTP status the route should respond with:
   *   - 200 — the request is allowed to read metrics
   *   - 401 — missing credentials when token auth is configured
   *   - 403 — wrong credentials
   */
  authorize(authorizationHeader: string | undefined): 200 | 401 | 403 {
    const auth = this.config.auth;
    if (auth === 'public') return 200;
    if (!authorizationHeader) return 401;
    const expected = this.resolvedToken;
    if (!expected) return 401;
    const token = parseBearerToken(authorizationHeader);
    if (token === undefined) return 401;
    return timingSafeEqual(sha256(token), sha256(expected)) ? 200 : 403;
  }
}
