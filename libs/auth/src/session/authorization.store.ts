// auth/session/authorization.store.ts
/**
 * Authorization Store for OAuth flows
 *
 * Stores authorization codes, PKCE challenges, and pending authorizations.
 * Supports both in-memory (dev/test) and Redis (production) backends.
 */

import { internalZ as z } from '@frontmcp/lazy-zod';
import { randomUUID, sha256Base64url } from '@frontmcp/utils';

import { assertNamesNoGrantEntry } from '../assertion-grants/assertion-grants.tokens';
import { AuthFlowError } from '../errors/auth-internal.errors';
import type { UserStoreOwner } from '../utils/user-store-owner';
import { AuthorizationRowNames, type AuthorizationKeyHashSecret } from './authorization-row-names';
import { grantEndsAt, grantTimesAt, grantTimesOf, type GrantTimes } from './grant-times';
import { RefreshTokenProof } from './refresh-token-proof';

/**
 * PKCE challenge data
 */
export interface PkceChallenge {
  /** S256 hashed code_challenge */
  challenge: string;
  /** Always 'S256' per OAuth 2.1 */
  method: 'S256';
}

/** Who named a record's subject: an upstream issuer (`subjectIssuer` names it), or this server. */
export type SubjectOrigin = 'issuer' | 'server';

/**
 * Authorization code record stored during the OAuth flow
 */
export interface AuthorizationCodeRecord {
  /** The authorization code (opaque string) */
  code: string;
  /** Client ID that requested authorization */
  clientId: string;
  /** Redirect URI used in the authorization request */
  redirectUri: string;
  /** Requested scopes */
  scopes: string[];
  /** PKCE challenge for verification */
  pkce: PkceChallenge;
  /** User identifier (sub claim) */
  userSub: string;
  /** The issuer that named `userSub`, when an upstream provider named it. Absent on records written before it was kept. */
  subjectIssuer?: string;
  /** Who named `userSub`: an upstream issuer, or this server. Absent on records written before it was kept. */
  subjectOrigin?: SubjectOrigin;
  /** User email if available */
  userEmail?: string;
  /** User name if available */
  userName?: string;
  /** Original state parameter */
  state?: string;
  /** Creation timestamp (epoch ms) */
  createdAt: number;
  /** When the grant started, which the refresh tokens of the code count their end from, and its user signed in. */
  grantTimes?: GrantTimes;
  /** Expiration timestamp (epoch ms) - codes are short-lived (60s default) */
  expiresAt: number;
  /** Whether this code has been used (single-use) */
  used: boolean;
  /**
   * The family of the refresh token minted from this code, recorded when the
   * code is consumed so that a detected REPLAY (re-presenting an already-used
   * code — a strong signal the code leaked) can revoke the token family issued
   * from it, per OAuth 2.1 §4.1.2 breach handling.
   */
  refreshTokenFamilyId?: string;
  /** Resource/audience the token will be issued for */
  resource?: string;

  // Consent and Federated Login Data
  /** Selected tool IDs from consent flow */
  selectedToolIds?: string[];
  /** Selected provider IDs from federated login */
  selectedProviderIds?: string[];
  /** Skipped provider IDs from federated login (for progressive auth) */
  skippedProviderIds?: string[];
  /** Whether consent was enabled for this authorization */
  consentEnabled?: boolean;
  /** Whether federated login was used */
  federatedLoginUsed?: boolean;
  /** Pending auth ID for token migration (federated login) */
  pendingAuthId?: string;
  /** The authorization id of the same user's grant this code expands: its provider tokens are copied to the new token. */
  existingAuthorizationId?: string;
  /**
   * Progressive/Incremental authorization: the app IDs this code grants access
   * to. Embedded as the `authorized_apps` claim in the minted token (which
   * turns on app-level gating). Only set when `incrementalAuth` is enabled for
   * the scope; absent for non-incremental setups (preserving allow-all).
   */
  authorizedAppIds?: string[];
  /**
   * Custom claims returned by a local `authenticate` verifier (Checkpoint 3a).
   * Embedded (namespaced) in the minted access token. Reserved claims
   * (sub/iss/exp/…) are stripped when signed.
   */
  customClaims?: Record<string, unknown>;
  /** How the client authenticates at the token endpoint, from its registration when the authorization started. */
  clientAuthMethod?: string;
}

/**
 * Consent state for tool selection
 */
export interface ConsentStateRecord {
  /** Whether consent flow is enabled */
  enabled: boolean;
  /** Available tool IDs for consent */
  availableToolIds: string[];
  /** Selected tool IDs (after user selection) */
  selectedToolIds?: string[];
  /** Whether consent has been completed */
  consentCompleted: boolean;
  /** Timestamp when consent was completed */
  consentCompletedAt?: number;
}

/**
 * Federated login state for multi-provider auth
 */
export interface FederatedLoginStateRecord {
  /** Available provider IDs */
  providerIds: string[];
  /** Selected provider IDs: on the step-by-step picker, the ones linked so far */
  selectedProviderIds?: string[];
  /** Skipped provider IDs: on the step-by-step picker, the ones skipped so far */
  skippedProviderIds?: string[];
  /**
   * The step the step-by-step picker shows (`incrementalAuth.showAllAppsAtOnce: false`), an index into
   * `providerIds`. Absent on the one-page picker.
   */
  currentStep?: number;
  /** Provider-specific user data (after auth) */
  providerUserData?: Record<string, { email?: string; name?: string; sub?: string }>;
}

/** The grant an "authorize this app" link expands, as its ticket names it. */
export interface ExistingGrant {
  /** The authorization id its provider tokens are kept under */
  authorizationId: string;
  /** The user who holds it, with their issuer and tenant */
  owner: UserStoreOwner;
}

/**
 * Pending authorization request (before user authenticates)
 */
