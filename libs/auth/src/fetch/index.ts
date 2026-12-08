/**
 * Fetch Credential Middleware Module
 *
 * Provides middleware for injecting upstream provider credentials into outgoing
 * fetch requests via the `credentials: { provider: '...' }` pattern.
 * Auth providers decide HOW to apply credentials (Bearer, API key, query param, basic).
 */

export {
  FetchCredentialMiddleware,
  providerHeadersCredentials,
  isFrontMcpCredentials,
  bearerApplier,
  basicApplier,
  headerApplier,
  queryApplier,
} from './fetch-credential-middleware';

export { isCredentialOriginAllowed, CredentialOriginNotAllowedError } from './credential-origins';

export type {
  FetchCredentialApplier,
  TokenAccessor,
  CredentialApplier,
  CredentialApplyResult,
  CredentialDestinationRules,
  CredentialSend,
  FrontMcpCredentials,
  FrontMcpFetchInit,
} from './fetch-credential-middleware';
