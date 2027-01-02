/**
 * Federated Auth Session
 *
 * Manages state during multi-provider OAuth flows where a user needs to
 * authenticate with multiple upstream OAuth providers sequentially.
 *
 * Flow:
 * 1. User selects providers on federated login page
 * 2. System stores FederatedAuthSession with provider queue
 * 3. User is redirected to first provider's OAuth authorize endpoint
 * 4. After provider callback, tokens are stored and next provider is processed
 * 5. When all providers complete, FrontMCP JWT is issued
 */

import { randomUUID } from '@frontmcp/utils';

import { AuthFlowError } from '../errors/auth-internal.errors';
import { type ExistingGrant } from './authorization.store';
import { type GrantTimes } from './grant-times';
import { type PendingLoginState } from './pending-login';

/**
 * PKCE data for upstream provider OAuth flow
 */
export interface ProviderPkce {
  /** Code verifier (used in token exchange) */
  verifier: string;
  /** Code challenge (sent to authorize endpoint) */
  challenge: string;
  /** Challenge method (always S256) */
  method: 'S256';
}

/**
 * Token data received from an upstream provider
 */
export interface ProviderTokens {
  /** Access token */
  accessToken: string;
  /** Refresh token (if provided) */
  refreshToken?: string;
  /** Token expiration (epoch ms) */
  expiresAt?: number;
  /** Token type (usually 'Bearer') */
  tokenType?: string;
  /** Granted scopes */
  scopes?: string[];
  /** ID token (for OIDC providers) */
  idToken?: string;
}

/**
 * User info from an upstream provider
 */
export interface ProviderUserInfo {
  /** Subject identifier from provider */
  sub: string;
  /** The issuer of the verified ID token that named `sub`; absent when the userinfo endpoint named it. */
  issuer?: string;
  /** User email */
  email?: string;
  /** Display name */
  name?: string;
  /** Profile picture URL */
  picture?: string;
  /** Additional claims */
  claims?: Record<string, unknown>;
}

/**
 * Completed provider entry in the federated session
 */
export interface CompletedProvider {
  /** Provider ID */
  providerId: string;
  /** OAuth tokens from the provider */
  tokens: ProviderTokens;
  /** User info from the provider */
  userInfo?: ProviderUserInfo;
  /** Timestamp when provider auth completed */
  completedAt: number;
}

/**
 * Federated Auth Session state
 *
 * Stored during multi-provider OAuth flow to track progress
 */
export interface FederatedAuthSession {
  /** Unique session ID */
  id: string;

  /** Original pending auth ID (from /oauth/authorize request) */
  pendingAuthId: string;

  /** Client ID that initiated the auth flow */
  clientId: string;

  /** Redirect URI for final callback */
  redirectUri: string;

  /** Requested scopes for FrontMCP token */
  scopes: string[];

  /** Original state parameter from client */
  state?: string;

  /** Resource/audience for final token */
  resource?: string;

  /** User info (email, name) from initial login form */
  userInfo: {
    email?: string;
    name?: string;
    sub?: string;
    /** The issuer that named `sub`, when an upstream provider did; absent for the login form's subject. */
    subjectIssuer?: string;
    /** Who named `sub`: an upstream issuer, or this server; absent for an incremental grant from an older token. */
    subjectOrigin?: 'issuer' | 'server';
    /** False for an email typed on the sign-in page that no verifier checked. */
    emailVerified?: boolean;
  };

  /** The claims `authenticate()` returned for the user, which the minted token carries. */
  customClaims?: Record<string, unknown>;

  /** The credentials `authenticate()` returned, stored in the vault when the code is minted. */
  credentials?: PendingLoginState['credentials'];

  /** PKCE challenge for final FrontMCP token exchange */
  frontmcpPkce: {
    challenge: string;
    method: 'S256';
  };

  /** Queue of provider IDs remaining to auth */
  providerQueue: string[];

  /** Map of completed providers with their tokens */
  completedProviders: Map<string, CompletedProvider>;

  /** Providers that user declined/skipped */
  skippedProviders: string[];

  /** Currently active provider (being authenticated) */
  currentProviderId?: string;