export interface PendingAuthorizationRecord {
  /** Unique ID for this pending authorization */
  id: string;
  /** Client ID requesting authorization */
  clientId: string;
  /** Redirect URI for callback */
  redirectUri: string;
  /** Requested scopes */
  scopes: string[];
  /** PKCE challenge */
  pkce: PkceChallenge;
  /** Original state parameter from client */
  state?: string;
  /** Resource/audience */
  resource?: string;
  /** Creation timestamp */
  createdAt: number;
  /** Expiration timestamp (pending requests expire after 10 minutes) */
  expiresAt: number;

  // Progressive/Incremental Authorization Fields
  /** Whether this is an incremental authorization request */
  isIncremental?: boolean;
  /**
   * The subject proven by the incremental-authorization ticket that created
   * this record (GHSA-2c4g-9c8x-6m8g). Present only alongside
   * `isIncremental: true`. An incremental callback skips the credential gate,
   * so this is the ONLY identity it may mint a code for.
   */
  incrementalSub?: string;
  /** The issuer that named `incrementalSub`, as the incremental-authorization ticket carried it. */
  incrementalSubjectIssuer?: string;
  /** Who named `incrementalSub`, as the ticket carried it; absent for a ticket from a token that names neither. */
  incrementalSubjectOrigin?: SubjectOrigin;
  /**
   * Whether the incremental grant completes without a sign-in: the browser that opened the ticket signed in here as
   * its user, or `incrementalAuth.requireSignIn` is false. Otherwise its user signs in again.
   */
  incrementalWithoutSignIn?: boolean;
  /** The times of the grant the ticket expands: expanded without a sign-in, it still ends when it did. */
  incrementalGrantTimes?: GrantTimes;
  /** Target app ID for incremental authorization */
  targetAppId?: string;
  /** Target tool ID that triggered the incremental auth */
  targetToolId?: string;
  /** Existing session ID for incremental auth (to expand the token vault) */
  existingSessionId?: string;
  /** The grant to expand; its provider tokens go to the new token only when its owner is who signs in. */
  existingGrant?: ExistingGrant;
  /**
   * App IDs the client already holds a grant for (its prior `authorized_apps`
   * claim), carried forward on an incremental authorize so the minted token's
   * grant is the UNION of these plus `targetAppId`.
   */
  priorAuthorizedAppIds?: string[];

  // Federated Login State
  /** Federated login state for multi-provider auth */
  federatedLogin?: FederatedLoginStateRecord;

  // Consent State
  /** Consent state for tool selection */
  consent?: ConsentStateRecord;

  /**
   * Anti-CSRF token for the page that submits back to the callback: minted at
   * SSR time for a custom `@AuthUi` page (#469), and for the built-in consent
   * screen. Echoed back in the `csrf` field and verified on the callback /
   * extra submit.
   */
  authUiCsrf?: string;

  /**
   * The sign-in verified before the consent screen, sealed with the server
   * secret (see `sealPendingLogin`). The consent form then carries no login
   * fields: the consent submission completes this sign-in instead of running
   * `authenticate()` again with credentials round-tripped through the browser.
   * On an incremental authorization, the email and name its ticket carried for
   * `incrementalSub`.
   */
  verifiedLogin?: string;

  /**
   * SHA-256 of the sign-in binding cookie given to the browser that started
   * this authorization (see `createSigninBinding`). The callbacks refuse a
   * request that doesn't carry the matching cookie.
   */
  signinBinding?: string;
  /** How the client authenticates at the token endpoint, from its registration when the authorization started. */
  clientAuthMethod?: string;
  /**
   * The name the sign-in and consent pages show for the client, resolved when the authorization started: its CIMD
   * document's `client_name`, else the `client_name` it registered, else its `client_id`. Self-asserted by the
   * client, so every page escapes it. Absent on records written before it was kept.
   */
  clientName?: string;
}

/**
 * Refresh token record
 */
export interface RefreshTokenRecord {
  /** The refresh token (opaque string) */
  token: string;
  /** Client ID */
  clientId: string;
  /** User identifier */
  userSub: string;
  /** The issuer that named `userSub`, when an upstream provider named it. Absent on records written before it was kept. */
  subjectIssuer?: string;
  /** Who named `userSub`: an upstream issuer, or this server. Absent on records written before it was kept. */
  subjectOrigin?: SubjectOrigin;
  /** Granted scopes */
  scopes: string[];
  /** Resource/audience */
  resource?: string;
  /** Creation timestamp */
  createdAt: number;
  /** When the grant started and its user signed in. Absent on records from before 2.0, which count from `createdAt`. */
  grantTimes?: GrantTimes;
  /** Expiration timestamp: 30 days after `createdAt`, and never after the grant ends (see {@link grantEndsAt}) */
  expiresAt: number;
  /** Whether this token has been revoked */
  revoked: boolean;
  /**
   * The grant this token belongs to: the refresh token issued for an authorization code and each one that replaced
   * it share it, so presenting one that was already rotated revokes them all. Absent on records written before 1.14.
   */
  familyId?: string;
  /** When a refresh replaced this token (epoch ms). */
  rotatedAt?: number;

  // --- Grant metadata carried across refresh so the re-minted access token
  // keeps its consent / progressive-authorization claims (otherwise refreshing
  // silently strips `consent` / `authorized_apps` and the tool gate fails open).
  /** User email, re-embedded in refreshed access tokens. */
  userEmail?: string;
  /** User display name, re-embedded in refreshed access tokens. */
  userName?: string;
  /** Whether tool-level consent was enabled for this grant. */
  consentEnabled?: boolean;
  /** Consented tool ids (when `consentEnabled`). */
  selectedToolIds?: string[];
  /** Granted app ids for incremental/progressive authorization. */
  authorizedAppIds?: string[];
  /** Custom claims embedded at authorize time (e.g. from a local authenticate() verifier). */
  customClaims?: Record<string, unknown>;
  /** Whether federated login was used for this grant. */
  federatedLoginUsed?: boolean;
  /** Selected federated provider ids. */
  selectedProviderIds?: string[];
  /** Skipped federated provider ids. */
  skippedProviderIds?: string[];
  /**
   * The authorization id the upstream provider tokens of this grant are stored under, so a refresh
   * moves them to the new access token's id.
   */
  providerTokensId?: string;
  /**
   * Whether `providerTokensId` is of the grant this one expands, because the tokens could not be copied yet: a refresh
   * then copies them and leaves them there. Absent once the grant has its own, and on older records.
   */
  providerTokensOfAnotherGrant?: boolean;
  /**
   * How the client authenticates at the token endpoint (`token_endpoint_auth_method`) when the grant
   * was issued, so a refresh still requires its credentials where its registration is not known.
   * Absent on records written before it was kept.
   */
  clientAuthMethod?: string;
  /** The thumbprint of the DPoP key a public client's grant is bound to: a refresh must prove it (RFC 9449 §5). */
  dpopJkt?: string;
}

