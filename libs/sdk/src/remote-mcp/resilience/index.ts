/**
 * @file index.ts
 * @description Barrel exports for remote MCP resilience utilities
 */

export {
  withRetry,
  isTransientError,
  isConnectionError,
  isAuthError,
  isRemoteFailure,
  remoteHttpFailureOf,
  surelyDidNotRun,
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
