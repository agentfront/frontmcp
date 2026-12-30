/**
 * @file index.ts
 * @description Barrel exports for remote MCP resilience utilities
 */

export {
  withRetry,
  isTransientError,
  isConnectionError,
  isRemoteFailure,
  isSessionRefusal,
  isAuthError,
  remoteHttpFailureOf,
  type RemoteHttpFailure,
  type RetryOptions,
} from './retry';

export {
  CircuitBreaker,
  CircuitBreakerManager,
  CircuitOpenError,
  type CircuitState,
  type CircuitBreakerOptions,
} from './circuit-breaker';

export {
  HealthChecker,
  HealthCheckManager,
  type HealthStatus,
  type HealthCheckResult,
  type HealthCheckOptions,
} from './health-check';