/**
 * Zod schemas for validation
 */
export const pkceChallengeSchema = z.object({
  challenge: z.string().min(43).max(128),
  method: z.literal('S256'),
});

export const authorizationCodeRecordSchema = z.object({
  code: z.string().min(1),
  clientId: z.string().min(1),
  redirectUri: z.string().url(),
  scopes: z.array(z.string()),
  pkce: pkceChallengeSchema,
  userSub: z.string().min(1),
  subjectIssuer: z.string().min(1).optional(),
  subjectOrigin: z.enum(['issuer', 'server']).optional(),
  userEmail: z.string().email().optional(),
  userName: z.string().optional(),
  state: z.string().optional(),
  createdAt: z.number(),
  grantTimes: z.object({ startedAt: z.number(), signedInAt: z.number().optional() }).optional(),
  expiresAt: z.number(),
  used: z.boolean(),
  resource: z.string().url().optional(),
  // Consent and federated login fields
  selectedToolIds: z.array(z.string()).optional(),
  selectedProviderIds: z.array(z.string()).optional(),
  skippedProviderIds: z.array(z.string()).optional(),
  consentEnabled: z.boolean().optional(),
  federatedLoginUsed: z.boolean().optional(),
  pendingAuthId: z.string().optional(),
  existingAuthorizationId: z.string().optional(),
  // Progressive/Incremental authorization: granted app-id set.
  authorizedAppIds: z.array(z.string()).optional(),
  // Custom claims from a local authenticate() verifier (Checkpoint 3a).
  customClaims: z.record(z.string(), z.unknown()).optional(),
  clientAuthMethod: z.string().optional(),
});

/**
 * Parameters for building an authorization code record.
 */
export interface CreateCodeRecordParams {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  pkce: PkceChallenge;
  userSub: string;
  subjectIssuer?: string;
  subjectOrigin?: SubjectOrigin;
  userEmail?: string;
  userName?: string;
  state?: string;
  resource?: string;
  // Consent and Federated Login Data
  selectedToolIds?: string[];
  selectedProviderIds?: string[];
  skippedProviderIds?: string[];
  consentEnabled?: boolean;
  federatedLoginUsed?: boolean;
  // Token migration ID (for federated auth)
  pendingAuthId?: string;
  existingAuthorizationId?: string;
  // Progressive/Incremental authorization: granted app-id set.
  authorizedAppIds?: string[];
  // Custom claims from a local authenticate() verifier (Checkpoint 3a).
  customClaims?: Record<string, unknown>;
  clientAuthMethod?: string;
  /** The grant's times, never later than now: by default it starts now, and the time of the sign-in is not known. */
  grantTimes?: GrantTimes;
}

/**
 * Parameters for building a pending authorization record.
 */
export interface CreatePendingRecordParams {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  pkce: PkceChallenge;
  state?: string;
  resource?: string;
  // Progressive/Incremental Authorization Fields
  isIncremental?: boolean;
  /** Subject proven by the incremental-authorization ticket (see the record type). */
  incrementalSub?: string;
  incrementalSubjectIssuer?: string;
  incrementalSubjectOrigin?: SubjectOrigin;
  incrementalWithoutSignIn?: boolean;
  incrementalGrantTimes?: GrantTimes;
  targetAppId?: string;
  targetToolId?: string;
  existingSessionId?: string;
  existingGrant?: ExistingGrant;
  // Prior authorized app IDs to carry forward on an incremental authorize.
  priorAuthorizedAppIds?: string[];
  // Federated Login State
  federatedLogin?: FederatedLoginStateRecord;
  // Consent State
  consent?: ConsentStateRecord;
  // Anti-CSRF token for a custom `@AuthUi` page (#469). Usually minted lazily at
  // SSR time and assigned onto an existing record, but accepted here so a caller
  // can seed it at creation time without losing it.
  authUiCsrf?: string;
  /** SHA-256 of the sign-in binding cookie (see `PendingAuthorizationRecord.signinBinding`). */
  signinBinding?: string;
  clientAuthMethod?: string;
  /** The client's display name (see `PendingAuthorizationRecord.clientName`). */
  clientName?: string;
}

/**
 * Parameters for building a refresh token record.
 */
export interface CreateRefreshTokenRecordParams {
  clientId: string;
  userSub: string;
  subjectIssuer?: string;
  subjectOrigin?: SubjectOrigin;
  scopes: string[];
  resource?: string;
  // Grant metadata preserved across refresh (see RefreshTokenRecord).
  userEmail?: string;
  userName?: string;
  consentEnabled?: boolean;
  selectedToolIds?: string[];
  authorizedAppIds?: string[];
  customClaims?: Record<string, unknown>;
  federatedLoginUsed?: boolean;
  selectedProviderIds?: string[];
  skippedProviderIds?: string[];
  providerTokensId?: string;
  providerTokensOfAnotherGrant?: boolean;
  dpopJkt?: string;
  clientAuthMethod?: string;
  /** The family the token joins: a new one by default. The token's value starts with it, so it names it for good. */
  familyId?: string;
  /** The grant's times, never later than now: by default it starts now, and the time of the sign-in is not known. */
  grantTimes?: GrantTimes;
}

