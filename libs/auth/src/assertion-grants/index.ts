// Named re-exports: the ESM build lists a name from the ./schemas subpath only when it is re-exported by name
export {
  GRANT_PROFILE_URN_PREFIX,
  ID_JAG_PROFILE,
  JWT_BEARER_GRANT_TYPE,
  MAX_ASSERTION_LENGTH,
  RESERVED_SUBJECT_NAMESPACES,
  WAG_PROFILE,
  WORKLOAD_SUBJECT_NAMESPACE,
} from './assertion-grants.constants';
export {
  assertionGrantIdConflict,
  assertionGrantIssuerConflict,
  assertionGrantKeySource,
  assertionGrantKeySourceConflict,
  assertionGrantProfileUrns,
  assertionGrantsConfigProblem,
  assertionGrantSubjectConflict,
  assertionGrantTenantConflict,
  isAssertionGrantEntryId,
  isWorkloadSubject,
  reservedNamespaceOverlap,
} from './assertion-grants.config';
export {
  ASSERTION_SIGNING_ALGORITHMS,
  assertionHeaderRefusalDescription,
  checkAssertionHeader,
  grantProfileOfType,
  normalizeJwtType,
  type AssertionHeader,
  type AssertionHeaderCheck,
  type AssertionHeaderRefusal,
} from './assertion-grants.header';
export {
  assertionGrantCacheId,
  assertionGrantCacheKey,
  findAssertionGrantEntry,
  type AssertionGrantLookup,
  type AssertionGrantMatcher,
} from './assertion-grants.lookup';
export {
  AssertionGrantIssuerNotPinnedError,
  assertionGrantAudience,
  isAssertionGrantAddressPinned,
  type AssertionGrantAddress,
  type AssertionGrantRequestAddress,
} from './assertion-grants.pin';
export type {
  AssertionGrantEntry,
  AssertionGrantEntryFields,
  AssertionGrantKeySource,
  AssertionGrantProfile,
  AssertionGrantsOptions,
  AssertionGrantsRateLimit,
  IdJagGrantEntry,
} from './assertion-grants.types';
export {
  WAG_CLOCK_TOLERANCE_SECONDS,
  WAG_DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  WAG_DEFAULT_ALGORITHMS,
  WAG_DEFAULT_MAX_ASSERTION_LIFETIME_SECONDS,
  WAG_FETCH_MAX_BYTES,
  WAG_FETCH_TIMEOUT_MS,
  WAG_GRANT_PROFILE,
  WAG_JWT_TYPE,
  WAG_KEY_SET_MAX_AGE_MS,
  WAG_MAX_ACCESS_TOKEN_TTL_SECONDS,
  WAG_MAX_ASSERTION_LIFETIME_SECONDS,
  WAG_MAX_IDENTIFIER_LENGTH,
  WAG_MAX_KEYS,
  WAG_METADATA_MAX_AGE_MS,
  WAG_POLICY_TIMEOUT_MS,
  WAG_RESERVED_MATCH_CLAIMS,
  WAG_SIGNING_ALGORITHMS,
  WAG_TOKEN_TYPE,
  WAG_UNKNOWN_KID_COOLDOWN_MS,
  type WagSigningAlgorithm,
} from './wag/wag.constants';
export type {
  WagGrantEntry,
  WagMatch,
  WagPolicy,
  WagPolicyContext,
  WagPolicyResult,
  WagRateLimit,
} from './wag/wag.types';
export {
  isWagLoopbackHost,
  WAG_ENTRY_ID_PATTERN,
  WAG_MATCH_CLAIM_PATTERN,
  wagEntryOverlap,
  wagEntryProblems,
  wagIssuerProblem,
  wagKeyUrlProblem,
  wagLoopbackAllowed,
  wagMatchClaimProblem,
  wagResourceProblem,
  wagScopeProblem,
  type WagEntryContext,
  type WagOverlapCandidate,
} from './wag/wag.config';
export { wagEntrySchema, wagRateLimitSchema } from './wag/wag.schema';
export {
  WAG_REFUSAL_ACTORS,
  WagError,
  wagRefusalActor,
  type WagRefusal,
  type WagRefusalActor,
} from './wag/wag.refusals';
export {
  wagAudienceRefusal,
  wagIdentifierRefusal,
  wagJtiStorageKey,
  wagMatches,
  wagTenantFor,
  wagTimeRefusal,
  type WagTenantResult,
  type WagTimeLimits,
} from './wag/wag.claims';
export {
  intersectWagScopes,
  runWagPolicy,
  wagPolicyContext,
  type WagPolicyInput,
  type WagPolicyOutcome,
} from './wag/wag.policy';
export {
  discoverWagJwksUri,
  fetchWagJson,
  fetchWagKeySet,
  wagDiscoveryUrls,
  WagFetchError,
  type WagFetchDeps,
  type WagFetchScope,
  type WagHostCheck,
} from './wag/wag.fetcher';
export { WagKeySource, type WagKeyEntry, type WagKeySourceDeps } from './wag/wag.keys';
export {
  redeemWag,
  requestWag,
  WAG_REMOTE_TEXT_MAX_LENGTH,
  WagTokenEndpointError,
  wagRemoteErrorCode,
  wagRemoteErrorText,
  wagTokenEndpointProblem,
  type WagRedemption,
  type WagRequest,
  type WagTokenEndpointRequest,
} from './wag/wag.client';
export {
  WagVerifier,
  type WagCheck,
  type WagClaims,
  type WagEntryStatus,
  type WagVerification,
  type WagVerifierDeps,
  type WagVerifierOptions,
} from './wag/wag.verifier';
export {
  parseWagScope,
  wagGrantScope,
  WAG_LOG_VALUE_MAX_LENGTH,
  WAG_REPLAY_KEY_PREFIX,
  WAG_TOKEN_RESERVED_CLAIMS,
  wagAccessTokenClaims,
  wagGrantedScopes,
  wagLogValue,
  wagReplayKey,
  wagReplayTtlSeconds,
  wagTokenSubject,
  type WagScopeSources,
  type WagTokenClaimsInput,
} from './wag/wag.redemption';
export {
  WAG_GENERIC_ERROR_DESCRIPTION,
  wagEndpointRefusalActor,
  wagErrorResponse,
  type WagEndpointRefusal,
  type WagErrorBody,
  type WagErrorOptions,
  type WagErrorResponse,
} from './wag/wag.messages';
export {
  admitWagAgent,
  bindWagEntry,
  checkWagEntryBinding,
  claimWagKey,
  repairWagAgentCount,
  WAG_AGENT_COUNT_KEY_PREFIX,
  WAG_AGENT_KEY_PREFIX,
  WAG_AGENT_REPAIR_INTERVAL_SECONDS,
  WAG_AGENT_REPAIR_KEY_PREFIX,
  WAG_AGENT_RESERVATION_TTL_SECONDS,
  WAG_ENTRY_BINDING_KEY_PREFIX,
  type WagAgentAdmission,
  type WagEntryBinding,
  type WagStore,
} from './wag/wag.store';
export {
  wagClientCredentials,
  wagProofMatches,
  wagResourceListed,
  wagResourceOf,
  type WagClientCredentialsDecision,
  type WagClientCredentialsInput,
  type WagResourceMatcher,
} from './wag/wag.request';
export { wagEntriesOf, wagEntryBindingOf, wagTenantClaimFor, wagTenantSetupProblem } from './wag/wag.setup';