  /** PKCE data for current provider's OAuth flow */
  currentProviderPkce?: ProviderPkce;

  /** State parameter for current provider's OAuth flow */
  currentProviderState?: string;

  /**
   * Anti-CSRF token of the consent screen, set when the screen is first shown
   * once every provider is linked. The consent submission must echo it: the
   * session id alone is not secret (it travels in every upstream `state`).
   */
  consentCsrf?: string;

  /**
   * SHA-256 of the sign-in binding cookie of the browser that started the
   * sign-in, copied from the pending authorization. The provider callback
   * refuses a browser that doesn't carry the matching cookie.
   */
  signinBinding?: string;

  /**
   * The `authorized_apps` grant the minted token carries, computed at the provider picker when incremental auth is
   * enabled. The provider callback leaves out the apps whose provider was declined.
   */
  authorizedAppIds?: string[];

  /** On an "authorize this app" link that asks for a sign-in: the user the link was made for, who must sign in. */
  incrementalSubject?: { sub: string; subjectIssuer?: string };

  /** On an "authorize this app" link: the grant it expands (see `PendingAuthorizationRecord.existingGrant`). */
  existingGrant?: ExistingGrant;

  /**
   * When the grant it completes started and its user signed in: the sign-in on this server, the provider's when the
   * provider names the user, or the grant an "authorize this app" link expands without a sign-in.
   */
  grantTimes?: GrantTimes;

  /** How the client authenticates at the token endpoint, from its registration when the authorization started. */
  clientAuthMethod?: string;

  /** The client's display name, from the pending authorization (see `PendingAuthorizationRecord.clientName`). */
  clientName?: string;

  /** Session creation timestamp */
  createdAt: number;

  /** Session expiration timestamp */
  expiresAt: number;
}

/**
 * Serializable version of FederatedAuthSession for storage
 */
export interface FederatedAuthSessionRecord {
  id: string;
  pendingAuthId: string;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state?: string;
  resource?: string;
  userInfo: {
    email?: string;
    name?: string;
    sub?: string;
    subjectIssuer?: string;
    subjectOrigin?: 'issuer' | 'server';
    emailVerified?: boolean;
  };
  customClaims?: Record<string, unknown>;
  credentials?: PendingLoginState['credentials'];
  frontmcpPkce: {
    challenge: string;
    method: 'S256';
  };
  providerQueue: string[];
  completedProviders: Array<[string, CompletedProvider]>;
  skippedProviders: string[];
  currentProviderId?: string;
  currentProviderPkce?: ProviderPkce;
  currentProviderState?: string;
  consentCsrf?: string;
  signinBinding?: string;
  authorizedAppIds?: string[];
  incrementalSubject?: { sub: string; subjectIssuer?: string };
  existingGrant?: ExistingGrant;
  grantTimes?: GrantTimes;
  clientAuthMethod?: string;
  clientName?: string;
  createdAt: number;
  expiresAt: number;
}

/**
 * Federated Auth Session Store Interface
 */
export interface FederatedAuthSessionStore {
  /** Store a federated auth session */
  store(session: FederatedAuthSession): Promise<void>;

  /** Get a federated auth session by ID */
  get(id: string): Promise<FederatedAuthSession | null>;

  /** Delete a federated auth session; true only for the call that removed it, so concurrent callers claim it once */
  delete(id: string): Promise<boolean>;

  /** Update a federated auth session that is still stored; never brings back one that `delete` removed */
  update(session: FederatedAuthSession): Promise<void>;
}

/**
 * Convert FederatedAuthSession to serializable record
 */
export function toSessionRecord(session: FederatedAuthSession): FederatedAuthSessionRecord {
  return {
    ...session,
    completedProviders: Array.from(session.completedProviders.entries()),
  };
}

/**
 * Convert serializable record back to FederatedAuthSession
 */
export function fromSessionRecord(record: FederatedAuthSessionRecord): FederatedAuthSession {
  return {
    ...record,
    completedProviders: new Map(record.completedProviders),
  };
}

/**
 * Parameters for creating a federated auth session
 */