/** Default TTL for authorization codes (60 seconds). */
export const AUTH_CODE_TTL_MS = 60 * 1000;
/** Default TTL for pending authorizations (10 minutes). */
export const PENDING_AUTH_TTL_MS = 10 * 60 * 1000;
/** Default TTL for refresh tokens (30 days). */
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Generate a cryptographically secure authorization code.
 */
export function generateAuthorizationCode(): string {
  return randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
}

/**
 * Generate a refresh token string.
 */
export function generateRefreshTokenValue(): string {
  return randomUUID() + '-' + randomUUID();
}

const FAMILY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** The family a refresh token's value names (`<familyId>.<secret>`): any text before a dot, issued or not. */
export function familyOfRefreshToken(token: string): string | undefined {
  const dot = token.indexOf('.');
  const familyId = dot > 0 ? token.slice(0, dot) : undefined;
  return familyId !== undefined && FAMILY_ID_PATTERN.test(familyId) ? familyId : undefined;
}

/** The family of the refresh token a code is exchanged for, known before the claim, so a replay can end it. */
export function refreshTokenFamilyOfCode(code: string): string {
  return sha256Base64url(`frontmcp refresh token family ${code}`);
}

/**
 * Build an authorization code record with defaults. Pure (no storage I/O), so
 * it is shared by every {@link AuthorizationStore} implementation.
 */
export function buildCodeRecord(params: CreateCodeRecordParams): AuthorizationCodeRecord {
  assertNamesNoGrantEntry(params.customClaims);
  const now = Date.now();
  return {
    code: generateAuthorizationCode(),
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    scopes: params.scopes,
    pkce: params.pkce,
    userSub: params.userSub,
    ...(params.subjectIssuer !== undefined && { subjectIssuer: params.subjectIssuer }),
    ...(params.subjectOrigin !== undefined && { subjectOrigin: params.subjectOrigin }),
    userEmail: params.userEmail,
    userName: params.userName,
    state: params.state,
    resource: params.resource,
    createdAt: now,
    grantTimes: grantTimesAt(now, params.grantTimes),
    expiresAt: now + AUTH_CODE_TTL_MS,
    used: false,
    selectedToolIds: params.selectedToolIds,
    selectedProviderIds: params.selectedProviderIds,
    skippedProviderIds: params.skippedProviderIds,
    consentEnabled: params.consentEnabled,
    federatedLoginUsed: params.federatedLoginUsed,
    pendingAuthId: params.pendingAuthId,
    ...(params.existingAuthorizationId !== undefined && { existingAuthorizationId: params.existingAuthorizationId }),
    authorizedAppIds: params.authorizedAppIds,
    customClaims: params.customClaims,
    clientAuthMethod: params.clientAuthMethod,
  };
}

/**
 * Build a pending authorization record with defaults.
 */
export function buildPendingRecord(params: CreatePendingRecordParams): PendingAuthorizationRecord {
  const now = Date.now();
  return {
    id: randomUUID(),
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    scopes: params.scopes,
    pkce: params.pkce,
    state: params.state,
    resource: params.resource,
    createdAt: now,
    expiresAt: now + PENDING_AUTH_TTL_MS,
    isIncremental: params.isIncremental,
    incrementalSub: params.incrementalSub,
    ...(params.incrementalSubjectIssuer !== undefined && { incrementalSubjectIssuer: params.incrementalSubjectIssuer }),
    ...(params.incrementalSubjectOrigin !== undefined && { incrementalSubjectOrigin: params.incrementalSubjectOrigin }),
    ...(params.incrementalWithoutSignIn === true && { incrementalWithoutSignIn: true }),
    ...(params.incrementalGrantTimes && { incrementalGrantTimes: params.incrementalGrantTimes }),
    targetAppId: params.targetAppId,
    targetToolId: params.targetToolId,
    existingSessionId: params.existingSessionId,
    ...(params.existingGrant && { existingGrant: params.existingGrant }),
    priorAuthorizedAppIds: params.priorAuthorizedAppIds,
    federatedLogin: params.federatedLogin,
    consent: params.consent,
    authUiCsrf: params.authUiCsrf,
    signinBinding: params.signinBinding,
    clientAuthMethod: params.clientAuthMethod,
    clientName: params.clientName,
  };
}

/** Keeps `csrfToken` on a pending sign-in, for the callback to ask for; a token the record already has stays. */
export async function keepAuthUiCsrf(
  store: Pick<AuthorizationStore, 'updatePendingAuthorization'>,
  pending: PendingAuthorizationRecord,
  csrfToken: string,
): Promise<void> {
  if (pending.authUiCsrf) return;
  pending.authUiCsrf = csrfToken;
  await store.updatePendingAuthorization(pending);
}

/**
 * Build a refresh token record with defaults.
 */
export function buildRefreshTokenRecord(params: CreateRefreshTokenRecordParams): RefreshTokenRecord {
  assertNamesNoGrantEntry(params.customClaims);
  const now = Date.now();
  const familyId = params.familyId ?? randomUUID();
  const grantTimes = grantTimesAt(now, params.grantTimes);
  return {
    token: `${familyId}.${generateRefreshTokenValue()}`,
    clientId: params.clientId,
    userSub: params.userSub,
    ...(params.subjectIssuer !== undefined && { subjectIssuer: params.subjectIssuer }),
    ...(params.subjectOrigin !== undefined && { subjectOrigin: params.subjectOrigin }),
    scopes: params.scopes,
    resource: params.resource,
    createdAt: now,
    grantTimes,
    expiresAt: Math.min(now + REFRESH_TOKEN_TTL_MS, grantEndsAt(grantTimes.startedAt)),
    revoked: false,
    familyId,
    // Preserve grant metadata so a refreshed access token keeps its
    // consent/authorized_apps/custom claims.
    userEmail: params.userEmail,
    userName: params.userName,
    consentEnabled: params.consentEnabled,
    selectedToolIds: params.selectedToolIds,
    authorizedAppIds: params.authorizedAppIds,
    customClaims: params.customClaims,
    federatedLoginUsed: params.federatedLoginUsed,
    selectedProviderIds: params.selectedProviderIds,
    skippedProviderIds: params.skippedProviderIds,
    providerTokensId: params.providerTokensId,
    ...(params.providerTokensOfAnotherGrant && { providerTokensOfAnotherGrant: true }),
    clientAuthMethod: params.clientAuthMethod,
    ...(params.dpopJkt !== undefined && { dpopJkt: params.dpopJkt }),
  };
}

