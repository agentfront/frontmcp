/**
 * Auth Utilities
 */

export {
  buildWwwAuthenticate,
  buildPrmUrl,
  buildUnauthorizedHeader,
  buildInvalidTokenHeader,
  buildInsufficientScopeHeader,
  buildInvalidRequestHeader,
  parseWwwAuthenticate,
} from './www-authenticate.utils';
export type { BearerErrorCode, WwwAuthenticateOptions } from './www-authenticate.utils';

export {
  validateAudience,
  createAudienceValidator,
  deriveExpectedAudience,
  AudienceValidator,
} from './audience.validator';
export type { AudienceValidationResult, AudienceValidatorOptions } from './audience.validator';

export { deriveAuthorizationId } from './authorization-id.utils';

export {
  isQualifiedUser,
  isSameOwner,
  QUALIFIED_USER_FAMILY,
  qualifiedUser,
  subjectOfOwner,
  userStoreKeyPart,
} from './user-store-owner';
export type { QualifiedUser, UserStoreOwner } from './user-store-owner';

export {
  advertisedScopes,
  DEFAULT_ALLOWED_SCOPES,
  grantScopes,
  resourceScopesFor,
  scopesStillGranted,
  type ResourceScopeOptions,
} from './scope-grant.utils';
export { isLoopbackRedirectUri } from './redirect-uri.utils';
export { providerAddressProblem } from './provider-address';
export { scopesFromClaims } from './token-scopes.utils';
export { issuerSubjectKey, issuerTenantSubjectKey } from './issuer-subject-key';
export { subjectIssuerOf } from './subject-issuer';
export { credentialUserOwner } from './credential-user-owner';
export {
  issuerSubjectIdentifier,
  serverSubjectIdentifier,
  SUBJECT_ID_CLAIM,
  subjectIdIssuerOf,
  subjectIdOriginOf,
} from './subject-identifier';
export type { IssuerSubjectIdentifier, OpaqueSubjectIdentifier } from './subject-identifier';
export { acceptsIssuingServer, ISSUING_SERVER_CLAIM, issuingServerClaim } from './issuing-server.utils';
export type { IssuingServerCheck } from './issuing-server.utils';
export { clientAssertionAudiences, clientAssertionIssuers } from './client-assertion-audience.utils';
export type {
  ClientAssertionAddress,
  ClientAssertionAudiences,
  ClientAssertionEndpoint,
} from './client-assertion-audience.utils';
export { mayNameTokenEndpoint, TOKEN_ENDPOINT_AUDIENCE_CLIENTS } from './token-endpoint-audience-clients';
export {
  authorizationDetailsRefusal,
  namesResource,
  readTokenRequestClient,
  requestedResources,
  resolveBasicClient,
} from './token-request.utils';
export type {
  BasicClient,
  BasicClientCredentials,
  BasicCredentialPair,
  ClientParameters,
  TokenRequestAuthentication,
  TokenRequestRefusal,
} from './token-request.utils';
export { ambiguousAudienceHosts, requestChosenAudienceHosts } from './transparent-audience.utils';
export type { TransparentAudienceConfig } from './transparent-audience.utils';
export { secretFromEnv } from '@frontmcp/utils';
export {
  grantTimeClaims,
  grantTimesOfToken,
  isReservedJwtClaim,
  isUnverifiedEmail,
  signInClaimsOf,
} from './sign-in-claims';
export { typedProfile, verifiedProfile, type SignInProfile } from './sign-in-profile';
export { subjectFromProvider, subjectOfValue, type SubjectFromOptions } from './sign-in-subject';
export {
  unforwardedTenantClaim,
  unverifiedLocalSignIn,
  type TenantForwardingOptions,
  type UnverifiedSignInOptions,
} from './sign-in-policy';
export {
  checkIncrementalSignIn,
  incrementalAuthRequiresSignIn,
  isSameSubject,
  namesGrantToExpand,
  signInCanNameTicketUser,
  type IncrementalSignInOptions,
  type IncrementalSignInResult,
  type SignedInSubject,
} from './incremental-sign-in';
export { isOwnResource } from './own-resource';
export { signInIssuerOf, userStoreIssuerOf, type ServerSignInLayout } from './user-store-issuer';
export { isPrincipalIdentity, principalIdentity, qualifiedSubject, type SubjectNaming } from './principal-identity';
export {
  mayIssuerNameTenant,
  UNLISTED_TENANT_MESSAGE,
  type IssuerTenantOptions,
  type IssuerTenants,
} from './issuer-tenants';
export { MAX_AUTHORIZE_PARAM_LENGTH } from './authorize-params';
export { authChallengesOf, type AuthChallenge } from './auth-challenges';