export interface FederatedAuthSessionCreateParams {
  pendingAuthId: string;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state?: string;
  resource?: string;
  userInfo: FederatedAuthSession['userInfo'];
  /** The claims `authenticate()` returned (see `FederatedAuthSession.customClaims`). */
  customClaims?: FederatedAuthSession['customClaims'];
  /** The credentials `authenticate()` returned (see `FederatedAuthSession.credentials`). */
  credentials?: FederatedAuthSession['credentials'];
  frontmcpPkce: { challenge: string; method: 'S256' };
  providerIds: string[];
  /** SHA-256 of the sign-in binding cookie, from the pending authorization. */
  signinBinding?: string;
  /** The `authorized_apps` grant (see `FederatedAuthSession.authorizedAppIds`). */
  authorizedAppIds?: string[];
  /** The user who must sign in (see `FederatedAuthSession.incrementalSubject`). */
  incrementalSubject?: { sub: string; subjectIssuer?: string };
  /** The grant it expands (see `FederatedAuthSession.existingGrant`). */
  existingGrant?: ExistingGrant;
  /** The times of its grant (see `FederatedAuthSession.grantTimes`). */
  grantTimes?: GrantTimes;
  /** How the client authenticates (see `FederatedAuthSession.clientAuthMethod`). */
  clientAuthMethod?: string;
  /** The client's display name (see `FederatedAuthSession.clientName`). */
  clientName?: string;
}

/** Sessions the in-memory store keeps at once, as many as it keeps sign-ins waiting; the oldest goes first. */
const MAX_IN_MEMORY_SESSIONS = 10_000;

/**
 * In-Memory Federated Auth Session Store
 *
 * Development/testing implementation for federated auth session storage. It keeps at most 10,000 sessions.
 */
export class InMemoryFederatedAuthSessionStore implements FederatedAuthSessionStore {
  private readonly sessions = new Map<string, FederatedAuthSessionRecord>();

  /** Default TTL for sessions (15 minutes) */
  private readonly sessionTtlMs = 15 * 60 * 1000;

  /** Cleanup interval timer */
  private cleanupTimer?: ReturnType<typeof setInterval>;

  constructor() {
    // Start cleanup timer
    this.cleanupTimer = setInterval(() => {
      void this.cleanup();
    }, 60000);

    if (this.cleanupTimer.unref) {
      this.cleanupTimer.unref();
    }
  }

  async store(session: FederatedAuthSession): Promise<void> {
    const record = toSessionRecord(session);
    this.sessions.set(session.id, record);
    for (const oldest of this.sessions.keys()) {
      if (this.sessions.size <= MAX_IN_MEMORY_SESSIONS) break;
      this.sessions.delete(oldest);
    }
  }

  async get(id: string): Promise<FederatedAuthSession | null> {
    const record = this.sessions.get(id);
    if (!record) {
      return null;
    }

    // Check expiration
    if (Date.now() > record.expiresAt) {
      this.sessions.delete(id);
      return null;
    }

    return fromSessionRecord(record);
  }

  async delete(id: string): Promise<boolean> {
    return this.sessions.delete(id);
  }

  async update(session: FederatedAuthSession): Promise<void> {
    if (!this.sessions.has(session.id)) return;
    this.sessions.set(session.id, toSessionRecord(session));
  }

  /**
   * Clean up expired sessions
   */
  async cleanup(): Promise<void> {
    const now = Date.now();
    for (const [id, record] of this.sessions) {
      if (now > record.expiresAt) {
        this.sessions.delete(id);
      }
    }
  }

  /**
   * Stop the cleanup timer
   */
  dispose(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }

  /**
   * Create a new federated auth session
   */
  createSession(params: FederatedAuthSessionCreateParams): FederatedAuthSession {
    const now = Date.now();
    return {
      id: randomUUID(),
      pendingAuthId: params.pendingAuthId,
      clientId: params.clientId,
      redirectUri: params.redirectUri,
      scopes: params.scopes,
      state: params.state,
      resource: params.resource,
      userInfo: params.userInfo,
      ...(params.customClaims && { customClaims: params.customClaims }),
      ...(params.credentials && { credentials: params.credentials }),
      frontmcpPkce: params.frontmcpPkce,
      providerQueue: [...params.providerIds],
      completedProviders: new Map(),
      skippedProviders: [],
      signinBinding: params.signinBinding,
      authorizedAppIds: params.authorizedAppIds,
      ...(params.incrementalSubject && { incrementalSubject: params.incrementalSubject }),
      ...(params.existingGrant && { existingGrant: params.existingGrant }),
      ...(params.grantTimes && { grantTimes: params.grantTimes }),
      clientAuthMethod: params.clientAuthMethod,
      clientName: params.clientName,
      createdAt: now,
      expiresAt: now + this.sessionTtlMs,
    };
  }