/**
 * Makes `successor` part of the grant of the token it replaces: in its family, with its times, to its end. A start that
 * is later than now, from a clock set back since, counts as now.
 */
export function continueGrant(replaced: RefreshTokenRecord, successor: RefreshTokenRecord): void {
  successor.familyId = replaced.familyId ?? successor.familyId;
  successor.grantTimes = grantTimesAt(Date.now(), grantTimesOf(replaced));
  successor.expiresAt = Math.min(successor.expiresAt, grantEndsAt(successor.grantTimes.startedAt));
}

/** Whether an authorization code record can still be redeemed: present, unused and unexpired. */
export function isRedeemableCode(
  record: AuthorizationCodeRecord | null | undefined,
): record is AuthorizationCodeRecord {
  return !!record && !record.used && Date.now() <= record.expiresAt;
}

/** Whether a refresh token record can still be rotated: present, not revoked and unexpired. */
export function isRotatableRefreshToken(record: RefreshTokenRecord | null | undefined): record is RefreshTokenRecord {
  return !!record && !record.revoked && Date.now() <= record.expiresAt;
}

/**
 * The family to end for a refresh token that `clientId` presents and a request found no longer live when it first read
 * it: a replaced or revoked one's, or, once its row is gone, the one its value names, when its proof says that it was
 * issued to this client. Undefined for a token only expired, for another client's, and for a value never issued.
 */
export function reusedRefreshTokenFamily(
  record: RefreshTokenRecord | null,
  token: string,
  clientId: string,
  proof: RefreshTokenProof,
): string | undefined {
  if (!record) return proof.isIssued(token, clientId) ? familyOfRefreshToken(token) : undefined;
  return record.revoked && record.clientId === clientId ? record.familyId : undefined;
}

/**
 * The record a store keeps of a refresh token that another one replaces. One without the store's proof, as an earlier
 * version issued it, is known by its record only, which is therefore kept until the grant ends.
 */
export function replacedRefreshToken(record: RefreshTokenRecord, proof: RefreshTokenProof): RefreshTokenRecord {
  const expiresAt = proof.isIssued(record.token, record.clientId)
    ? record.expiresAt
    : grantEndsAt(grantTimesOf(record).startedAt);
  return { ...record, revoked: true, rotatedAt: Date.now(), expiresAt };
}

/** The error a store throws when a token request redeems a code that another request already redeemed. */
export function authorizationCodeRedeemedError(): AuthFlowError {
  return new AuthFlowError(
    'This authorization code was already redeemed by another token request, or it expired. Start a new authorization to get a new code.',
    'AUTHORIZATION_CODE_REDEEMED',
  );
}

/** The error a store throws when a token request rotates a refresh token that was already rotated or revoked. */
export function refreshTokenRedeemedError(): AuthFlowError {
  return new AuthFlowError(
    'This refresh token was already rotated by another token request, or it was revoked or expired. Sign in again to get a new refresh token.',
    'REFRESH_TOKEN_REDEEMED',
  );
}

/** Whether a store refused to claim a code or a refresh token because a concurrent token request claimed it first. */
export function isGrantRedeemedError(error: unknown): boolean {
  return (
    error instanceof AuthFlowError &&
    (error.code === 'AUTHORIZATION_CODE_REDEEMED' || error.code === 'REFRESH_TOKEN_REDEEMED')
  );
}

/** Redis Lua script: delete KEYS[1] only while it holds ARGV[1], returning 1 or 0. */
const COMPARE_AND_DELETE_SCRIPT = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

/**
 * Authorization Store Interface
 */
export interface AuthorizationStore {
  // Authorization code operations
  storeAuthorizationCode(record: AuthorizationCodeRecord): Promise<void>;
  getAuthorizationCode(code: string): Promise<AuthorizationCodeRecord | null>;
  /**
   * Without `issuedRefreshToken`, claims the code: marks it used, and throws when it is missing, expired or
   * already used, so of two concurrent redemptions only one succeeds. With it, records the refresh token minted
   * from a code this request already claimed.
   */
  markCodeUsed(code: string, issuedRefreshToken?: string): Promise<void>;
  deleteAuthorizationCode(code: string): Promise<void>;

  // Pending authorization operations
  storePendingAuthorization(record: PendingAuthorizationRecord): Promise<void>;
  getPendingAuthorization(id: string): Promise<PendingAuthorizationRecord | null>;
  /** Keeps a changed record while the store still has it: a sign-in that was claimed or has expired stays gone. */
  updatePendingAuthorization(record: PendingAuthorizationRecord): Promise<void>;
  /** Deletes a record; true only for the call that removed it, so of concurrent submissions one claims the sign-in. */
  deletePendingAuthorization(id: string): Promise<boolean>;

  // Refresh token operations
  storeRefreshToken(record: RefreshTokenRecord): Promise<void>;
  /** The live record of `token`: null when it is missing, expired or revoked, or its family was revoked. */
  getRefreshToken(token: string): Promise<RefreshTokenRecord | null>;
  /** Revokes `token` and its family: the tokens that replaced it are refused too. */
  revokeRefreshToken(token: string): Promise<void>;
  /** Revokes every refresh token of the family `familyId` (see `RefreshTokenRecord.familyId`). */
  revokeRefreshTokenFamily(familyId: string): Promise<void>;
  /**
   * Revokes the family of `token`, which the request of `clientId` found replaced or revoked, or gone, when it first
   * read it (see {@link reusedRefreshTokenFamily}). A token that this client never had changes nothing. A request that
   * read it live and lost its rotation to another calls nothing.
   */
  revokeReusedRefreshToken(token: string, clientId: string): Promise<void>;
  /**
   * Revokes `oldToken` and stores `newRecord` in its place, in the grant of `oldToken` (see {@link continueGrant}).
   * Throws when `oldToken` is missing, expired or already revoked, or its family was, so of two concurrent rotations
   * of one token only one succeeds.
   */
  rotateRefreshToken(oldToken: string, newRecord: RefreshTokenRecord): Promise<void>;

