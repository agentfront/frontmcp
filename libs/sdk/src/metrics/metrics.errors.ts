// metrics/metrics.errors.ts
// Startup errors raised by the metrics service (issue #397).

import { InternalMcpError } from '../errors/mcp.error';

/**
 * Raised when `metrics.path` collides with an MCP transport route prefix
 * (`/mcp`, `/sse`, `/messages`).
 */
export class MetricsPathConflictError extends InternalMcpError {
  readonly conflictingPath: string;

  constructor(conflictingPath: string) {
    super(
      `metrics.path "${conflictingPath}" conflicts with an MCP transport route. Pick a non-MCP path (e.g. "/metrics", "/internal/metrics").`,
      'METRICS_PATH_CONFLICT',
    );
    this.conflictingPath = conflictingPath;
  }
}

/** Raised when `metrics.enabled` is on and `metrics.auth` is not set. */
export class MetricsAuthRequiredError extends InternalMcpError {
  constructor() {
    super(
      'metrics.enabled is true but metrics.auth is not set. Set metrics.auth to "token" (bearer token in ' +
        'FRONTMCP_METRICS_TOKEN, or the env var metrics.tokenEnv names), { token: "..." }, or "public" to serve ' +
        '/metrics to anyone who reaches the server.',
      'METRICS_AUTH_REQUIRED',
    );
  }
}

/**
 * Raised when `metrics.auth === 'token'` is configured but the env var
 * named by `metrics.tokenEnv` is unset.
 */
export class MetricsTokenNotConfiguredError extends InternalMcpError {
  readonly tokenEnv: string;

  constructor(tokenEnv: string) {
    super(
      `metrics.auth is "token" but env var "${tokenEnv}" is not set. Set the env var or switch metrics.auth to "public" / { token: "..." }.`,
      'METRICS_TOKEN_NOT_CONFIGURED',
    );
    this.tokenEnv = tokenEnv;
  }
}

/**
 * Raised when `metrics.enabled` is on but `@frontmcp/observability`, which keeps the counters and
 * renders the scrape, is not installed, or a Worker's bundle did not register it.
 */
export class MetricsObservabilityMissingError extends InternalMcpError {
  constructor(cause?: unknown) {
    super(
      'metrics.enabled needs @frontmcp/observability, which keeps the counters and renders /metrics, ' +
        'and it is not installed. Install it with: npm install @frontmcp/observability. In a Worker or browser ' +
        "bundle, also import it and call registerOptionalModule('@frontmcp/observability', observability).",
      'METRICS_OBSERVABILITY_MISSING',
    );
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}