  /**
   * Get count (for testing/monitoring)
   */
  get size(): number {
    return this.sessions.size;
  }

  /**
   * Clear all sessions (for testing)
   */
  clear(): void {
    this.sessions.clear();
  }
}

/**
 * Create a new federated auth session object
 *
 * This is a standalone factory function that creates a FederatedAuthSession
 * without requiring a store instance. Use this for type-safe session creation.
 *
 * @param params Session parameters
 * @param ttlMs Session TTL in milliseconds (default: 15 minutes)
 */
export function createFederatedAuthSession(
  params: FederatedAuthSessionCreateParams,
  ttlMs = 15 * 60 * 1000,
): FederatedAuthSession {
  const now = Date.now();
  return {
    id: randomUUID(),
    pendingAuthId: params.pendingAuthId,
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    scopes: params.scopes,
    state: params.state,
    resource: params.resource,
    userInfo: params.userInfo,
    ...(params.customClaims && { customClaims: params.customClaims }),
    ...(params.credentials && { credentials: params.credentials }),
    frontmcpPkce: params.frontmcpPkce,
    providerQueue: [...params.providerIds],
    completedProviders: new Map(),
    skippedProviders: [],
    signinBinding: params.signinBinding,
    authorizedAppIds: params.authorizedAppIds,
    ...(params.incrementalSubject && { incrementalSubject: params.incrementalSubject }),
    ...(params.existingGrant && { existingGrant: params.existingGrant }),
    ...(params.grantTimes && { grantTimes: params.grantTimes }),
    clientAuthMethod: params.clientAuthMethod,
    clientName: params.clientName,
    createdAt: now,
    expiresAt: now + ttlMs,
  };
}

/**
 * Helper to check if all providers have been authenticated
 */
export function isSessionComplete(session: FederatedAuthSession): boolean {
  return session.providerQueue.length === 0 && !session.currentProviderId;
}

/**
 * Helper to get the next provider to authenticate
 */
export function getNextProvider(session: FederatedAuthSession): string | undefined {
  if (session.currentProviderId) {
    return session.currentProviderId;
  }
  return session.providerQueue[0];
}

/**
 * Helper to mark current provider as complete and move to next
 */
export function completeCurrentProvider(
  session: FederatedAuthSession,
  tokens: ProviderTokens,
  userInfo?: ProviderUserInfo,
): void {
  if (!session.currentProviderId) {
    throw new AuthFlowError('No current provider to complete', 'AUTH_FLOW_ERROR');
  }

  // Store completed provider
  session.completedProviders.set(session.currentProviderId, {
    providerId: session.currentProviderId,
    tokens,
    userInfo,
    completedAt: Date.now(),
  });

  // Clear current provider
  session.currentProviderId = undefined;
  session.currentProviderPkce = undefined;
  session.currentProviderState = undefined;
}

/**
 * Helper to start authentication with next provider
 */
export function startNextProvider(session: FederatedAuthSession, pkce: ProviderPkce, state: string): string {
  if (session.currentProviderId) {
    throw new AuthFlowError('Cannot start next provider while current is in progress', 'AUTH_FLOW_ERROR');
  }

  if (session.providerQueue.length === 0) {
    throw new AuthFlowError('No more providers in queue', 'AUTH_FLOW_ERROR');
  }

  // Pop from queue and set as current
  const providerId = session.providerQueue.shift();
  if (!providerId) {
    throw new AuthFlowError('No more providers in queue', 'AUTH_FLOW_ERROR');
  }
  session.currentProviderId = providerId;
  session.currentProviderPkce = pkce;
  session.currentProviderState = state;

  return providerId;
}