  // Record builders (pure; backend-agnostic) — part of the interface so callers
  // never need to downcast to a concrete store to mint records.
  generateCode(): string;
  generateRefreshToken(): string;
  createCodeRecord(params: CreateCodeRecordParams): AuthorizationCodeRecord;
  createPendingRecord(params: CreatePendingRecordParams): PendingAuthorizationRecord;
  createRefreshTokenRecord(params: CreateRefreshTokenRecordParams): RefreshTokenRecord;

  // Utility
  cleanup(): Promise<void>;
}

/**
 * PKCE utilities
 */
export function verifyPkce(codeVerifier: string, challenge: PkceChallenge): boolean {
  if (challenge.method !== 'S256') {
    return false;
  }

  // S256: BASE64URL(SHA256(code_verifier)) === code_challenge
  const hash = sha256Base64url(codeVerifier);
  return hash === challenge.challenge;
}

export function generatePkceChallenge(codeVerifier: string): PkceChallenge {
  const challenge = sha256Base64url(codeVerifier);
  return { challenge, method: 'S256' };
}

/** How often the in-memory store drops expired records. */
const IN_MEMORY_CLEANUP_INTERVAL_MS = 60_000;
/** Sign-ins the in-memory store keeps waiting at once; the oldest goes first. */
const MAX_IN_MEMORY_PENDING_AUTHORIZATIONS = 10_000;

/**
 * In-Memory Authorization Store
 *
 * Development/testing implementation. Data is lost on restart.
 * For production, use RedisAuthorizationStore.
 */
export class InMemoryAuthorizationStore implements AuthorizationStore {
  private codes = new Map<string, AuthorizationCodeRecord>();
  private pending = new Map<string, PendingAuthorizationRecord>();
  private refreshTokens = new Map<string, RefreshTokenRecord>();
  /** Revoked refresh token families, until every token they held has expired. */
  private revokedFamilies = new Map<string, number>();
  private readonly tokenProof = new RefreshTokenProof();
  private cleanupTimer?: ReturnType<typeof setInterval>;

  constructor() {
    this.cleanupTimer = setInterval(() => void this.cleanup(), IN_MEMORY_CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref?.();
  }

  /** Stop the cleanup timer. */
  dispose(): void {
    clearInterval(this.cleanupTimer);
    this.cleanupTimer = undefined;
  }

  generateCode(): string {
    return generateAuthorizationCode();
  }

  generateRefreshToken(): string {
    return generateRefreshTokenValue();
  }

  async storeAuthorizationCode(record: AuthorizationCodeRecord): Promise<void> {
    this.codes.set(record.code, record);
  }

  async getAuthorizationCode(code: string): Promise<AuthorizationCodeRecord | null> {
    const record = this.codes.get(code);
    if (!record) return null;

    // Check expiration
    if (Date.now() > record.expiresAt) {
      this.codes.delete(code);
      return null;
    }

    return record;
  }

  async markCodeUsed(code: string, issuedRefreshToken?: string): Promise<void> {
    const record = this.codes.get(code);
    if (issuedRefreshToken === undefined && !isRedeemableCode(record)) throw authorizationCodeRedeemedError();
    if (record) {
      record.used = true;
      if (issuedRefreshToken) record.refreshTokenFamilyId = this.refreshTokens.get(issuedRefreshToken)?.familyId;
    }
  }

  async deleteAuthorizationCode(code: string): Promise<void> {
    this.codes.delete(code);
  }

  async storePendingAuthorization(record: PendingAuthorizationRecord): Promise<void> {
    this.pending.set(record.id, record);
    for (const oldest of this.pending.keys()) {
      if (this.pending.size <= MAX_IN_MEMORY_PENDING_AUTHORIZATIONS) break;
      this.pending.delete(oldest);
    }
  }

  async getPendingAuthorization(id: string): Promise<PendingAuthorizationRecord | null> {
    const record = this.pending.get(id);
    if (!record) return null;

    // Check expiration
    if (Date.now() > record.expiresAt) {
      this.pending.delete(id);
      return null;
    }

    return record;
  }

  async updatePendingAuthorization(record: PendingAuthorizationRecord): Promise<void> {
    if (this.pending.has(record.id)) this.pending.set(record.id, record);
  }

  async deletePendingAuthorization(id: string): Promise<boolean> {
    return this.pending.delete(id);
  }

  async storeRefreshToken(record: RefreshTokenRecord): Promise<void> {
    this.refreshTokens.set(record.token, record);
  }

  async getRefreshToken(token: string): Promise<RefreshTokenRecord | null> {
    const record = this.refreshTokens.get(token);
    if (!record) return null;

    // Check expiration and revocation
    if (Date.now() > record.expiresAt || record.revoked || this.isFamilyRevoked(record.familyId)) {
      return null;
    }

    return record;
  }

  async revokeRefreshToken(token: string): Promise<void> {
    const record = this.refreshTokens.get(token);
    if (record) {
      record.revoked = true;
      if (record.familyId) await this.revokeRefreshTokenFamily(record.familyId);
    }
  }

  async revokeRefreshTokenFamily(familyId: string): Promise<void> {
    this.revokedFamilies.set(familyId, Date.now() + REFRESH_TOKEN_TTL_MS);
  }

  async revokeReusedRefreshToken(token: string, clientId: string): Promise<void> {
    const record = this.refreshTokens.get(token) ?? null;
    const familyId = reusedRefreshTokenFamily(record, token, clientId, this.tokenProof);
    if (familyId) await this.revokeRefreshTokenFamily(familyId);
  }

  async rotateRefreshToken(oldToken: string, newRecord: RefreshTokenRecord): Promise<void> {
    const record = this.refreshTokens.get(oldToken);
    if (!isRotatableRefreshToken(record) || this.isFamilyRevoked(record.familyId)) throw refreshTokenRedeemedError();
    record.revoked = true;
    record.rotatedAt = Date.now();

    continueGrant(record, newRecord);
    await this.storeRefreshToken(newRecord);
  }

  private isFamilyRevoked(familyId: string | undefined): boolean {
    return familyId !== undefined && (this.revokedFamilies.get(familyId) ?? 0) > Date.now();
  }

  async cleanup(): Promise<void> {
    const now = Date.now();

    // Clean expired codes
    for (const [code, record] of this.codes) {
      if (now > record.expiresAt) {
        this.codes.delete(code);
      }
    }

    // Clean expired pending authorizations
    for (const [id, record] of this.pending) {
      if (now > record.expiresAt) {
        this.pending.delete(id);
      }
    }

    // A revoked refresh token stays until it expires, so presenting it again still revokes its family
    for (const [token, record] of this.refreshTokens) {
      if (now > record.expiresAt) {
        this.refreshTokens.delete(token);
      }
    }

    for (const [familyId, until] of this.revokedFamilies) {
      if (now > until) this.revokedFamilies.delete(familyId);
    }
  }

  /**
   * Create an authorization code record with defaults.
   */
  createCodeRecord(params: CreateCodeRecordParams): AuthorizationCodeRecord {
    return buildCodeRecord(params);
  }

  /**
   * Create a pending authorization record with defaults.
   */
  createPendingRecord(params: CreatePendingRecordParams): PendingAuthorizationRecord {
    return buildPendingRecord(params);
  }

  /**
   * Create a refresh token record with defaults.
   */
  createRefreshTokenRecord(params: CreateRefreshTokenRecordParams): RefreshTokenRecord {
    const record = buildRefreshTokenRecord(params);
    return { ...record, token: this.tokenProof.addTo(record.token, record.clientId) };
  }
}

/** The three kinds of row an authorization store keeps. */
export type AuthorizationRowType = 'code' | 'pending' | 'refresh';

/** The field holding the value each record type is named after. */
const NAMED_BY: Record<AuthorizationRowType, 'code' | 'id' | 'token'> = {
  code: 'code',
  pending: 'id',
  refresh: 'token',
};

/** The fields a row leaves out of its record: the value it is named after, and the tokens a record up to 1.13 held. */
const LEFT_OUT: Record<AuthorizationRowType, readonly string[]> = {
  code: ['code', 'issuedRefreshToken'],
  pending: ['id'],
  refresh: ['token', 'previousToken'],
};

/** The value of the row that holds `record`: its JSON without a code or token a client could redeem. */
export function authorizationRowValue(type: AuthorizationRowType, record: object): string {
  const kept: Record<string, unknown> = { ...record };
  for (const field of LEFT_OUT[type]) delete kept[field];
  return JSON.stringify(kept);
}

/** The record the row of `id` holds, with `id` back in it; null for no row, or one that is not a JSON object. */
export function authorizationRecordOf<T>(type: AuthorizationRowType, row: string | null, id: string): T | null {
  if (row === null) return null;
  let kept: unknown;
  try {
    kept = JSON.parse(row);
  } catch {
    return null;
  }
  if (typeof kept !== 'object' || kept === null || Array.isArray(kept)) return null;
  return { ...kept, [NAMED_BY[type]]: id } as T;
}

/** How long a revoked refresh token family is remembered: as long as a token of it can live. */
export const REVOKED_FAMILY_TTL_SECONDS = REFRESH_TOKEN_TTL_MS / 1000;

/** Options of {@link RedisAuthorizationStore}. */
export interface RedisAuthorizationStoreOptions {
  /**
   * The secret the row names are derived from (see `StorageAuthorizationStoreOptions.keyHashSecret`): each row is
   * named `<namespace><type>:<HMAC-SHA256(k, value)>`. Keep it the same across restarts and instances.
   */
  keyHashSecret?: AuthorizationKeyHashSecret;
}

/**
 * Redis Authorization Store (placeholder)
 *
 * Production implementation using Redis for distributed storage. Each row is named by a keyed hash of the value a
 * client presents, and its value holds no code or refresh token (see {@link authorizationRowValue}). A row named by
 * the value, as up to 1.13, is not read. Every command touches one key, so it runs on a Redis Cluster.
 * TODO: Implement after in-memory store is validated.
 */
export class RedisAuthorizationStore implements AuthorizationStore {
  private readonly rowNames: AuthorizationRowNames;
  private readonly tokenProof: RefreshTokenProof;

  constructor(
    private readonly redis: any,
    private readonly namespace = 'oauth:',
    options: RedisAuthorizationStoreOptions = {},
  ) {
    this.rowNames = new AuthorizationRowNames(options.keyHashSecret);
    this.tokenProof = new RefreshTokenProof(options.keyHashSecret, undefined, 'RedisAuthorizationStore');
  }

  /** The row of `id`: named by the keyed hash of `id`. */
  private key(type: AuthorizationRowType, id: string): string {
    return `${this.namespace}${type}:${this.rowNames.name(id)}`;
  }

  private familyKey(familyId: string): string {
    return `${this.namespace}refresh-family:${familyId}`;
  }

  private async read<T>(type: AuthorizationRowType, id: string): Promise<T | null> {
    return authorizationRecordOf<T>(type, await this.redis.get(this.key(type, id)), id);
  }

  private async write<T extends { expiresAt: number }>(
    type: AuthorizationRowType,
    id: string,
    record: T,
    ...condition: 'XX'[]
  ): Promise<void> {
    const ttl = Math.max(Math.ceil((record.expiresAt - Date.now()) / 1000), 1);
    await this.redis.set(this.key(type, id), authorizationRowValue(type, record), 'EX', ttl, ...condition);
  }

  private async isFamilyRevoked(familyId: string | undefined): Promise<boolean> {
    return familyId !== undefined && (await this.redis.get(this.familyKey(familyId))) !== null;
  }

  generateCode(): string {
    return generateAuthorizationCode();
  }

  generateRefreshToken(): string {
    return generateRefreshTokenValue();
  }

  createCodeRecord(params: CreateCodeRecordParams): AuthorizationCodeRecord {
    return buildCodeRecord(params);
  }

  createPendingRecord(params: CreatePendingRecordParams): PendingAuthorizationRecord {
    return buildPendingRecord(params);
  }

  createRefreshTokenRecord(params: CreateRefreshTokenRecordParams): RefreshTokenRecord {
    const record = buildRefreshTokenRecord(params);
    return { ...record, token: this.tokenProof.addTo(record.token, record.clientId) };
  }

  async storeAuthorizationCode(record: AuthorizationCodeRecord): Promise<void> {
    await this.write('code', record.code, record);
  }

  async getAuthorizationCode(code: string): Promise<AuthorizationCodeRecord | null> {
    return this.read<AuthorizationCodeRecord>('code', code);
  }

  async markCodeUsed(code: string, issuedRefreshToken?: string): Promise<void> {
    if (issuedRefreshToken === undefined) {
      const claimed = await this.claim<AuthorizationCodeRecord>('code', code, isRedeemableCode, (record) => ({
        ...record,
        used: true,
      }));
      if (!claimed) throw authorizationCodeRedeemedError();
      return;
    }
    const record = await this.read<AuthorizationCodeRecord>('code', code);
    if (!record) return;
    const issued = issuedRefreshToken ? await this.read<RefreshTokenRecord>('refresh', issuedRefreshToken) : null;
    await this.write('code', code, { ...record, used: true, refreshTokenFamilyId: issued?.familyId });
  }

  async deleteAuthorizationCode(code: string): Promise<void> {
    await this.redis.del(this.key('code', code));
  }

  async storePendingAuthorization(record: PendingAuthorizationRecord): Promise<void> {
    await this.write('pending', record.id, record);
  }

  async getPendingAuthorization(id: string): Promise<PendingAuthorizationRecord | null> {
    return this.read<PendingAuthorizationRecord>('pending', id);
  }

  async updatePendingAuthorization(record: PendingAuthorizationRecord): Promise<void> {
    await this.write('pending', record.id, record, 'XX');
  }

  async deletePendingAuthorization(id: string): Promise<boolean> {
    return (await this.redis.del(this.key('pending', id))) === 1;
  }

  async storeRefreshToken(record: RefreshTokenRecord): Promise<void> {
    await this.write('refresh', record.token, record);
  }

  async getRefreshToken(token: string): Promise<RefreshTokenRecord | null> {
    const record = await this.read<RefreshTokenRecord>('refresh', token);
    if (!record || record.revoked || (await this.isFamilyRevoked(record.familyId))) return null;
    return record;
  }

  async revokeRefreshToken(token: string): Promise<void> {
    const record = await this.read<RefreshTokenRecord>('refresh', token);
    if (!record) return;
    if (!record.revoked) await this.write('refresh', token, { ...record, revoked: true });
    if (record.familyId) await this.revokeRefreshTokenFamily(record.familyId);
  }

  async revokeRefreshTokenFamily(familyId: string): Promise<void> {
    await this.redis.set(this.familyKey(familyId), 'revoked', 'EX', REVOKED_FAMILY_TTL_SECONDS);
  }

  async revokeReusedRefreshToken(token: string, clientId: string): Promise<void> {
    const record = await this.read<RefreshTokenRecord>('refresh', token);
    const familyId = reusedRefreshTokenFamily(record, token, clientId, this.tokenProof);
    if (familyId) await this.revokeRefreshTokenFamily(familyId);
  }

  async rotateRefreshToken(oldToken: string, newRecord: RefreshTokenRecord): Promise<void> {
    // The family is checked before the token is spent, so a lookup that fails leaves the token to try again
    const current = await this.read<RefreshTokenRecord>('refresh', oldToken);
    if (!isRotatableRefreshToken(current) || (await this.isFamilyRevoked(current.familyId))) {
      throw refreshTokenRedeemedError();
    }
    const claimed = await this.claim<RefreshTokenRecord>('refresh', oldToken, isRotatableRefreshToken, (record) =>
      replacedRefreshToken(record, this.tokenProof),
    );
    if (!claimed || (await this.isFamilySeenRevoked(claimed.familyId))) throw refreshTokenRedeemedError();
    continueGrant(claimed, newRecord);
    await this.storeRefreshToken(newRecord);
  }

  /** Once the token is spent, a failed lookup counts as no revocation: the successor is in the family anyway. */
  private async isFamilySeenRevoked(familyId: string | undefined): Promise<boolean> {
    try {
      return await this.isFamilyRevoked(familyId);
    } catch {
      return false;
    }
  }

  async cleanup(): Promise<void> {
    // Redis handles cleanup via TTL, nothing to do here
  }

  /**
   * Replace the record of `type:id` with `update(record)` while `isLive(record)`, and return the record it replaced.
   * The compare-and-delete lets one request win: null when the record is missing or not live, or another request
   * changed it first. The script and each command touch one key.
   */
  private async claim<T extends { expiresAt: number }>(
    type: 'code' | 'refresh',
    id: string,
    isLive: (record: T) => boolean,
    update: (record: T) => T,
  ): Promise<T | null> {
    const key = this.key(type, id);
    const row: string | null = await this.redis.get(key);
    const record = authorizationRecordOf<T>(type, row, id);
    if (!record || !isLive(record)) return null;
    if ((await this.redis.eval(COMPARE_AND_DELETE_SCRIPT, 1, key, row)) !== 1) return null;
    await this.write(type, id, update(record));
    return record;
  }
}
