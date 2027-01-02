import {
  anonymousScopesOf,
  asksForConnectCode,
  assertionGrantAudience,
  AssertionGrantIssuerNotPinnedError,
  AssertionGrantStartupError,
  AuthoritiesContextBuilder,
  CimdClientAssertionError,
  claimWagKey,
  CLIENT_PROOF_CLAIM,
  clientAssertionIssuers,
  clientAuthMethodToRecord,
  clientProofOf,
  clientSubjectOf,
  createSecureStore,
  createTokenStorageAdapter,
  DcrClientRegistry,
  decodeJwtPayloadSafe,
  deriveAuthorizationId,
  detectPrincipal,
  discoversRemoteEndpoints,
  DpopProofError,
  findAuthoritiesRuleProblems,
  grantHasEnded,
  grantScopes,
  grantSubjectOf,
  grantTimeClaims,
  grantTimesOf,
  idJagClaimsSayWhoseUser,
  idJagEntryKeys,
  idJagEntryOf,
  IdJagIssuers,
  IdJagRedeemer,
  idJagTenantSetupProblem,
  incrementalAuthRequiresSignIn,
  InMemoryAuthorizationStore,
  InMemoryConsentStore,
  InMemoryFederatedAuthSessionStore,
  InMemoryOrchestratedTokenStore,
  isAssertionGrantAddressPinned,
  isAssertionGrantToken,
  isGrantRedeemedError,
  isIdJagToken,
  isOwnResource,
  isPersistentTokenStorage,
  isRecordOfAssertionGrant,
  isRedisTokenStorage,
  isReservedJwtClaim,
  isReservedPersonSubject,
  isSqliteTokenStorage,
  issuerSubjectIdentifier,
  isTemporaryRefusal,
  JwksService,
  JWT_BEARER_GRANT_TYPE,
  LocalTokenKeys,
  machineClientOf,
  mayIssuerNameTenant,
  mayNameTokenEndpoint,
  meetsRecordedClientAuth,
  prepareAssertionReplayStore,
  prepareSingleUseStore,
  PROVIDER_RENEWAL_TIMEOUT_MS,
  providerAddressProblem,
  providerNamesOtherIssuers,
  redeemsIdJags,
  refreshTokenFamilyOfCode,
  requiresSignedInBrowser,
  reservePrincipalClaims,
  resolveUpstreamClient,
  scopesStillGranted,
  serverSubjectIdentifier,
  SessionCredentialVault,
  SessionRateLimiter,
  signInIssuerNamed,
  StorageAuthorizationStore,
  StorageConsentStore,
  StorageFederatedAuthSessionStore,
  StorageOrchestratedTokenStore,
  SUBJECT_ID_CLAIM,
  subjectIdIssuerOf,
  TOKEN_ENDPOINT_AUDIENCE_CLIENTS,
  tokenStorageKeyHashSecret,
  tokenVerifyFailureOf,
  unforwardedTenantClaim,
  unverifiedLocalSignIn,
  vaultSecretFromEnv,
  verifyClientAssertion,
  verifyDpopProof,
  verifyPkce,
  WagRegistry,
  wagRegistryMacKey,
  withRenewalLocks,
  type AssertionGrantsOptions,
  type AuthoritiesClaimsMapping,
  type AuthorizationStore,
  type ClientAssertionAddress,
  type ClientAssertionCheck,
  type ClientAssertionInput,
  type ClientAssertionsConfig,
  type ConsentStore,
  type DcrRegistryConfig,
  type DpopOptions,
  type FederatedAuthSessionStore,
  type GrantSubject,
  type GrantSubjectPolicy,
  type GrantTimes,
  type IdJagClientCheck,
  type IdJagGrantEntry,
  type IdJagOwnerCheck,
  type IdJagRedemptionRequest,
  type IdJagTokenCheck,
  type IdJagTokenError,
  type IdJagTokenState,
  type JSONWebKeySet,
  type LocalSigningKeyConfig,
  type MachineClientRef,
  type PresentedClientSecret,
  type RegisteredClient,
  type SecureStoreBackend,
  type SecureStoreConfig,
  type SubjectOrigin,
  type TenantForwardingOptions,
  type TenantResolver,
  type TokenRefreshCallback,
  type TokenStorageConfig,
  type OrchestratedTokenStore as TokenStore,
  type UnverifiedSignInOptions,
  type VerifiedClientAssertion,
  type VerifyResult,
  type WagStore,
} from '@frontmcp/auth';
import {
  acceptsIssuingServer,
  ISSUING_SERVER_CLAIM,
  issuingServerClaim,
  TokenNotAvailableError,
} from '@frontmcp/auth/schemas';
import { createGuardManager, type GuardManager, type RateLimitResult } from '@frontmcp/guard';
import {
  createNamespacedStorage,
  fetchWithoutRedirect,
  getEnv,
  getRuntimeContext,
  isProduction,
  MemoryStorageAdapter,
  randomBytes,
  randomUUID,
  readTextWithLimit,
  secretFromEnv,
  shownAddress,
  trimTrailing,
  type StorageAdapter,
} from '@frontmcp/utils';

import {
  computeIssuer,
  computeResource,
  defaultHttpPort,
  FlowControl,
  FrontMcpAuth,
  getPinnedPublicUrl,
  httpRespond,
  ProviderScope,
  resourceUriMatches,
  type AuthOptionsInput,
  type EventSubscriber,
  type FrontMcpLogger,
  type JWK,
  type ScopeEntry,
  type ServerRequest,
} from '../../common';
import {
  isLocalMode,
  isOrchestratedMode,
  isPublicMode,
  isRemoteMode,
  type LocalAuthOptions,
  type PublicAuthOptions,
  type RemoteAuthOptions,
  type StaticAuthOptions,
} from '../../common/types/options/auth';
import { serverKeyPart } from '../../common/utils/server-keys.utils';
import { getVercelProductionUrl } from '../../common/utils/vercel-url.utils';
import { installContextExtensions } from '../../context/context-extension';
import { requestClientIp } from '../../context/frontmcp-context-storage';
import { AuthConfigurationError, JwtSecretRequiredError, JwtSecretWeakError } from '../../errors';
import { addressPathEndsWith, oauthBasePath } from '../../flows/flow.http-path';
import { FrontMcpConfig } from '../../front-mcp/front-mcp.tokens';
import { isManifestMode } from '../../front-mcp/manifest-mode.flag';
import { requestTextForLog } from '../../logger/request-text';
import { signInIdHash } from '../../logger/session-id-hash';
import type ProviderRegistry from '../../provider/provider.registry';
import { normalizeHost } from '../../server/security/host-validation';
import { allowedHostsFromEnv } from '../../server/security/resolve-allowed-hosts';
import { importWithRequireFallback } from '../../utils/dynamic-import.utils';
import { fetchWithinOrigin } from '../../utils/same-origin-fetch.utils';
import { isIncrementalAuthEnabled } from '../authorized-apps.utils';
import { CimdService } from '../cimd';
import { createCredentialsProviders } from '../credentials';
import { credentialsContextExtension } from '../credentials/credentials.context-extension';
import { oauthFlows } from '../flows/oauth-flows';
import SessionVerifyFlow from '../flows/session.verify.flow';
import { wellKnownAsFlow, wellKnownJwksFlow, wellKnownPrmFlow } from '../flows/well-known-flows';
import { createSecureStoreProviders } from '../secure-store';
import { secureStoreContextExtension } from '../secure-store/secure-store.context-extension';
import { isShortForHs256, MIN_HS256_SECRET_BYTES } from '../signing-secret';
import { checkedAllowedHosts } from '../transparent-audience';
import { layoutScopeOf, userStoreIssuerOf, type ServerAuthLayout } from '../user-store-issuer';
import { noteUnboundConnectLinks } from '../vault/auth-providers.connect';
import type { WagRedeemer, WagRedemptionRequest, WagRedemptionResult } from '../wag/wag-redeemer';

let wagModules: Promise<typeof import('../wag/wag-modules')> | undefined;

/** The WAG redemption modules, loaded by a server with a wag entry rather than when the SDK loads. */
function loadWagModules(): Promise<typeof import('../wag/wag-modules')> {
  wagModules ??= import('../wag/wag-modules.js').catch((error: unknown) => {
    wagModules = undefined;
    throw error;
  });
  return wagModules;
}

let jose: Promise<typeof import('jose')> | undefined;

/** `jose`, loaded with the first token this server signs or verifies rather than when the SDK loads. */
function loadJose(): Promise<typeof import('jose')> {
  jose ??= importWithRequireFallback(
    () => import('jose'),
    () => require('jose') as typeof import('jose'),
  ).catch((error: unknown) => {
    jose = undefined;
    throw error;
  });
  return jose;
}

/**
 * Options type for LocalPrimaryAuth - can be public, orchestrated local, or orchestrated remote
 */
export type LocalPrimaryAuthOptions = PublicAuthOptions | StaticAuthOptions | LocalAuthOptions | RemoteAuthOptions;

// Lazily generated and memoized so importing this module has NO side effects —
// V8-isolate runtimes (Cloudflare Workers) forbid generating random values in
// global/module-eval scope. The constructor (which runs while a Scope is built,
// inside a request handler on Workers) calls this, where random is allowed.
/** How many clients the log names for signing for the token endpoint, once each. */
const MAX_NOTED_CLIENTS = 1000;

let defaultNoAuthSecret: Uint8Array | undefined;
function getDefaultNoAuthSecret(): Uint8Array {
  if (!defaultNoAuthSecret) {
    defaultNoAuthSecret = randomBytes(32);
  }
  return defaultNoAuthSecret;
}

/**
 * User information for JWT claims
 */
export interface UserInfo {
  sub: string;
  /** The issuer that named `sub`, when an upstream provider named it: the token names it in `sub_id` (RFC 9493). */
  subjectIssuer?: string;
  /** Who named `sub`: an upstream issuer, or this server (`sub_id` of the `opaque` format); unknown for older grants. */
  subjectOrigin?: SubjectOrigin;
  email?: string;
  name?: string;
  picture?: string;
  roles?: string[];
}

/**
 * Token response from the token endpoint
 */
export interface TokenResponse {
  access_token: string;
  /** `DPoP` for a token bound to the client's DPoP key (RFC 9449 §5). */
  token_type: 'Bearer' | 'DPoP';
  expires_in: number;
  refresh_token?: string;
  scope?: string;
  /** The resource the token is for, where the answer names it: for an ID-JAG (draft §4.4.1). */
  resource?: string;
}

/**
 * Consent and federated login metadata for JWT claims
 */
export interface ConsentMetadata {
  selectedToolIds?: string[];
  selectedProviderIds?: string[];
  skippedProviderIds?: string[];
  consentEnabled?: boolean;
  federatedLoginUsed?: boolean;
  /**
   * Progressive/Incremental authorization: the set of app IDs this token grants
   * access to. ONLY emitted when `incrementalAuth` is enabled for the scope —
   * its presence turns on app-level gating in `checkToolAuthorization`, so it is
   * deliberately omitted for non-incremental setups to preserve the historical
   * allow-all behavior. Embedded as the `authorized_apps` claim by
   * {@link LocalPrimaryAuth.signAccessToken}.
   */
  authorizedAppIds?: string[];
  /**
   * Custom claims from a local `authenticate` verifier (Checkpoint 3a). Merged
   * into the access token by {@link LocalPrimaryAuth.signAccessToken} with a
   * reserved-claim guard so they can never clobber sub/iss/exp/etc.
   */
  customClaims?: Record<string, unknown>;
}

/**
 * Extended token response from upstream providers (includes id_token)
 */
export interface UpstreamTokenResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  id_token?: string;
}

/** What {@link LocalPrimaryAuth.grantsRedeemedFor} answers. */
export interface RedeemedGrants {
  clientCredentials: boolean;
  idJag: boolean;
  wag: boolean;
  /** Whether a registered client of one of these grants authenticates with `private_key_jwt`. */
  keyClients: boolean;
}

/**
 * Provider configuration for upstream OAuth providers
 */
export interface UpstreamProviderConfig {
  /** Provider ID */
  id: string;
  /** Display name */
  name: string;
  /** Authorization endpoint */
  authorizationEndpoint: string;
  /** Token endpoint */
  tokenEndpoint: string;
  /** User info endpoint (optional) */
  userInfoEndpoint?: string;
  /** JWKS URI for ID token validation (optional) */
  jwksUri?: string;
  /** Inline JWKS for ID token validation (optional; wins over `jwksUri`). */
  jwks?: JSONWebKeySet;
  /** Client ID */
  clientId: string;
  /** Client secret (for confidential clients) */
  clientSecret?: string;
  /** Default scopes to request */
  scopes: string[];
  /** The provider checks the addresses of its accounts, whether or not it says so (`email_verified`). */
  verifiesEmail?: boolean;
  /** Callback URL for this provider */
  callbackUrl: string;
  /**
   * The provider's issuer identifier, as recorded at configuration time.
   *
   * Used for two things added by MCP 2026-07-28:
   * - RFC 9207 validation — an `iss` present on the authorization response MUST
   *   match this before the code is redeemed (SEP-2468).
   * - Credential scoping — persisted client credentials are keyed by issuer and
   *   MUST NOT be reused with a different authorization server (SEP-2352).
   *
   * Optional because a provider may be configured by raw endpoints alone; when
   * absent the `iss` check is skipped (the parameter is only SHOULD-sent), and
   * the provider's `id_token` is not used for identity (its `iss` can't be
   * checked), unless `verifyIssuer` is explicitly `false`.
   */
  issuer?: string;
  /** Other issuer values this provider legitimately uses (`providerConfig.additionalIssuers`). */
  additionalIssuers?: string[];
  /** `false` turns off the issuer checks for this provider (`providerConfig.verifyIssuer`). */
  verifyIssuer?: boolean;
}

/**
 * Normalize an issuer identifier for comparison.
 *
 * Issuer identifiers are URLs, so `https://idp.example.com` and
 * `https://idp.example.com/` denote the same issuer.
 */
function normalizeIssuer(value: string): string {
  return trimTrailing(value, '/');
}

/** How long a provider may take for a token or a user, to the end of its answer, and how large that may be. */
const PROVIDER_ANSWER_TIMEOUT_MS = 30_000;
const MAX_PROVIDER_ANSWER_BYTES = 1_048_576;

interface ProviderError {
  error?: string;
  error_description?: string;
}

/** The JSON a provider answers with. */
async function readProviderAnswer<T>(response: Response): Promise<T> {
  return JSON.parse(await readTextWithLimit(response, MAX_PROVIDER_ANSWER_BYTES)) as T;
}

/** The endpoints remote mode reads from its provider's metadata (`providerConfig.discoveryEnabled`). */
interface RemoteProviderEndpoints {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userInfoEndpoint?: string;
  jwksUri?: string;
}

/**
 * The endpoints of the authorization server `provider` names, from the first RFC 8414 or OpenID metadata document
 * whose `issuer` is `provider`. An endpoint must be https, unless `provider` itself is http (a development server).
 *
 * @throws When no such document is found, so a server asked to discover its provider never starts without it.
 */
async function discoverRemoteProviderEndpoints(provider: string): Promise<RemoteProviderEndpoints> {
  const issuer = normalizeIssuer(provider);
  const url = new URL(issuer);
  const path = url.pathname === '/' ? '' : url.pathname;
  const candidates = [
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${url.origin}/.well-known/openid-configuration${path}`,
    `${issuer}/.well-known/openid-configuration`,
  ];
  const insecureAllowed = url.protocol === 'http:';
  const endpoint = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'https:' || (insecureAllowed && parsed.protocol === 'http:') ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const problems: string[] = [];
  for (const candidate of [...new Set(candidates)]) {
    let metadata: Record<string, unknown> | undefined;
    try {
      const response = await fetchWithoutRedirect(candidate, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      metadata = response.ok ? await readProviderAnswer<Record<string, unknown>>(response) : undefined;
    } catch {
      metadata = undefined;
    }
    if (!metadata || typeof metadata['issuer'] !== 'string') {
      problems.push(`${candidate}: no metadata`);
      continue;
    }
    if (normalizeIssuer(metadata['issuer']) !== issuer) {
      problems.push(`${candidate}: its issuer is "${metadata['issuer']}"`);
      continue;
    }
    const authorizationEndpoint = endpoint(metadata['authorization_endpoint']);
    const tokenEndpoint = endpoint(metadata['token_endpoint']);
    if (!authorizationEndpoint || !tokenEndpoint) {
      problems.push(`${candidate}: no usable authorization_endpoint and token_endpoint`);
      continue;
    }
    return {
      authorizationEndpoint,
      tokenEndpoint,
      userInfoEndpoint: endpoint(metadata['userinfo_endpoint']),
      jwksUri: endpoint(metadata['jwks_uri']),
    };
  }
  throw new Error(`Remote mode: no authorization server metadata for ${provider} (${problems.join('; ')})`);
}

/**
 * Validate an RFC 9207 `iss` authorization-response parameter.
 *
 * MCP 2026-07-28 (SEP-2468) makes this a client-side MUST: when the
 * authorization server returns `iss`, it has to match the issuer recorded for
 * the provider before the code is redeemed. Without it a mix-up attack can
 * swap in a code minted by a different (attacker-controlled) AS.
 *
 * A missing `iss` is accepted — the AS is only SHOULD-required to send it, so
 * rejecting would break every AS that has not adopted RFC 9207 yet.
 */
export function validateAuthorizationIssuer(
  received: string | undefined,
  expected: string | undefined,
  /** Other issuer values the provider is configured to use. */
  additional: readonly string[] = [],
): { ok: true } | { ok: false; reason: string } {
  if (received === undefined) return { ok: true };
  if (!expected) return { ok: true };

  const accepted = [expected, ...additional].map(normalizeIssuer);
  if (!accepted.includes(normalizeIssuer(received))) {
    return {
      ok: false,
      reason: `Authorization response issuer "${received}" does not match the configured issuer "${expected}"`,
    };
  }
  return { ok: true };
}

/**
 * Whether a token's `aud` (a string or a list) names one of the protected
 * resources `expected`, comparing RFC 8707 resource URIs (scheme/host case,
 * default ports and a trailing slash don't matter). A token without `aud` never
 * does, and neither does any token when `expected` is empty.
 */
function audienceMatchesResource(aud: unknown, expected: string | readonly string[]): boolean {
  const audiences = typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud : [];
  const resources = typeof expected === 'string' ? [expected] : expected;
  return audiences.some(
    (value) => typeof value === 'string' && resources.some((resource) => resourceUriMatches(value, resource)),
  );
}

/** The origin of an absolute URL, or `undefined` for anything that isn't one. */
function originOf(value: string): string | undefined {
  try {
    const origin = new URL(value).origin;
    return origin === 'null' ? undefined : origin;
  } catch {
    return undefined;
  }
}

/** The part of an absolute URL after its authority, as written: its path and query, or '' when it has none. */
function pathAfterAuthority(url: string): string {
  const authorityStart = url.indexOf('://') + 3;
  const pathStart = url.indexOf('/', authorityStart);
  if (pathStart === -1) return '';
  return url.slice(pathStart);
}

/** The normalized host of an absolute URL, or `undefined` for anything that isn't one. */
function hostOf(value: string): string | undefined {
  try {
    return normalizeHost(new URL(value).host);
  } catch {
    return undefined;
  }
}

/** A listed host as an issuer's host is spelled: normalized, with an IP address in its canonical form. */
function canonicalListedHost(host: string): string {
  const normalized = normalizeHost(host);
  try {
    return normalizeHost(new URL(`http://${normalized}`).host);
  } catch {
    return normalized;
  }
}

/** Whether the host of an issuer URL is one of `hosts`, compared in canonical form. */
function isHostListed(issuer: string, hosts: readonly string[] | undefined): boolean {
  const issuerHost = hostOf(issuer);
  if (issuerHost === undefined || !hosts) return false;
  return hosts.some((host) => canonicalListedHost(host) === issuerHost);
}

export class LocalPrimaryAuth extends FrontMcpAuth<LocalPrimaryAuthOptions> {
  readonly host: string;
  readonly port: number;
  /** The boot-time issuer: the configured one, else this server's listener address (see {@link issuerFor}). */
  readonly issuer: string;
  /** Whether `FRONTMCP_PUBLIC_HOST` names the boot-time issuer's host, pinning it for every request. */
  private readonly publicHostPinned: boolean;
  /** This server's `info.name`, which the tokens it issues name as their issuing server. */
  private readonly serverName: string | undefined;
  readonly keys: JWK[] = [];
  readonly secret: Uint8Array;
  /** Whether {@link secret} is the configured `JWT_SECRET`, not the random per-process fallback. */
  private readonly secretConfigured: boolean;
  readonly logger: FrontMcpLogger;
  private readonly jwks = new JwksService();
  private tokenKeysImpl?: LocalTokenKeys;
  private cimdService: CimdService | undefined;

  /**
   * Token storage backend selected from `options.tokenStorage`.
   * - `'memory'` / undefined → in-memory stores (default; lost on restart).
   * - `{ redis }` / `{ sqlite }` → adapter-backed stores that survive restart.
   *
   * The three stores below are constructed in-memory synchronously in the
   * constructor (preserving the exact legacy default behavior). When a
   * persistent backend is configured, {@link initializeStores} swaps in the
   * StorageAdapter-backed implementations during async `initialize()`, before
   * the server signals ready.
   */
  private readonly tokenStorage: TokenStorageConfig | undefined;

  /** OAuth authorization-code / pending / refresh-token store. */
  private authorizationStoreImpl?: AuthorizationStore;

  /** Federated auth session store for multi-provider flows. */
  private federatedSessionStoreImpl?: FederatedAuthSessionStore;

  /** Token store for upstream provider tokens. */
  private orchestratedTokenStoreImpl?: TokenStore;

  /** Remembered per-(user, client) consent selections (`rememberConsent`). */
  private consentStoreImpl?: ConsentStore;

  /** The clients each user approved on remote mode's approval page, per (user, client). */
  private clientApprovalStoreImpl?: ConsentStore;

  /**
   * Local-AS Dynamic Client Registration registry (#462). Seeded with any
   * `dcr.clients` at construction so the authorize/token flows accept those
   * pre-registered clients without a DCR round-trip, and mutated by
   * `POST /oauth/register`. Always present (empty when no `dcr` is configured).
   */
  private dcrClientRegistryImpl?: DcrClientRegistry;

  /** Storage adapter backing the persistent stores (kept for disposal). */
  private storageAdapter?: StorageAdapter;

  /** See {@link failedAttempts}: made with the first attempt, so a server nobody signs in at does not load it. */
  private failedAttemptsImpl?: SessionRateLimiter;

  /** Closes each storage this instance opened (persistent, vault, replay guard, secure store), on scope dispose. */
  private readonly storageClosers: Array<() => Promise<void>> = [];
  /** Whether the empty `VAULT_SECRET` warning was logged. */
  private emptyVaultSecretNoted = false;
  private readonly tokenEndpointAudienceNoted = new Set<string>();

  /**
   * Replay guard for incremental-authorization tickets (GHSA-2c4g-9c8x-6m8g).
   * Shares the persistent adapter when one is configured so the guard holds
   * across a distributed deployment; falls back to a dedicated in-memory
   * adapter, matching how the credential vault selects its backing store.
   *
   * Holds the in-flight PROMISE, not the resolved adapter: two concurrent
   * claims for the same ticket must not each build their own store, or each
   * would write and read back its own nonce and both would win.
   */
  private ticketReplayStorage?: Promise<StorageAdapter>;
  private idJagRedeemerImpl?: IdJagRedeemer;
  private idJagIssuersImpl?: IdJagIssuers;

  /**
   * Per-session encrypted credential vault (Checkpoint 3b). Backs
   * `this.credentials` in tools and persists `authenticate()` credentials.
   * Constructed in {@link initialize} once the storage backend is known.
   */
  private credentialVaultImpl?: SessionCredentialVault;

  /** Per-session encrypted credential vault (Checkpoint 3b), if enabled. */
  /** The issuer `this.credentials` and the secure store keep this scope's own users under (`userStoreIssuerOf`). */
  get userStoreIssuer(): string | undefined {
    let config: ServerAuthLayout;
    try {
      config = this.providers.get(FrontMcpConfig);
    } catch {
      config = { auth: this.options as AuthOptionsInput, apps: [] };
    }
    return userStoreIssuerOf(config, layoutScopeOf(this.scope), this.issuer);
  }

  get credentialVault(): SessionCredentialVault | undefined {
    return this.credentialVaultImpl;
  }

  /**
   * General session-scoped secure-secret store backend (#470). Backs
   * `this.secureStore` in tools. Constructed in {@link initialize} from
   * `auth.secureStore`; defaults to an in-memory, AES-256-GCM-encrypted backing.
   */
  private secureStoreBackendImpl?: SecureStoreBackend;

  /** General secure-store backend (#470), if enabled. */
  get secureStoreBackend(): SecureStoreBackend | undefined {
    return this.secureStoreBackendImpl;
  }

  /** The keys this server signs and verifies its own tokens with: `signKey`, else HS256 with {@link secret}. */
  private get tokenKeys(): LocalTokenKeys {
    if (!this.tokenKeysImpl) {
      this.tokenKeysImpl = LocalTokenKeys.fromConfig(
        this.signingConfig(this.options),
        this.secret,
        isPublicMode(this.options) ? 'auth' : 'auth.local',
      );
      this.jwks.setPublicJwks(this.tokenKeysImpl.publicJwks);
    }
    return this.tokenKeysImpl;
  }

  /** OAuth authorization-code / pending / refresh-token store. */
  get authorizationStore(): AuthorizationStore {
    return (this.authorizationStoreImpl ??= new InMemoryAuthorizationStore());
  }

  /** Federated auth session store for multi-provider flows. */
  get federatedSessionStore(): FederatedAuthSessionStore {
    return (this.federatedSessionStoreImpl ??= new InMemoryFederatedAuthSessionStore());
  }

  /** Token store for upstream provider tokens. */
  get orchestratedTokenStore(): TokenStore {
    return (this.orchestratedTokenStoreImpl ??= new InMemoryOrchestratedTokenStore({
      encryptionKey: this.secret,
      refreshSkewMs: this.providerRefreshSkewMs(),
      providerIssuer: (providerId) => this.providerAuthorizationServer(providerId),
    }));
  }

  /**
   * Remembered per-(user, client) consent selections, backing
   * `auth.consent.rememberConsent`. Shares the configured token-storage backend
   * (memory by default; Redis/SQLite when persistent storage is configured).
   */
  get consentStore(): ConsentStore {
    return (this.consentStoreImpl ??= new InMemoryConsentStore());
  }

  /** The clients each user approved on remote mode's approval page (`consent.rememberConsent`); no tool ids. */
  get clientApprovalStore(): ConsentStore {
    return (this.clientApprovalStoreImpl ??= new InMemoryConsentStore());
  }

  /**
   * Local-AS Dynamic Client Registration registry (#462). Consulted by the
   * register/authorize flows to enforce the declarative `dcr` allowlists and to
   * look up pre-registered + dynamically-registered clients.
   */
  get dcrClientRegistry(): DcrClientRegistry {
    return (this.dcrClientRegistryImpl ??= new DcrClientRegistry(this.getDcrConfig() ?? {}));
  }

  /** The `dcr` policy of `local` and `remote` mode; `undefined` in every other mode. */
  getDcrConfig(): (DcrRegistryConfig & { rateLimit?: { maxRequests: number; windowMs?: number } }) | undefined {
    if (isLocalMode(this.options) || isRemoteMode(this.options)) {
      return this.options.dcr;
    }
    return undefined;
  }

  /**
   * Whether `POST /oauth/register` and the `registration_endpoint` advertisement
   * are active. Honors an explicit `dcr.enabled`; when unset, falls back to the
   * historical guard (enabled in development, disabled in production).
   */
  isDcrEnabled(): boolean {
    const dcr = this.getDcrConfig();
    if (dcr && typeof dcr.enabled === 'boolean') {
      return dcr.enabled;
    }
    return !isProduction();
  }

  /** The limiter of this server's own limits for a server without a scope guard, on `throttle.storage`. */
  private ownRateLimiterImpl?: Promise<GuardManager>;

  /** The scope guard, else a limiter of this server's own limits (`dcr.rateLimit`, the jwt-bearer limits). */
  private ownRateLimiter(): Promise<GuardManager> {
    if (this.scope.rateLimitManager) return Promise.resolve(this.scope.rateLimitManager);
    return (this.ownRateLimiterImpl ??= this.createOwnRateLimiter());
  }

  /** Count a registration request against `dcr.rateLimit`, per client IP; `undefined` when no limit is set. */
  async checkDcrRegistrationRate(clientIp: string | undefined): Promise<RateLimitResult | undefined> {
    const limit = this.getDcrConfig()?.rateLimit;
    if (!limit) return undefined;
    const manager = await this.ownRateLimiter();
    return manager.checkRateLimit(
      'oauth:register',
      { maxRequests: limit.maxRequests, windowMs: limit.windowMs ?? 60_000, partitionBy: 'ip' },
      { sessionId: 'anonymous', clientIp },
    );
  }

  /**
   * A guard for this server's own limits alone, counting on `throttle.storage` (so instances that share it share the
   * limit), or in memory without one; it enables no other limit.
   */
  private createOwnRateLimiter(): Promise<GuardManager> {
    const { throttle } = this.scope.metadata;
    const storage = throttle?.storage ?? { type: 'memory' as const };
    const keyPrefix = throttle?.keyPrefix ?? `mcp:guard:${serverKeyPart(this.serverName ?? '')}:`;
    const created = createGuardManager({ config: { enabled: true, storage, keyPrefix }, logger: this.logger });
    const close = async () => (await created).destroy();
    this.storageClosers.push(close);
    created.catch(() => {
      this.ownRateLimiterImpl = undefined;
      const index = this.storageClosers.indexOf(close);
      if (index !== -1) this.storageClosers.splice(index, 1);
    });
    return created;
  }

  /** Provider configurations (indexed by provider ID) */
  private readonly providerConfigs = new Map<string, UpstreamProviderConfig>();
  /** Provider token renewals in flight, by provider and refresh token (see {@link providerTokenRefresher}). */
  private readonly providerRenewals = new Map<string, ReturnType<TokenRefreshCallback>>();

  /**
   * Remote-mode single upstream provider id (set by {@link registerRemoteProvider}).
   *
   * In `mode: 'remote'` FrontMCP federates exactly ONE mandatory upstream IdP.
   * The authorize flow auto-starts federation against this id (no in-tree login
   * page, no provider-selection page), and tools read its token via
   * `this.orchestration.getToken(remoteProviderId)`. Undefined in every other mode.
   */
  private remoteProviderIdImpl?: string;

  /** Remote-mode single upstream provider id, or undefined outside remote mode. */
  get remoteProviderId(): string | undefined {
    return this.remoteProviderIdImpl;
  }

  /** The issuer whose subjects are this server's own users: remote mode's provider; none in local mode. */
  ownSubjectIssuer(): string | undefined {
    const providerId = this.remoteProviderId;
    return providerId === undefined ? undefined : this.providerAuthorizationServer(providerId);
  }

  /** `subjectIssuer` when it is another issuer than {@link ownSubjectIssuer}; undefined for the own one or none. */
  otherSubjectIssuer(subjectIssuer: string | undefined): string | undefined {
    return subjectIssuer === undefined || subjectIssuer === this.ownSubjectIssuer() ? undefined : subjectIssuer;
  }

  /** The other issuer that the `sub_id` of a token {@link verifyGatewayToken} accepted names; none for own users. */
  principalIssuerOf(verifiedClaims: Readonly<Record<string, unknown>>): string | undefined {
    return this.otherSubjectIssuer(subjectIdIssuerOf(verifiedClaims));
  }

  /** Whether the claims of a token of this server say whose user its person is ({@link idJagClaimsSayWhoseUser}). */
  saysWhoseUser(claims: Readonly<Record<string, unknown>>): boolean {
    return idJagClaimsSayWhoseUser(claims, this.assertionGrantsOptions?.issuers ?? [], this.ownSubjectIssuer());
  }

  /** The `id-jag` entries, configured and answered by `resolveIssuer`, for ID-JAGs and the tokens issued for them. */
  private get idJagIssuers(): IdJagIssuers {
    if (this.idJagIssuersImpl) return this.idJagIssuersImpl;
    const grants = this.assertionGrantsOptions ?? { issuers: [] };
    this.idJagIssuersImpl = new IdJagIssuers(grants, idJagEntryKeys(this.secret), {
      logger: this.logger,
      tenantSetupProblem: (entry) => this.idJagTenantProblem({ ...grants, issuers: [entry] }),
    });
    return this.idJagIssuersImpl;
  }

  /** Whether a stored owner may still stand for a person an ID-JAG named ({@link IdJagIssuers.checkOwner}). */
  async checkAssertedOwner(owner: Pick<EventSubscriber, 'claims' | 'idJagEntry'>): Promise<IdJagOwnerCheck> {
    return this.idJagIssuers.checkOwner(owner);
  }

  /**
   * The auth options as the check of a caller's tenant reads them. An entry `resolveIssuer` answered names tenants for
   * the tokens issued under it alone, so it is given for such a token, and not for a sign-in at the same issuer.
   */
  tenantOptionsWith(entry: IdJagGrantEntry | undefined): LocalPrimaryAuthOptions {
    const grants = this.assertionGrantsOptions;
    if (!entry || !grants?.resolveIssuer) return this.options;
    const withEntry = { ...grants, issuers: [...grants.issuers, entry] };
    return { ...this.options, assertionGrants: withEntry } as LocalPrimaryAuthOptions;
  }

  /** {@link tenantOptionsWith} the entry a caller's token names, as it is kept: rules cannot wait for the host. */
  tenantOptionsOf(claims: Readonly<Record<string, unknown>>): LocalPrimaryAuthOptions {
    const named = idJagEntryOf(claims);
    return this.tenantOptionsWith(named && this.idJagIssuers.keptEntry(named.issuer));
  }

  /** Who named a stored grant's subject; a grant stored without it is read by mode (see the docs on upgrading). */
  private grantSubject(grant: GrantSubject): GrantSubject | 'sign_in_again' {
    return grantSubjectOf(grant, this.grantSubjectPolicy());
  }

  private grantSubjectPolicy(): GrantSubjectPolicy {
    const providerId = this.remoteProviderId;
    if (providerId === undefined) return { mode: 'local', hasProviders: this.providerConfigs.size > 0 };
    return {
      mode: 'remote',
      providerIssuer: this.providerAuthorizationServer(providerId),
      providerNamesOtherIssuers: this.providerNamesOtherIssuers(providerId),
    };
  }

  /** Whether a grant naming its subject this way is used rather than refused so its user signs in again. */
  acceptsGrantSubject(grant: GrantSubject): boolean {
    return this.grantSubject(grant) !== 'sign_in_again';
  }

  /** The issuer as a provider people sign in here through (`auth.providers`, or remote mode's) names them with it. */
  private signInIssuer(issuer: string): string | undefined {
    const providers = [...this.providerConfigs].map(([providerId, { additionalIssuers, verifyIssuer }]) => ({
      issuer: this.providerAuthorizationServer(providerId),
      additionalIssuers,
      verifyIssuer,
    }));
    return signInIssuerNamed(issuer, providers);
  }

  /** Whether a provider's users may be named by an issuer other than its own (`additionalIssuers`, `verifyIssuer`). */
  providerNamesOtherIssuers(providerId: string): boolean {
    const config = this.providerConfigs.get(providerId);
    return config !== undefined && providerNamesOtherIssuers(config, this.providerAuthorizationServer(providerId));
  }

  /** Default access token TTL (1 hour) */
  private readonly accessTokenTtlSeconds = 3600;
  /** Default refresh token TTL (30 days) */
  private readonly refreshTokenTtlSeconds = 30 * 24 * 3600;

  constructor(
    private scope: ScopeEntry,
    private providers: ProviderRegistry,
    options: LocalPrimaryAuthOptions,
  ) {
    super(options);
    this.logger = this.providers.getActiveScope().logger.child('LocalPrimaryAuth');
    this.port = this.providers.getActiveScope().metadata.http?.port ?? defaultHttpPort();
    // Boot-time host fallback for the issuer. Previously hard-coded to
    // 'localhost', which produced wrong issuer/discovery URLs behind a proxy
    // or tunnel (#467). An explicit `local.issuer` (preferred) or the
    // FRONTMCP_PUBLIC_HOST env var override this; otherwise fall back to
    // 'localhost'. Request-derived discovery (well-known flows) is the runtime
    // source of truth — this only affects boot-time defaults.
    this.host = getEnv('FRONTMCP_PUBLIC_HOST')?.trim() || 'localhost';
    this.issuer = this.deriveIssuer(options);
    this.publicHostPinned = !!getEnv('FRONTMCP_PUBLIC_HOST')?.trim();
    this.serverName = scope.metadata?.info?.name;
    this.assertAssertionGrantAddress();

    // A whitespace-only value is not a secret; treat it as absent so it takes
    // the branches below rather than silently becoming the signing key. The key
    // itself is the RAW value — trimming it would change the key material and
    // invalidate every outstanding token for anyone whose secret has padding.
    const jwtSecret = secretFromEnv('JWT_SECRET');
    this.secretConfigured = jwtSecret !== undefined;
    if (jwtSecret) {
      const encoded = new TextEncoder().encode(jwtSecret);
      // RFC 7518 §3.2: HS256 MUST use a key at least as long as the hash output.
      // A shorter one is guessable, and a guessed signing key means forged tokens.
      if (isShortForHs256(jwtSecret)) {
        if (isProduction()) throw new JwtSecretWeakError(encoded.length);
        this.logger.warn(
          `JWT_SECRET is ${encoded.length} bytes; HS256 wants at least ${MIN_HS256_SECRET_BYTES} ` +
            '(RFC 7518). This is refused in production — generate one with `openssl rand -hex 32`.',
        );
      }
      this.secret = encoded;
    } else if (isProduction() && isOrchestratedMode(options)) {
      // Issue #546 — local/remote modes run the token endpoint, so they mint
      // tokens on every authorization. The fallback below is a random secret
      // generated once per process, which means outstanding tokens die on every
      // restart and a second instance (or a second Worker isolate) rejects
      // tokens the first one signed. That is a configuration fault, not a
      // degraded mode, so refuse rather than warn. Public mode never mints
      // through this path, so it neither throws nor warns.
      throw new JwtSecretRequiredError(options.mode);
    } else {
      // A public server has no user tokens to lose on restart, so the warning is noise there;
      // modes that mint and verify real tokens keep it.
      if (!isPublicMode(options)) {
        this.logger.warn(
          'JWT_SECRET is not set; signing with a random per-process secret. Tokens will not survive a ' +
            'restart and will not verify across instances, and a replaced refresh token that is presented after a ' +
            'restart may no longer end its sign-in. Set JWT_SECRET for any deployment that mints tokens.',
        );
      }
      this.secret = getDefaultNoAuthSecret();
    }

    // A public server without its own keys builds them, its OAuth stores and its DCR registry with the first OAuth
    // request, so it never loads @frontmcp/auth before then (#948); every other mode builds them now
    const signing = this.signingConfig(options);
    if (!isPublicMode(options) || signing.signKey !== undefined || signing.jwks !== undefined) void this.tokenKeys;

    // Read the token-storage selection. Only local/remote/orchestrated modes
    // carry `tokenStorage`; public mode does not (treated as 'memory').
    this.tokenStorage = this.readTokenStorage(options);
    this.scope.onDispose(() => this.releaseResources());
    if (!isPublicMode(options)) this.createInMemoryStores();

    // Initialize CIMD service if orchestrated mode
    if (isOrchestratedMode(options)) {
      const cimdConfig = options.cimd;
      this.cimdService = new CimdService(this.logger, cimdConfig);
    }
    if (isLocalMode(options)) this.noteLoginWithoutEmail(options);
    if (isLocalMode(options)) this.noteUnverifiedSignIn(options);
    if (isRemoteMode(options)) this.noteUnforwardedTenant(options);
    if (isOrchestratedMode(options)) this.noteIncrementalWithoutSignIn(options);

    this.ready = this.initialize();
  }

  /** With `incrementalAuth.requireSignIn: false`, an "authorize this app" link adds the app without a sign-in: say so. */
  private noteIncrementalWithoutSignIn(options: LocalPrimaryAuthOptions): void {
    if (!isIncrementalAuthEnabled(options) || incrementalAuthRequiresSignIn(options)) return;
    this.logger.warn(
      'incrementalAuth.requireSignIn is false: whoever opens an "authorize this app" link first, within its 5 ' +
        "minutes, adds the app to that user's grant without signing in. Remove requireSignIn: false to ask for a " +
        'sign-in as the same user outside the browser that signed them in.',
    );
  }

  /**
   * `login.fields` replace the email input of the built-in sign-in page. Without an `authenticate` verifier, a field
   * named `email` or `requireEmail: false`, nothing can satisfy the email the callback requires, so say so at startup.
   */
  private noteLoginWithoutEmail(options: LocalAuthOptions): void {
    const { login } = options;
    if (!login?.fields || login.render || options.authenticate || options.requireEmail === false) return;
    if ('email' in login.fields) return;
    this.logger.warn(
      'auth.login.fields replace the email input of the built-in sign-in page, and no authenticate verifier is ' +
        "set, so every sign-in is refused with 'Email is required'. Add authenticate to verify the fields, a " +
        'field named email, or requireEmail: false.',
    );
  }

  /**
   * Without an `authenticate` verifier or a provider that names the user, the sign-in page takes the user's word for
   * who they are: a production server refuses to start unless `login.unverified` accepts that; development warns.
   */
  private noteUnverifiedSignIn(options: LocalAuthOptions): void {
    const unverified = unverifiedLocalSignIn(options as UnverifiedSignInOptions);
    if (unverified === undefined) return;
    const message =
      'auth.mode is local with no authenticate verifier: the email typed on the sign-in page names the user, and ' +
      'nothing checks it, so anyone who can open the page signs in as any email. ' +
      (unverified === 'subject-from-email'
        ? "federatedAuth.subjectFrom: 'email' names users by that email, not by their provider account: remove it " +
          'to name users by their provider account, or add'
        : 'Add') +
      ' authenticate to verify each sign-in, or set login: { unverified: true } to accept the typed email.';
    if (isProduction()) throw new AuthConfigurationError(message);
    this.logger.warn(message);
  }

  /**
   * In remote mode the token carries only the provider claims `forwardClaims` names. When `tenant` is not one, every
   * token names no tenant: refuse to start, or with `tenantRequired: false` say so.
   */
  private noteUnforwardedTenant(options: RemoteAuthOptions): void {
    const unforwardedTenant = unforwardedTenantClaim(options as TenantForwardingOptions);
    if (unforwardedTenant === undefined) return;
    const { claim } = unforwardedTenant;
    const unforwarded =
      `auth.tenant is '${claim}', but in remote mode the token carries only the provider claims ` +
      `providerConfig.forwardClaims names, and it does not name '${claim}'`;
    if (unforwardedTenant.refuse) {
      throw new AuthConfigurationError(`${unforwarded}, so every token would be refused (401).`, {
        suggestion: `Add '${claim.split('.')[0]}' to providerConfig.forwardClaims.`,
      });
    }
    this.logger.warn(
      `${unforwarded}: every caller resolves to no tenant, so nothing keyed by tenant tells tenants apart. ` +
        `Add the claim to providerConfig.forwardClaims.`,
    );
  }

  /**
   * Derive issuer from options.
   *
   * `FRONTMCP_PUBLIC_HOST` overrides only the HOST portion of the boot-time
   * issuer (see `this.host` in the constructor); the scheme stays `http` and
   * the port stays `this.port`. To override the scheme and/or port (e.g.
   * advertise `https://…` with no explicit port behind a TLS proxy), set an
   * explicit `local.issuer` — that is the supported way to make the boot-time
   * issuer match what discovery advertises. JWT verification accepts an issuer
   * array, so tokens minted under a different scheme/port are still tolerated
   * when running behind a TLS-terminating proxy, but `local.issuer` is the
   * supported knob for aligning the issuer with discovery.
   */
  private deriveIssuer(options: LocalPrimaryAuthOptions): string {
    return this.configuredIssuer(options) ?? `http://${this.host}:${this.port}${this.scope.fullPath}`;
  }

  /** The `signKey` and `jwks`: top-level in public mode, under `local` in local and remote mode. */
  private signingConfig(options: LocalPrimaryAuthOptions): LocalSigningKeyConfig {
    if (isPublicMode(options)) return { signKey: options.signKey, jwks: options.jwks };
    return isOrchestratedMode(options) ? (options.local ?? {}) : {};
  }

  /**
   * The issuer the options name: `issuer` in public mode, `local.issuer` in local and remote mode,
   * without a trailing slash, since the callback and metadata URLs are built by appending paths to it.
   */
  private configuredIssuer(options: LocalPrimaryAuthOptions): string | undefined {
    const configured = isPublicMode(options)
      ? options.issuer
      : isOrchestratedMode(options)
        ? options.local?.issuer
        : undefined;
    return configured === undefined ? undefined : normalizeIssuer(configured);
  }

  /**
   * The issuer this server names in answer to `request`: in its discovery
   * documents (`/.well-known/oauth-authorization-server`'s `issuer`, the
   * protected resource metadata's `authorization_servers`), on its
   * authorization responses (the RFC 9207 `iss`, errors included), and as the
   * `iss` of the tokens it issues; the tokens it accepts there must name it
   * (#269, and see {@link acceptedIssuersFor}). Every entry point asks this, so
   * none of them can disagree, on the Node server and under a Web fetch
   * handler alike (#629). In order:
   *
   * 1. a configured issuer (`issuer` / `local.issuer`);
   * 2. with `FRONTMCP_PUBLIC_URL` pinned, that URL plus this scope's path;
   * 3. with `FRONTMCP_PUBLIC_HOST` set, the boot-time issuer it names the host
   *    of (`http://<host>:<http.port><path>`);
   * 4. the request's own origin plus this scope's path;
   * 5. without a request, the boot-time issuer.
   */
  issuerFor(request?: ServerRequest): string {
    const configured = this.configuredIssuer(this.options);
    if (configured !== undefined) return configured;
    const pinned = getPinnedPublicUrl();
    if (pinned !== undefined) {
      return request
        ? computeIssuer(request, this.scope.entryPath, this.scope.routeBase)
        : `${pinned}${this.scope.fullPath}`;
    }
    if (this.publicHostPinned || !request) return this.issuer;
    return computeIssuer(request, this.scope.entryPath, this.scope.routeBase);
  }

  /**
   * The issuers a token presented with `request` may name: {@link issuerFor}
   * the request. When the issuer follows the request (nothing pins it) and
   * local or remote mode lists `expectedAudience`, a token for any listed
   * address was issued under that address's issuer, so each listed address's
   * issuer is accepted too, and so is the boot-time issuer that 1.8.4 named on
   * those tokens. The token's `aud` must still name a listed resource.
   */
  acceptedIssuersFor(request?: ServerRequest): string | string[] {
    const issuer = this.issuerFor(request);
    const options = this.options;
    const followsRequest =
      !!request &&
      this.configuredIssuer(options) === undefined &&
      getPinnedPublicUrl() === undefined &&
      !this.publicHostPinned;
    if (!followsRequest || !isOrchestratedMode(options) || options.expectedAudience === undefined) return issuer;
    return [...new Set<string>([issuer, this.issuer, ...this.expectedAudienceIssuers()])];
  }

  /** This server's issuer on each origin `expectedAudience` names, in local and remote mode. */
  private expectedAudienceIssuers(): string[] {
    const options = this.options;
    if (!isOrchestratedMode(options) || options.expectedAudience === undefined) return [];
    const listed = Array.isArray(options.expectedAudience) ? options.expectedAudience : [options.expectedAudience];
    return listed.flatMap((audience) => {
      const origin = originOf(audience);
      return origin ? [`${origin}${this.scope.fullPath}`] : [];
    });
  }

  /** What a token request tells the client assertion audience rule: only configuration, never the Host alone (BC2-210). */
  clientAssertionAddress(request: ServerRequest): ClientAssertionAddress {
    return {
      requestIssuer: this.issuerFor(request),
      issuerPinned: this.isIssuerPinned(),
      allowedHostsChecked: !!checkedAllowedHosts(this.scope)?.length,
      audienceIssuers: this.addressFollowsRequest() ? this.vercelIssuers() : this.expectedAudienceIssuers(),
    };
  }

  /** This server's issuer at the production address Vercel names, if any. Never what stored records are kept under. */
  private vercelIssuers(): string[] {
    const origin = getVercelProductionUrl();
    return origin ? [`${origin}${this.scope.fullPath}`] : [];
  }

  /**
   * Whether nothing configures this server's address, so the issuer and resource of its tokens follow each request:
   * no `issuer` (`local.issuer`), `FRONTMCP_PUBLIC_URL`, `FRONTMCP_PUBLIC_HOST`, `expectedAudience` (local and remote
   * mode) or allowed hosts.
   */
  addressFollowsRequest(): boolean {
    const options = this.options;
    if (this.isIssuerPinned()) return false;
    if (isOrchestratedMode(options) && options.expectedAudience !== undefined) return false;
    return !checkedAllowedHosts(this.scope)?.length;
  }

  /** Whether `local.issuer`, `FRONTMCP_PUBLIC_URL` or `FRONTMCP_PUBLIC_HOST` pins the issuer for every request. */
  private isIssuerPinned(): boolean {
    return (
      this.configuredIssuer(this.options) !== undefined || getPinnedPublicUrl() !== undefined || this.publicHostPinned
    );
  }

  /** The hosts an assertion grant may be sent to: `allowedHosts`, else `FRONTMCP_ALLOWED_HOSTS`, else Vercel's. */
  private assertionGrantHosts(): string[] | undefined {
    const configured =
      this.scope.metadata.http?.security?.dnsRebindingProtection?.allowedHosts ?? allowedHostsFromEnv();
    const vercelUrl = getVercelProductionUrl();
    return vercelUrl && !configured?.length ? [new URL(vercelUrl).host] : configured;
  }

  /** Refuse to start with `auth.assertionGrants` unless the issuer is pinned, hosts are listed, or it is loopback. */
  private assertAssertionGrantAddress(): void {
    if (!this.assertionGrantsOptions) return;
    const address = {
      issuerPinned: this.isIssuerPinned(),
      allowedHosts: this.assertionGrantHosts(),
      issuer: this.issuer,
      production: isProduction(),
    };
    if (!isAssertionGrantAddressPinned(address)) throw new AssertionGrantIssuerNotPinnedError();
  }

  /** The one address an assertion's `aud` must name: the pinned issuer, a listed Host's, or a loopback one. */
  assertionGrantAudienceFor(request: ServerRequest): string | undefined {
    const requestIssuer = this.issuerFor(request);
    const allowedHosts = this.assertionGrantHosts();
    return assertionGrantAudience({
      issuerPinned: this.isIssuerPinned(),
      requestIssuer,
      allowedHosts,
      requestHostListed: isHostListed(requestIssuer, allowedHosts),
      production: isProduction(),
    });
  }

  /** Whether this server redeems assertion grants and the token says it is from one; verification checks the claim. */
  isAssertionGrantToken(token: string): boolean {
    return this.assertionGrantsOptions !== undefined && isAssertionGrantToken(decodeJwtPayloadSafe(token) ?? {});
  }

  /** The resource an assertion grant's token is for: the request's resource, on the pinned issuer's origin if pinned. */
  assertionGrantResource(request: ServerRequest): string {
    const resource = computeResource(request, this.scope.entryPath, this.scope.routeBase);
    const pinnedByConfig = this.configuredIssuer(this.options) !== undefined || this.publicHostPinned;
    if (getPinnedPublicUrl() !== undefined || !pinnedByConfig) return resource;
    const issuerOrigin = originOf(this.issuerFor(request));
    if (issuerOrigin === undefined || originOf(resource) === undefined) return resource;
    return `${issuerOrigin}${pathAfterAuthority(resource)}`;
  }

  /** Whether a build starts the server only to read it: it opens no store then, and asks the provider for nothing. */
  private isStartedToBeRead(): boolean {
    return isManifestMode(this.scope.metadata ?? {});
  }

  /**
   * Read the `tokenStorage` selection off the auth options. Only
   * local/remote/orchestrated modes declare it; public mode does not, in which
   * case we treat it as the in-memory default.
   */
  private readTokenStorage(options: LocalPrimaryAuthOptions): TokenStorageConfig | undefined {
    if ('tokenStorage' in options && !this.isStartedToBeRead()) {
      return (options as { tokenStorage?: TokenStorageConfig }).tokenStorage;
    }
    return undefined;
  }

  override get tokenStorageAdapter(): StorageAdapter | undefined {
    return this.storageAdapter;
  }

  /**
   * When a persistent token-storage backend (Redis/SQLite) is configured, build
   * a shared `StorageAdapter` and swap the three in-memory stores for their
   * adapter-backed equivalents. For `'memory'` (or unset) this is a no-op, so
   * the default behavior is preserved exactly.
   *
   * The orchestrated-token and federated-session stores use the JWT secret as
   * their encryption key, so upstream provider tokens stay encrypted at rest in
   * every backend.
   */
  /**
   * The in-memory stores and the DCR registry, seeded with any declarative `dcr.clients` so the authorize and token
   * flows accept those trusted clients without a DCR round-trip (#462).
   */
  private createInMemoryStores(): void {
    void this.authorizationStore;
    void this.federatedSessionStore;
    void this.orchestratedTokenStore;
    void this.consentStore;
    void this.clientApprovalStore;
    void this.dcrClientRegistry;
  }

  private async initializeStores(): Promise<void> {
    if (this.tokenStorage === undefined || !isPersistentTokenStorage(this.tokenStorage)) {
      return; // memory default — keep the in-memory stores
    }

    try {
      const adapter = await createTokenStorageAdapter(this.tokenStorage);
      this.storageAdapter = adapter;
      this.storageClosers.push(() => adapter.disconnect());
      this.disposeInMemoryStores();

      // Rows are named by a keyed hash of the code or token, never the value: the key derives from the SQLite
      // encryption secret, else JWT_SECRET, both the same across restarts and instances. Without either the names are
      // hashed under a fixed key, and still stay the same across restarts (the random fallback secret would not).
      this.authorizationStoreImpl = new StorageAuthorizationStore(adapter, {
        keyHashSecret: tokenStorageKeyHashSecret(this.tokenStorage, this.secretConfigured ? this.secret : undefined),
        serverName: this.serverName,
      });
      this.federatedSessionStoreImpl = new StorageFederatedAuthSessionStore(adapter, {
        encryptionKey: this.secret,
        serverName: this.serverName,
      });
      this.orchestratedTokenStoreImpl = new StorageOrchestratedTokenStore(adapter, {
        encryptionKey: this.secret,
        refreshSkewMs: this.providerRefreshSkewMs(),
        providerIssuer: (providerId) => this.providerAuthorizationServer(providerId),
      });
      const serverPart = serverKeyPart(this.serverName ?? '');
      this.consentStoreImpl = new StorageConsentStore(adapter, { namespace: `remembered-consent:${serverPart}` });
      this.clientApprovalStoreImpl = new StorageConsentStore(adapter, { namespace: `approved-clients:${serverPart}` });
      // Dynamically registered clients are kept next to the tokens issued to them (#1478)
      if (this.isDcrEnabled()) {
        this.dcrClientRegistry.useStore(adapter, {
          serverName: this.serverName,
          onError: (operation, error) =>
            this.logger.warn(
              `Dynamic client registration: cannot ${operation} a client in the token storage, so only this ` +
                `process knows it: ${String(error)}`,
            ),
        });
      }

      const backend: 'sqlite' | 'redis' | 'adapter' = isSqliteTokenStorage(this.tokenStorage)
        ? 'sqlite'
        : isRedisTokenStorage(this.tokenStorage)
          ? 'redis'
          : 'adapter';
      this.logger.info(`Token storage initialized with persistent backend: ${backend}`);
    } catch (err) {
      // Persistence was explicitly requested; failing closed (rather than
      // silently using memory) avoids surprising token loss on restart.
      this.logger.error('Failed to initialize persistent token storage', err);
      throw err;
    }
  }

  /**
   * Build the per-session credential vault (Checkpoint 3b) and register the
   * `this.credentials` accessor + the `/oauth/connect` add-credential flow.
   *
   * Skipped in pure public mode (no authenticated subject / no authenticate()
   * verifier there). The vault shares the persistent StorageAdapter when one is
   * configured; otherwise it uses a dedicated in-memory adapter. The HMAC pepper
   * and resume-link signing key both derive from the server JWT secret
   * (`this.secret`), so resume URLs are framework-signed with the same trust
   * root as the access tokens.
   */
  /**
   * The server HMAC signing key, as the string form the `signData`/`verifyData`
   * helpers take. These are the exact bytes the access tokens are signed with,
   * so framework-signed URLs share the access tokens' trust root.
   */
  get signingSecret(): string {
    return new TextDecoder().decode(this.secret);
  }

  /**
   * Whether connect links open only in a browser that signed in here as their user (`auth.connect.requireSignedInBrowser`,
   * on by default in local and remote mode, the modes whose users sign in to this server in a browser).
   */
  get requiresSignedInBrowser(): boolean {
    return requiresSignedInBrowser(this.options);
  }

  /** Whether an ordinary sign-in names its user in the browser's sign-in cookie: in local and remote mode, always. */
  get remembersSignedInBrowser(): boolean {
    return isOrchestratedMode(this.options);
  }

  /**
   * Claim an incremental-authorization ticket, exactly once.
   *
   * A signature check proves a ticket was minted by this server for a verified
   * subject; it cannot prove the ticket has not already been used. The `auth_url`
   * carrying the ticket travels through agent transcripts and server logs, so a
   * leaked ticket must not stay usable for the rest of its TTL.
   *
   * The claim is race-free without a transaction: each attempt writes its OWN
   * nonce under `ifNotExists` and reads the key back. Only the attempt whose
   * nonce survives won, so concurrent replays all lose.
   *
   * @returns true when this caller claimed the ticket, false when it was already used.
   */
  async claimIncrementalTicket(jti: string, ttlMs: number): Promise<boolean> {
    return this.claimOnce(`incremental-ticket:${jti}`, ttlMs);
  }

  /**
   * Claim `key` for `ttlMs`, exactly once for every instance on the token storage: the replay guard of connect links and
   * their attempts, incremental-authorization tickets, `private_key_jwt` client assertions and the DPoP proofs of token
   * requests. See {@link claimIncrementalTicket}, and {@link initializeSingleUseRecords} for a storage that can't.
   *
   * @returns true when this caller claimed the key, false when it was already claimed or the guard is unavailable.
   */
  async claimOnce(key: string, ttlMs: number): Promise<boolean> {
    try {
      return await claimWagKey(await this.getTicketReplayStorage(), key, Math.max(1, Math.ceil(ttlMs / 1000)));
    } catch (error) {
      this.logger.warn(`Replay guard unavailable: ${String(error)}`);
      return false;
    }
  }

  /** Whether {@link claimOnce} claimed `key` and it has not expired; true when that cannot be read. */
  async isClaimed(key: string): Promise<boolean> {
    try {
      return (await (await this.getTicketReplayStorage()).get(key)) !== null;
    } catch (error) {
      this.logger.warn(`Replay guard unavailable: ${String(error)}`);
      return true;
    }
  }

  /**
   * Choose where the use of what works once is recorded ({@link claimOnce}): in the token storage, for all instances.
   * The server does not start on a storage without a conditional write, unless each instance may keep a record of its
   * own. A storage that does not answer yet is asked again on the first claim.
   */
  private async initializeSingleUseRecords(): Promise<void> {
    if (!this.storageAdapter) return;
    try {
      await this.getTicketReplayStorage();
    } catch (error) {
      if (error instanceof AssertionGrantStartupError) throw error;
      this.logger.warn(`The token storage did not say whether it can record what works once: ${String(error)}`);
    }
  }

  private getTicketReplayStorage(): Promise<StorageAdapter> {
    if (this.ticketReplayStorage) return this.ticketReplayStorage;
    const persistent = this.storageAdapter;
    if (!persistent) {
      // No persistent token storage configured. The guard is then per-process
      // — but so are the pending authorizations and codes this flow depends
      // on, so such a deployment is single-instance by construction. Clients
      // that need no code are held to a shared store: initializeClientAssertions.
      this.logger.debug(
        'Replay guard is in-memory (no persistent tokenStorage configured); ' +
          'single use holds within this instance only.',
      );
    }
    const chosen = persistent
      ? prepareSingleUseStore({
          persistent,
          allowPerInstanceReplay: this.allowsPerInstanceReplay(),
          logger: this.logger,
          createMemory: () => this.createAssertionMemoryStore(),
        })
      : this.createAssertionMemoryStore();
    this.ticketReplayStorage = chosen;
    chosen.catch(() => {
      if (this.ticketReplayStorage === chosen) this.ticketReplayStorage = undefined;
    });
    return chosen;
  }

  /**
   * `VAULT_SECRET`, else `JWT_SECRET`, as the credential vault and the secure store key with; a value that is set but
   * empty or blank counts as unset (warned once), since an empty secret would leave keys anyone who reads the storage
   * can derive.
   */
  private vaultSecretFromEnv(): string | undefined {
    const { secret, blankVaultSecret } = vaultSecretFromEnv();
    if (blankVaultSecret && !this.emptyVaultSecretNoted) {
      this.emptyVaultSecretNoted = true;
      this.logger.warn('VAULT_SECRET is set but empty; it is ignored, as if unset (JWT_SECRET is used when set).');
    }
    return secret;
  }

  private async initializeCredentialVault(): Promise<void> {
    // Public mode has no authenticate() verifier and no stable sub — no vault.
    if (isPublicMode(this.options)) {
      return;
    }

    let storage: StorageAdapter;
    if (this.storageAdapter) {
      // Reuse the persistent adapter (Redis/SQLite) backing the token stores.
      storage = this.storageAdapter;
    } else {
      // Memory default — a dedicated in-memory adapter for the vault.
      const memory = new MemoryStorageAdapter();
      await memory.connect();
      this.storageClosers.push(() => memory.disconnect());
      storage = memory;
    }

    // Without VAULT_SECRET or JWT_SECRET, SessionCredentialVault warns and uses a random per-process pepper
    const pepper = this.vaultSecretFromEnv();

    this.credentialVaultImpl = new SessionCredentialVault({
      storage,
      pepper,
      keyPrefix: `mcp:cred:${serverKeyPart(this.serverName ?? '')}:`,
      logger: this.logger.child('SessionCredentialVault'),
    });

    // The resume-link HMAC key is the server JWT secret (constant-time verified
    // by the connect flow). Reuse the exact bytes the access tokens are signed
    // with so the trust root is identical.
    const signingSecret = this.signingSecret;
    const basePath = this.oauthAddress();

    await this.providers.addDynamicProviders(
      createCredentialsProviders({
        vault: this.credentialVaultImpl,
        signingSecret,
        serverName: this.serverName,
        basePath,
        asksForConnectCode: asksForConnectCode(this.options),
        userStoreIssuer: this.userStoreIssuer,
      }),
    );
    this.noteUnboundCredentialLinks();

    // Install `this.credentials` on ExecutionContextBase (idempotent).
    installContextExtensions('credentials', [credentialsContextExtension]);

    this.logger.debug('SessionCredentialVault initialized; this.credentials enabled');
  }

  /** Says at startup what the links of the `this.credentials` page do where no signed-in browser binds them. */
  private noteUnboundCredentialLinks(): void {
    if (this.options.mode !== 'local' || this.requiresSignedInBrowser || !this.options.authenticate) return;
    noteUnboundConnectLinks(
      { option: 'auth.connect.confirmationCode', pages: 'The connect links of this.credentials' },
      this.options.connect?.confirmationCode,
      this.providers.getActiveScope().metadata,
      this.logger,
    );
  }

  /**
   * Read the `secureStore` selection off the auth options. Only
   * local/remote/orchestrated modes declare it; public mode does not.
   */
  private readSecureStoreConfig(): SecureStoreConfig | undefined {
    if ('secureStore' in this.options && !this.isStartedToBeRead()) {
      return (this.options as { secureStore?: SecureStoreConfig }).secureStore;
    }
    return undefined;
  }

  /**
   * Build the general session-scoped secure-secret store (#470) and register the
   * `this.secureStore` accessor.
   *
   * Skipped in pure public mode (no authenticated subject / no session-bound
   * secrets there). The backing comes from `auth.secureStore`:
   * - unset / `'memory'` → in-memory, AES-256-GCM-encrypted store (default);
   * - `{ sqlite }` / `{ redis }` → persistent encrypted store. When the chosen
   *   persistent backing matches the configured `tokenStorage`, the SAME
   *   StorageAdapter is reused (one connection);
   * - `{ backend }` → a custom backing used as-is (e.g. an OS keychain) — the
   *   framework bundles NO native dependency for this path.
   *
   * The HKDF pepper for the built-in encrypted backings derives from the server
   * JWT secret (`this.secret`) unless an explicit `encryption.pepper` is set, so
   * secrets share the same trust root as the access tokens.
   */
  private async initializeSecureStore(): Promise<void> {
    // Public mode has no stable sub / session-bound secret scope — no store.
    if (isPublicMode(this.options)) {
      return;
    }

    const config = this.readSecureStoreConfig();

    // Reuse the persistent token-storage adapter ONLY when the secure store is
    // configured for the same persistent backing as tokenStorage. Otherwise let
    // the factory build a dedicated (in-memory or independently-configured) one.
    const reuseAdapter =
      this.storageAdapter && this.secureStoreSharesTokenStorage(config) ? this.storageAdapter : undefined;

    // Built-in encrypted backings derive their pepper from the server JWT secret
    // (matching the token signer / credential vault) unless overridden in config.
    const pepper = this.vaultSecretFromEnv() ?? new TextDecoder().decode(this.secret);

    const resolved = await createSecureStore({
      config,
      pepper,
      storage: reuseAdapter,
      defaultKeys: {
        keyPrefix: `mcp:secret:${serverKeyPart(this.serverName ?? '')}:`,
        earlierKeyPrefix: 'mcp:secret:',
      },
      logger: this.logger.child('SecureStore'),
    });
    this.secureStoreBackendImpl = resolved.backend;
    if (resolved.close) this.storageClosers.push(resolved.close);

    await this.providers.addDynamicProviders(
      createSecureStoreProviders({
        backend: resolved.backend,
        scope: resolved.scope,
        ttlMs: resolved.ttlMs,
        userStoreIssuer: this.userStoreIssuer,
      }),
    );

    // Install `this.secureStore` on ExecutionContextBase (idempotent).
    installContextExtensions('secureStore', [secureStoreContextExtension]);

    this.logger.debug(
      `SecureStore initialized (backing: ${resolved.kind}, scope: ${resolved.scope}); this.secureStore enabled`,
    );
  }

  /** Stop the in-memory stores' cleanup timers (they are replaced by persistent stores, or the scope is disposed). */
  private disposeInMemoryStores(): void {
    if (this.authorizationStoreImpl instanceof InMemoryAuthorizationStore) {
      this.authorizationStoreImpl.dispose();
    }
    if (this.federatedSessionStoreImpl && this.federatedSessionStoreImpl instanceof InMemoryFederatedAuthSessionStore) {
      this.federatedSessionStoreImpl.dispose();
    }
    if (this.orchestratedTokenStoreImpl && this.orchestratedTokenStoreImpl instanceof InMemoryOrchestratedTokenStore) {
      this.orchestratedTokenStoreImpl.dispose();
    }
  }

  /** Release what this instance started: the in-memory stores' timers and the storage it opened. */
  private async releaseResources(): Promise<void> {
    this.disposeInMemoryStores();
    this.failedAttemptsImpl?.dispose();
    await Promise.allSettled(this.storageClosers.splice(0).map((close) => close()));
  }

  /**
   * Whether the `secureStore` config selects the SAME persistent backing as the
   * configured `tokenStorage`, so they can share one StorageAdapter. Returns
   * false for memory/custom/undefined and for mismatched backings (in which case
   * the secure store gets its own adapter).
   */
  private secureStoreSharesTokenStorage(config: SecureStoreConfig | undefined): boolean {
    if (typeof config !== 'object' || config === null) return false;
    if ('sqlite' in config && config.sqlite) return isSqliteTokenStorage(this.tokenStorage);
    if ('redis' in config && config.redis) return isRedisTokenStorage(this.tokenStorage);
    return false;
  }

  /**
   * Sign a token for the anonymous grant (`grant_type=anonymous`).
   *
   * The holder is anonymous (#270): the subject is an `anon:` id, so
   * `this.auth.isAnonymous` is true and authorities treat it as no signed-in
   * user, and its scopes are the configured `anonymousScopes`, never a role.
   *
   * @param options.audience The protected resource the token is for (`aud`, #269).
   * @param options.issuer   The issuer to name (`iss`): {@link issuerFor} the request. Default: the boot-time issuer.
   */
  async signAnonymousJwt(options: { audience?: string; issuer?: string } = {}) {
    const { SignJWT } = await loadJose();
    const jwt = new SignJWT({
      sub: `anon:${randomUUID()}`,
      anonymous: true,
      scope: this.anonymousScopes().join(' '),
      ...issuingServerClaim(this.serverName),
    })
      .setProtectedHeader(this.tokenKeys.protectedHeader())
      .setIssuedAt()
      .setIssuer(options.issuer ?? this.issuer)
      .setExpirationTime(`${this.anonymousTokenTtlSeconds()}s`)
      .setJti(randomUUID());
    if (options.audience) jwt.setAudience(options.audience);
    return jwt.sign(await this.tokenKeys.signingKey());
  }

  /** How long an anonymous token lives: public mode's `sessionTtl` (default an hour), a day otherwise. */
  anonymousTokenTtlSeconds(): number {
    return isPublicMode(this.options) ? (this.options.sessionTtl ?? 3600) : 86400;
  }

  /** The scopes an anonymous caller holds: `anonymousScopes`, default `['anonymous']`. */
  private anonymousScopes(): string[] {
    return anonymousScopesOf(this.options);
  }

  /**
   * Cryptographically verify a gateway-issued access token (public/local/remote
   * "gateway" modes). Gateway tokens — both authenticated access tokens
   * ({@link signAccessToken}) and anonymous tokens ({@link signAnonymousJwt}) —
   * are signed with {@link tokenKeys}: the configured `signKey`, else HS256 with
   * `this.secret`.
   *
   * The key alone doesn't make a token this server's: every server started
   * with the same JWT_SECRET or `signKey` holds it. So a token must also (#269):
   * - name THIS instance as its issuer (`iss`): `expectedIssuer` (one issuer or
   *   several), which callers take from {@link acceptedIssuersFor} the request,
   *   matching what the token endpoint names when it signs ({@link issuerFor});
   *   the boot-time issuer when not given. Never the token's own claim; and
   * - when `expectedAudience` is given, be issued for that protected resource,
   *   or one of those resources (`aud`, compared as RFC 8707 resource URIs).
   *   `session:verify` passes the request's resource URL, or the configured
   *   `auth.expectedAudience` when there is one.
   * - unless the configured issuer (`local.issuer`, `issuer` in public mode) says servers share tokens, name this
   *   server as the one that issued it (`frontmcp_server`, its `info.name`).
   *
   * Lifetime: `exp` is required (#272) and checked with `nbf` by `jose`. The
   * algorithms are pinned to the ones the keys sign with, to block `alg` confusion.
   */
  override async verifyGatewayToken(
    token: string,
    requestBaseUrl: string,
    expectedAudience?: string | readonly string[],
    expectedIssuer?: string | readonly string[],
  ): Promise<VerifyResult> {
    try {
      const { payload, protectedHeader } = await this.tokenKeys.verify(token, {
        issuer:
          typeof expectedIssuer === 'string' ? expectedIssuer : expectedIssuer ? [...expectedIssuer] : this.issuer,
        requiredClaims: ['exp'],
      });
      if (expectedAudience !== undefined && !audienceMatchesResource(payload.aud, expectedAudience)) {
        return { ok: false, error: 'Token audience does not match this resource', failure: 'wrong_audience' };
      }
      // Only `local.issuer` says servers share an issuer on purpose. With any other configured address
      // (FRONTMCP_PUBLIC_URL, expectedAudience, allowed hosts) a token still names this server: a sibling with the same
      // key whose address follows the Host issues tokens for this server's address when asked under its Host.
      if (
        !acceptsIssuingServer(payload, {
          serverName: this.serverName,
          addressConfigured: this.configuredIssuer(this.options) !== undefined,
        })
      ) {
        const named = payload[ISSUING_SERVER_CLAIM] !== undefined;
        return {
          ok: false,
          error: named ? 'Token was issued by another server' : 'Token does not name the server that issued it',
        };
      }
      return {
        ok: true,
        issuer: (payload.iss as string | undefined) ?? requestBaseUrl,
        sub: payload.sub,
        header: protectedHeader,
        payload,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'verification_failed';
      // Which check refused it: a claim failure (`expired`, `wrong_issuer`, ...) means the signature checked out
      // under these keys, which public mode's `foreignTokens` tells apart from a token it cannot verify (BC2-023).
      return { ok: false, error: message, failure: tokenVerifyFailureOf(err) };
    }
  }

  /**
   * The claims an access token for `user` carries before `iss`, `iat`, `exp`, `aud` and `jti`: its subject, scopes and
   * profile, the consent metadata and the custom claims of an `authenticate()` verifier, reserved ones dropped.
   */
  accessTokenClaims(
    user: UserInfo,
    scopes: string[],
    consentMetadata?: ConsentMetadata,
    warn: (message: string) => void = (message) => this.logger.warn(message),
  ): Record<string, unknown> {
    const claims: Record<string, unknown> = {
      sub: user.sub,
      scope: scopes.join(' '),
    };
    if (user.subjectIssuer !== undefined) {
      claims[SUBJECT_ID_CLAIM] = issuerSubjectIdentifier(user.subjectIssuer, user.sub);
    } else if (user.subjectOrigin === 'server') {
      claims[SUBJECT_ID_CLAIM] = serverSubjectIdentifier(user.sub);
    }

    if (user.email) claims['email'] = user.email;
    if (user.name) claims['name'] = user.name;
    if (user.picture) claims['picture'] = user.picture;
    if (user.roles) claims['roles'] = user.roles;

    // Add consent metadata if present
    if (consentMetadata) {
      if (consentMetadata.consentEnabled) {
        claims['consent'] = {
          enabled: true,
          selectedTools: consentMetadata.selectedToolIds ?? [],
        };
      }
      if (consentMetadata.federatedLoginUsed) {
        claims['federated'] = {
          enabled: true,
          selectedProviders: consentMetadata.selectedProviderIds ?? [],
          skippedProviders: consentMetadata.skippedProviderIds ?? [],
        };
      }

      // Progressive/Incremental authorization — embed the granted app-id set as
      // the `authorized_apps` claim. Only present when the caller supplied it
      // (i.e. `incrementalAuth` is enabled for the scope), which is what turns
      // on app-level gating in `checkToolAuthorization`. Omitting it for
      // non-incremental setups preserves the historical allow-all behavior.
      if (consentMetadata.authorizedAppIds) {
        claims['authorized_apps'] = consentMetadata.authorizedAppIds;
      }

      // Checkpoint 3a — merge custom claims from a local authenticate() verifier.
      // Reserved claims (sub/iss/exp/scope/…) are dropped so a verifier can never
      // forge identity/lifetime/scope claims; everything else is merged in.
      if (consentMetadata.customClaims) {
        const verifierClaims = reservePrincipalClaims(consentMetadata.customClaims);
        for (const [key, value] of Object.entries(verifierClaims)) {
          if (isReservedJwtClaim(key)) {
            warn(`Dropping reserved claim "${key}" from authenticate() custom claims`);
            continue;
          }
          claims[key] = value;
        }
      }
    }
    return claims;
  }

  /**
   * Sign an access token for an authenticated user
   */
  async signAccessToken(
    user: UserInfo,
    scopes: string[],
    audience?: string,
    consentMetadata?: ConsentMetadata,
    /** The issuer to name (`iss`): {@link issuerFor} the request. Default: the boot-time issuer. */
    issuer?: string,
    /** The thumbprint of the DPoP key the token is bound to (`cnf.jkt`, RFC 9449 §6). */
    dpopJkt?: string,
    /** The OAuth client the token is issued to (`client_id`, RFC 9068 §2.2). */
    clientId?: string,
    /** When the grant started and its user signed in (`auth_time`, RFC 9068 §2.2.1). */
    grantTimes?: GrantTimes,
  ): Promise<string> {
    const claims = this.accessTokenClaims(user, scopes, consentMetadata);
    if (grantTimes) Object.assign(claims, grantTimeClaims(grantTimes, claims['auth_time']));
    if (dpopJkt !== undefined) claims['cnf'] = { jkt: dpopJkt };
    if (clientId !== undefined) claims['client_id'] = clientId;

    const { SignJWT } = await loadJose();
    const jwt = new SignJWT({ ...claims, ...issuingServerClaim(this.serverName) })
      .setProtectedHeader(this.tokenKeys.protectedHeader())
      .setIssuedAt()
      .setIssuer(issuer ?? this.issuer)
      .setExpirationTime(`${this.accessTokenTtlSeconds}s`)
      .setJti(randomUUID());

    if (audience) {
      jwt.setAudience(audience);
    }

    return jwt.sign(await this.tokenKeys.signingKey());
  }

  /**
   * Exchange an authorization code for tokens
   */
  async exchangeCode(
    code: string,
    clientId: string,
    redirectUri: string,
    codeVerifier: string,
    clientSecret?: PresentedClientSecret,
    /** The protected resource the token is for when the grant recorded none (#269). */
    defaultAudience?: string,
    /** The issuer the access token names: {@link issuerFor} the token request. */
    issuer?: string,
    /** The client assertion a `private_key_jwt` client authenticates with (RFC 7523). */
    clientAssertion?: ClientAssertionInput,
    /** The thumbprint of the DPoP key the request proved: the token is bound to it. */
    dpopJkt?: string,
  ): Promise<TokenResponse | { error: string; error_description: string }> {
    // Authenticate confidential clients (RFC 6749 §2.3 / §3.2.1). Public and
    // unregistered / CIMD clients ('none' / 'unknown') carry no secret and are
    // unaffected; a registered confidential client MUST present a matching
    // secret (timing-safe) — previously the secret was never checked.
    // The registration load returns is the one checked: a load for another client can drop it from memory meanwhile
    const client = await this.dcrClientRegistry.load(clientId);
    if (this.verifyClientSecret(clientId, clientSecret, client) === 'invalid') {
      this.logger.warn('Client authentication failed at token endpoint (authorization_code)');
      return { error: 'invalid_client', error_description: 'Client authentication failed' };
    }
    const declared = await this.checkDeclaredGrant(clientId, 'authorization_code', clientAssertion, client);
    if ('error' in declared) return declared;

    // Get the authorization code record
    const codeRecord = await this.authorizationStore.getAuthorizationCode(code);

    if (!codeRecord) {
      this.logger.warn(`Authorization code not found or expired: ${signInIdHash(code)}`);
      return {
        error: 'invalid_grant',
        error_description: 'Authorization code is invalid or expired',
      };
    }

    // Verify code hasn't been used (single-use)
    if (codeRecord.used) {
      this.logger.warn(`Authorization code already used: ${signInIdHash(code)}`);
      // OAuth 2.1 §4.1.2: a code presented again revokes the refresh token family issued from it
      try {
        // The family the code's refresh token joins is known from the code, before that token is issued
        await this.authorizationStore.revokeRefreshTokenFamily(refreshTokenFamilyOfCode(code));
        if (codeRecord.refreshTokenFamilyId) {
          await this.authorizationStore.revokeRefreshTokenFamily(codeRecord.refreshTokenFamilyId);
        }
      } catch (err) {
        this.logger.warn(`Failed to revoke refresh token on authorization-code replay: ${err}`);
      }
      await this.authorizationStore.deleteAuthorizationCode(code);
      return {
        error: 'invalid_grant',
        error_description: 'Authorization code has already been used',
      };
    }

    // Verify client_id matches
    if (codeRecord.clientId !== clientId) {
      this.logger.warn(`Client ID mismatch: expected ${codeRecord.clientId}, got ${requestTextForLog(clientId)}`);
      return {
        error: 'invalid_grant',
        error_description: 'Client ID does not match',
      };
    }

    if (!meetsRecordedClientAuth(codeRecord.clientAuthMethod, declared.authMethod)) {
      this.logger.warn('Authorization code needs client authentication this client did not provide');
      return { error: 'invalid_client', error_description: 'Client authentication failed' };
    }

    // Verify redirect_uri matches
    if (codeRecord.redirectUri !== redirectUri) {
      this.logger.warn(`Redirect URI mismatch`);
      return {
        error: 'invalid_grant',
        error_description: 'Redirect URI does not match',
      };
    }

    // Verify PKCE
    if (!verifyPkce(codeVerifier, codeRecord.pkce)) {
      this.logger.warn(`PKCE verification failed`);
      return {
        error: 'invalid_grant',
        error_description: 'PKCE verification failed',
      };
    }

    // A code issued before a namespace was reserved for workloads or clients is not redeemed for a person, nor is one
    // that adds an app to a grant which ended since
    const grantEnded = grantHasEnded(grantTimesOf(codeRecord));
    const isReserved = this.isReservedPersonSubject(codeRecord.userSub);
    if (grantEnded || isReserved || isRecordOfAssertionGrant(codeRecord)) {
      const reason = isReserved ? 'its subject is in a reserved namespace' : 'it is not from a sign-in';
      this.logger.warn(`Authorization code refused: ${grantEnded ? 'its grant has ended' : reason}`);
      await this.authorizationStore.deleteAuthorizationCode(code);
      if (codeRecord.pendingAuthId && codeRecord.federatedLoginUsed) {
        await this.discardPendingProviderTokens(codeRecord.pendingAuthId);
      }
      return {
        error: 'invalid_grant',
        error_description: grantEnded
          ? 'Sign in again: the grant has ended'
          : 'Authorization code is invalid or expired',
      };
    }

    if (defaultAudience !== undefined && !isOwnResource(codeRecord.resource, defaultAudience)) {
      this.logger.warn("Authorization code was issued for another app's resource");
      return { error: 'invalid_grant', error_description: 'Authorization code was not issued for this resource' };
    }

    const namedBy = this.grantSubject(codeRecord);
    if (namedBy === 'sign_in_again') {
      this.logger.warn('Authorization code does not name the issuer of its user');
      return {
        error: 'invalid_grant',
        error_description: 'Sign in again: the grant does not name the issuer of its user',
      };
    }

    const { allowedScopes } = this.options as { allowedScopes?: string[] };
    const scopes = scopesStillGranted(codeRecord.scopes, allowedScopes, declared.scope);
    if (!scopes) {
      await this.authorizationStore.deleteAuthorizationCode(code);
      if (codeRecord.pendingAuthId && codeRecord.federatedLoginUsed) {
        await this.discardPendingProviderTokens(codeRecord.pendingAuthId);
      }
      return this.noScopeLeft('Authorization code');
    }

    // Mark code as used
    try {
      await this.authorizationStore.markCodeUsed(code);
    } catch (err) {
      if (!isGrantRedeemedError(err)) throw err;
      this.logger.warn('Authorization code was redeemed by a concurrent request');
      return { error: 'invalid_grant', error_description: 'Authorization code has already been used' };
    }

    // Generate tokens
    const user: UserInfo = {
      sub: codeRecord.userSub,
      ...namedBy,
      email: codeRecord.userEmail,
      name: codeRecord.userName,
    };

    // Build consent metadata from code record. Includes custom claims from a
    // local authenticate() verifier (Checkpoint 3a) so they are embedded in the
    // minted access token even when consent/federation are not in play. Also
    // carries the progressive-auth `authorizedAppIds` so the minted token's
    // `authorized_apps` claim reflects the granted app set.
    const hasCustomClaims = !!codeRecord.customClaims && Object.keys(codeRecord.customClaims).length > 0;
    const hasAuthorizedApps = Array.isArray(codeRecord.authorizedAppIds);
    const consentMetadata: ConsentMetadata | undefined =
      codeRecord.consentEnabled || codeRecord.federatedLoginUsed || hasCustomClaims || hasAuthorizedApps
        ? {
            selectedToolIds: codeRecord.selectedToolIds,
            selectedProviderIds: codeRecord.selectedProviderIds,
            skippedProviderIds: codeRecord.skippedProviderIds,
            consentEnabled: codeRecord.consentEnabled,
            federatedLoginUsed: codeRecord.federatedLoginUsed,
            authorizedAppIds: codeRecord.authorizedAppIds,
            customClaims: codeRecord.customClaims,
          }
        : undefined;

    // Every token names the resource it is for (#269); the authorize flow
    // records one, `defaultAudience` covers a grant that predates that.
    const resource = codeRecord.resource ?? defaultAudience;
    const accessToken = await this.signAccessToken(
      user,
      scopes,
      resource,
      consentMetadata,
      issuer,
      dpopJkt,
      codeRecord.clientId,
      grantTimesOf(codeRecord),
    );

    // A grant that expands another one keeps its provider tokens; those of a provider linked again replace them
    let providerTokensId: string | undefined;
    if (codeRecord.existingAuthorizationId) {
      const sourceId = codeRecord.existingAuthorizationId;
      // Without a copy the grant names the source: its next refresh copies them, or moves them if the store cannot copy
      providerTokensId = (await this.copyProviderTokens(sourceId, accessToken)) ?? sourceId;
    }
    // Migrate tokens from pending to real authorization ID (for federated auth)
    if (codeRecord.pendingAuthId && codeRecord.federatedLoginUsed) {
      providerTokensId = await this.moveProviderTokens(`pending:${codeRecord.pendingAuthId}`, accessToken);
    }

    await this.dcrClientRegistry.touch(clientId);
    this.logger.info(`Tokens issued for user: ${user.sub}`);
    const tokens: TokenResponse = {
      access_token: accessToken,
      token_type: dpopJkt === undefined ? 'Bearer' : 'DPoP',
      expires_in: this.accessTokenTtlSeconds,
      scope: scopes.join(' '),
    };
    // A client that declared grant_types without refresh_token gets no refresh token
    if (declared.grantTypes && !declared.grantTypes.includes('refresh_token')) return tokens;

    // Create refresh token — carry the grant's consent / progressive-auth /
    // custom-claim metadata so a later refresh re-mints an access token with
    // the SAME claims (otherwise refresh silently drops `consent` /
    // `authorized_apps` and the claim-driven tool gate fails open).
    const refreshTokenRecord = this.authorizationStore.createRefreshTokenRecord({
      clientId,
      userSub: user.sub,
      subjectIssuer: user.subjectIssuer,
      subjectOrigin: user.subjectOrigin,
      scopes,
      resource,
      userEmail: user.email,
      userName: user.name,
      consentEnabled: codeRecord.consentEnabled,
      selectedToolIds: codeRecord.selectedToolIds,
      authorizedAppIds: codeRecord.authorizedAppIds,
      customClaims: codeRecord.customClaims,
      federatedLoginUsed: codeRecord.federatedLoginUsed,
      selectedProviderIds: codeRecord.selectedProviderIds,
      skippedProviderIds: codeRecord.skippedProviderIds,
      providerTokensId,
      providerTokensOfAnotherGrant: !!providerTokensId && providerTokensId === codeRecord.existingAuthorizationId,
      clientAuthMethod: clientAuthMethodToRecord(codeRecord.clientAuthMethod, declared.authMethod),
      familyId: refreshTokenFamilyOfCode(code),
      grantTimes: grantTimesOf(codeRecord),
      dpopJkt: isPublicClientAuth(declared.authMethod) ? dpopJkt : undefined,
    });
    await this.authorizationStore.storeRefreshToken(refreshTokenRecord);
    // Bind the issued refresh token to the (already used-marked) code so a later
    // replay of this code can revoke the token family it minted.
    await this.authorizationStore.markCodeUsed(code, refreshTokenRecord.token);

    return { ...tokens, refresh_token: refreshTokenRecord.token };
  }

  /** Revoke a refresh token, and its family when the record has one; a failure leaves them as they were. */
  private async revokeRefreshTokenAndFamily(refreshToken: string): Promise<void> {
    try {
      await this.authorizationStore.revokeRefreshToken(refreshToken);
    } catch (err) {
      this.logger.warn(`Failed to revoke a refresh token: ${err}`);
    }
  }

  /** Revoke the family of a refresh token that was replaced before it was presented; a failure leaves it as it was. */
  private async revokeReusedRefreshToken(refreshToken: string, clientId: string): Promise<void> {
    try {
      await this.authorizationStore.revokeReusedRefreshToken(refreshToken, clientId);
    } catch (err) {
      this.logger.warn(`Failed to revoke a refresh token family: ${err}`);
    }
  }

  /**
   * Refuse a grant the client did not declare in its `grant_types` (RFC 7591): in its registration, its
   * `dcr.clients` entry or its client ID metadata document. A client that declared nothing (an unregistered
   * id under `requireRegisteredClients: false`, or one registered on another instance or before a restart
   * with a memory token storage) is not limited, and its answer holds no value. A CIMD client whose document declares
   * `private_key_jwt` must also present a valid client assertion. `registered` is the registration the token request
   * read with `load`.
   */
  private async checkDeclaredGrant(
    clientId: string,
    grantType: 'authorization_code' | 'refresh_token' | typeof JWT_BEARER_GRANT_TYPE,
    clientAssertion: ClientAssertionInput | undefined,
    registered: RegisteredClient | undefined,
  ): Promise<
    | { grantTypes: string[] | undefined; authMethod: string | undefined; scope: string | undefined }
    | { error: string; error_description: string }
  > {
    let grantTypes: string[] | undefined;
    let authMethod: string | undefined;
    let scope: string | undefined;
    try {
      const cimd = this.cimdService;
      if (cimd?.enabled && cimd.isCimdClientId(clientId)) {
        const { metadata } = await cimd.resolveClientMetadata(clientId);
        if (metadata) cimd.assertSupportedClient(metadata, grantType);
        if (metadata?.token_endpoint_auth_method === 'private_key_jwt') {
          const check = this.clientAssertionCheck(clientId, clientAssertion, registered !== undefined);
          this.noteTokenEndpointAudience(clientId, await cimd.verifyClientAssertion(metadata, check), check);
        }
        grantTypes = metadata?.grant_types;
        scope = metadata?.scope;
        authMethod = metadata?.token_endpoint_auth_method ?? 'none';
      } else {
        grantTypes = registered?.grant_types;
        scope = registered?.scope;
        authMethod = registered?.token_endpoint_auth_method;
      }
    } catch (err) {
      const audiences = clientAssertion?.audiences ?? [];
      const expected =
        err instanceof CimdClientAssertionError && err.reason === 'wrong_audience' && audiences.length
          ? `. This server takes one for ${audiences.join(' or ')}: set FRONTMCP_PUBLIC_URL if clients use another address`
          : '';
      this.logger.warn(
        `Client metadata refused at token endpoint (${grantType}): ${(err as Error).message}${expected}`,
      );
      return { error: 'invalid_client', error_description: 'Client authentication failed' };
    }
    if (grantTypes && !grantTypes.includes(grantType)) {
      this.logger.warn(`Client did not declare the ${grantType} grant`);
      return { error: 'unauthorized_client', error_description: `This client may not use the ${grantType} grant` };
    }
    return { grantTypes, authMethod, scope };
  }

  /** Delete the upstream provider tokens a federated sign-in stored before it ended; a failure is logged. */
  async discardPendingProviderTokens(pendingAuthId: string): Promise<void> {
    const authorizationId = `pending:${pendingAuthId}`;
    try {
      const providerIds = await this.orchestratedTokenStore.getProviderIds(authorizationId);
      for (const providerId of providerIds) {
        await this.orchestratedTokenStore.deleteTokens(authorizationId, providerId);
      }
    } catch (err) {
      this.logger.warn(`Failed to delete the provider tokens of an ended sign-in: ${err}`);
    }
  }

  /**
   * Move the upstream provider tokens stored under `fromAuthorizationId` to the authorization id of
   * `accessToken`, where `this.orchestration` looks for them. Returns where they are now: that id, or
   * `fromAuthorizationId` when the move failed, so the next refresh tries again (the token is still
   * issued; its tools find no provider token until then).
   */
  private async moveProviderTokens(fromAuthorizationId: string, accessToken: string): Promise<string> {
    const toAuthorizationId = deriveAuthorizationId(accessToken);
    try {
      await this.orchestratedTokenStore.migrateTokens(fromAuthorizationId, toAuthorizationId);
      const [, pendingAuthId] = /^pending:(.+)$/.exec(fromAuthorizationId) ?? [];
      const source = pendingAuthId ? `sign-in ${signInIdHash(pendingAuthId)}` : fromAuthorizationId;
      this.logger.info(`Migrated tokens from ${source} to ${toAuthorizationId}`);
      return toAuthorizationId;
    } catch (err) {
      this.logger.warn(`Failed to migrate tokens: ${err}`);
      return fromAuthorizationId;
    }
  }

  /**
   * Copy the upstream provider tokens stored under `fromAuthorizationId` to the authorization id of
   * `accessToken`. Returns that id, or undefined when the store cannot copy (a refresh then moves them, even
   * from the grant this one expands, or this one would never get them) or the copy failed (the token is
   * issued without them, and the next refresh copies them again).
   */
  private async copyProviderTokens(fromAuthorizationId: string, accessToken: string): Promise<string | undefined> {
    const store = this.orchestratedTokenStore;
    if (!store.copyTokens) return undefined;
    const toAuthorizationId = deriveAuthorizationId(accessToken);
    try {
      await store.copyTokens(fromAuthorizationId, toAuthorizationId);
      return toAuthorizationId;
    } catch (err) {
      this.logger.warn(`Failed to copy provider tokens: ${err}`);
      await this.discardProviderTokens(toAuthorizationId);
      return undefined;
    }
  }

  /** Run `work` while nobody renews the provider tokens stored under `authorizationId`. */
  private async whileNobodyRenews<T>(authorizationId: string | undefined, work: () => Promise<T>): Promise<T> {
    if (authorizationId === undefined) return work();
    const store = this.orchestratedTokenStore;
    const providerIds = await store.getProviderIds(authorizationId).catch(() => []);
    return withRenewalLocks(store, authorizationId, providerIds, work);
  }

  /**
   * Remove the provider tokens a refresh copied from `sourceId` to `copyId`. They are copied once more, for a store
   * without locks: a renewal may have replaced the first copy's refresh token. A sign-in that ended meanwhile ends.
   * With `keepsSource` they stay there too, for the grant they are of.
   */
  private async replaceProviderTokens(sourceId: string, copyId: string, keepsSource = false): Promise<void> {
    const store = this.orchestratedTokenStore;
    try {
      const copied = await store.getProviderIds(copyId);
      await store.copyTokens?.(sourceId, copyId);
      // Read after the copy: a sign-in that ended before it left nothing to copy, and the first copy goes too
      const kept = await store.getProviderIds(sourceId);
      const ended = copied.filter((providerId) => !kept.includes(providerId));
      await Promise.all(ended.map((providerId) => store.deleteTokens(copyId, providerId)));
    } catch (err) {
      this.logger.warn(`Failed to copy renewed provider tokens: ${err}`);
    }
    if (!keepsSource) await this.discardProviderTokens(sourceId);
  }

  /** Remove the upstream provider tokens stored under `authorizationId`; a failure leaves them to expire. */
  private async discardProviderTokens(authorizationId: string): Promise<void> {
    const store = this.orchestratedTokenStore;
    try {
      const providerIds = await store.getProviderIds(authorizationId);
      await Promise.all(providerIds.map((providerId) => store.deleteTokens(authorizationId, providerId)));
    } catch (err) {
      this.logger.warn(`Failed to discard provider tokens: ${err}`);
    }
  }

  /**
   * Refresh an access token using a refresh token
   */
  async refreshAccessToken(
    refreshToken: string,
    clientId: string,
    clientSecret?: PresentedClientSecret,
    /** The protected resource the token is for when the grant recorded none (#269). */
    defaultAudience?: string,
    /** The issuer the access token names: {@link issuerFor} the token request. */
    issuer?: string,
    /** The client assertion a `private_key_jwt` client authenticates with (RFC 7523). */
    clientAssertion?: ClientAssertionInput,
    /** The thumbprint of the DPoP key the request proved: the token is bound to it. */
    dpopJkt?: string,
  ): Promise<TokenResponse | { error: string; error_description: string }> {
    // Read first: a token not live at this read was replaced before this request, which ends its family below
    const tokenRecord = await this.authorizationStore.getRefreshToken(refreshToken);
    // Authenticate confidential clients on refresh too (RFC 6749 §6): a stolen
    // refresh token must not be redeemable with just the public client_id.
    // The registration load returns is the one checked: a load for another client can drop it from memory meanwhile
    const client = await this.dcrClientRegistry.load(clientId);
    if (this.verifyClientSecret(clientId, clientSecret, client) === 'invalid') {
      this.logger.warn('Client authentication failed at token endpoint (refresh_token)');
      return { error: 'invalid_client', error_description: 'Client authentication failed' };
    }
    const declared = await this.checkDeclaredGrant(clientId, 'refresh_token', clientAssertion, client);
    if ('error' in declared) return declared;

    if (!tokenRecord) {
      this.logger.warn('Refresh token not found or expired');
      // A token its client presents after a refresh replaced it ends its family (RFC 9700 §4.14.2)
      await this.revokeReusedRefreshToken(refreshToken, clientId);
      return {
        error: 'invalid_grant',
        error_description: 'Refresh token is invalid or expired',
      };
    }

    if (tokenRecord.clientId !== clientId) {
      this.logger.warn('Client ID mismatch on refresh');
      return {
        error: 'invalid_grant',
        error_description: 'Client ID does not match',
      };
    }

    if (!meetsRecordedClientAuth(tokenRecord.clientAuthMethod, declared.authMethod)) {
      this.logger.warn('Refresh token needs client authentication this client did not provide');
      return { error: 'invalid_client', error_description: 'Client authentication failed' };
    }

    if (tokenRecord.dpopJkt !== undefined && tokenRecord.dpopJkt !== dpopJkt) {
      this.logger.warn('Refresh token is bound to a DPoP key the request did not prove');
      return { error: 'invalid_dpop_proof', error_description: 'The refresh token is bound to another DPoP key' };
    }

    // No grant for a reserved namespace, and no assertion grant, issues refresh tokens, so such a family ends here
    const isReserved = this.isReservedPersonSubject(tokenRecord.userSub);
    if (isReserved || isRecordOfAssertionGrant(tokenRecord)) {
      const reason = isReserved ? 'its subject is in a reserved namespace' : 'it is not from a sign-in';
      this.logger.warn(`Refresh token refused: ${reason}`);
      await this.revokeRefreshTokenAndFamily(refreshToken);
      return { error: 'invalid_grant', error_description: 'Refresh token is invalid or expired' };
    }

    if (defaultAudience !== undefined && !isOwnResource(tokenRecord.resource, defaultAudience)) {
      this.logger.warn("Refresh token was issued for another app's resource");
      return { error: 'invalid_grant', error_description: 'Refresh token was not issued for this resource' };
    }

    // What the server or the client's registration no longer allows leaves the grant here
    const { allowedScopes } = this.options as { allowedScopes?: string[] };
    const scopes = scopesStillGranted(tokenRecord.scopes, allowedScopes, declared.scope);
    if (!scopes) {
      await this.revokeRefreshTokenAndFamily(refreshToken);
      return this.noScopeLeft('Refresh token');
    }

    // Generate new access token — rebuild the identity + consent/progressive-
    // auth metadata from the stored refresh record so the refreshed token keeps
    // its `consent` / `authorized_apps` / custom claims. Without this the tool
    // gate (which authorizes purely from token claims and fails OPEN on a
    // missing claim) would grant every tool/app after a single refresh.
    const namedBy = this.grantSubject(tokenRecord);
    if (namedBy === 'sign_in_again') {
      this.logger.warn('Refresh token does not name the issuer of its user');
      return {
        error: 'invalid_grant',
        error_description: 'Sign in again: the grant does not name the issuer of its user',
      };
    }
    const user: UserInfo = {
      sub: tokenRecord.userSub,
      ...namedBy,
      email: tokenRecord.userEmail,
      name: tokenRecord.userName,
    };
    const hasAuthorizedApps = Array.isArray(tokenRecord.authorizedAppIds);
    const hasCustomClaims = !!tokenRecord.customClaims && Object.keys(tokenRecord.customClaims).length > 0;
    const consentMetadata: ConsentMetadata | undefined =
      tokenRecord.consentEnabled || tokenRecord.federatedLoginUsed || hasCustomClaims || hasAuthorizedApps
        ? {
            selectedToolIds: tokenRecord.selectedToolIds,
            selectedProviderIds: tokenRecord.selectedProviderIds,
            skippedProviderIds: tokenRecord.skippedProviderIds,
            consentEnabled: tokenRecord.consentEnabled,
            federatedLoginUsed: tokenRecord.federatedLoginUsed,
            authorizedAppIds: tokenRecord.authorizedAppIds,
            customClaims: tokenRecord.customClaims,
          }
        : undefined;
    // A refresh token issued before tokens named their resource gets one now (#269).
    const resource = tokenRecord.resource ?? defaultAudience;
    const accessToken = await this.signAccessToken(
      user,
      scopes,
      resource,
      consentMetadata,
      issuer,
      dpopJkt,
      tokenRecord.clientId,
      grantTimesOf(tokenRecord),
    );
    // Provider tokens are copied to the new access token. Those of this grant leave the old one after the rotation.
    const sourceId = tokenRecord.providerTokensId;
    // Waits for a renewal before the rotation: a client that asks again meanwhile still holds a live refresh token
    const rotated = await this.whileNobodyRenews(sourceId, async () => {
      const copiedTo = sourceId ? await this.copyProviderTokens(sourceId, accessToken) : undefined;
      // A concurrent redemption may have rotated this refresh token, and removed the copied source, since it was read.
      if (sourceId && !(await this.authorizationStore.getRefreshToken(refreshToken))) {
        if (copiedTo) await this.discardProviderTokens(copiedTo);
        this.logger.warn('Refresh token was redeemed by a concurrent request');
        return { error: 'invalid_grant', error_description: 'Refresh token is invalid or expired' };
      }

      // Rotate refresh token — forward the same grant metadata to the new record.
      const newRefreshRecord = this.authorizationStore.createRefreshTokenRecord({
        clientId,
        familyId: tokenRecord.familyId,
        userSub: tokenRecord.userSub,
        subjectIssuer: user.subjectIssuer,
        subjectOrigin: user.subjectOrigin,
        scopes,
        resource,
        userEmail: tokenRecord.userEmail,
        userName: tokenRecord.userName,
        consentEnabled: tokenRecord.consentEnabled,
        selectedToolIds: tokenRecord.selectedToolIds,
        authorizedAppIds: tokenRecord.authorizedAppIds,
        customClaims: tokenRecord.customClaims,
        federatedLoginUsed: tokenRecord.federatedLoginUsed,
        selectedProviderIds: tokenRecord.selectedProviderIds,
        skippedProviderIds: tokenRecord.skippedProviderIds,
        providerTokensId: copiedTo ?? sourceId,
        providerTokensOfAnotherGrant: !copiedTo && tokenRecord.providerTokensOfAnotherGrant,
        clientAuthMethod: clientAuthMethodToRecord(tokenRecord.clientAuthMethod, declared.authMethod),
        dpopJkt: tokenRecord.dpopJkt,
        grantTimes: grantTimesOf(tokenRecord),
      });
      try {
        await this.authorizationStore.rotateRefreshToken(refreshToken, newRefreshRecord);
      } catch (err) {
        if (copiedTo) await this.discardProviderTokens(copiedTo);
        if (!isGrantRedeemedError(err)) throw err;
        this.logger.warn('Refresh token was redeemed by a concurrent request');
        return { error: 'invalid_grant', error_description: 'Refresh token is invalid or expired' };
      }
      if (sourceId && copiedTo) {
        await this.replaceProviderTokens(sourceId, copiedTo, tokenRecord.providerTokensOfAnotherGrant);
      }
      // A store that cannot copy moves them now; the rotated record names their new place once the move succeeded.
      if (sourceId && !this.orchestratedTokenStore.copyTokens) {
        const movedTo = await this.moveProviderTokens(sourceId, accessToken);
        if (movedTo !== sourceId) {
          await this.authorizationStore.storeRefreshToken({
            ...newRefreshRecord,
            providerTokensId: movedTo,
            providerTokensOfAnotherGrant: undefined,
          });
        }
      }
      return newRefreshRecord;
    });
    if ('error' in rotated) return rotated;

    await this.dcrClientRegistry.touch(clientId);
    this.logger.info(`Tokens refreshed for user: ${user.sub}`);

    return {
      access_token: accessToken,
      token_type: dpopJkt === undefined ? 'Bearer' : 'DPoP',
      expires_in: this.accessTokenTtlSeconds,
      refresh_token: rotated.token,
      scope: scopes.join(' '),
    };
  }

  /** Whether a person's subject is in the namespace of workloads (`wag:`) or of clients (`client:`). */
  isReservedPersonSubject(sub: string): boolean {
    return isReservedPersonSubject(sub);
  }

  /** Whether `/oauth/token` accepts the `client_credentials` grant: `auth.clientCredentials`. */
  isClientCredentialsEnabled(): boolean {
    return isOrchestratedMode(this.options) && this.options.clientCredentials === true;
  }

  /**
   * Which grants beside codes and refresh tokens `/oauth/token` redeems at the address `request` came to, and whether a
   * `dcr.clients` entry with one of them signs assertions. The metadata and the announced extensions follow it. A client
   * that signs assertions counts only where an assertion for the issuer named to the request is accepted.
   */
  grantsRedeemedFor(request: ServerRequest): RedeemedGrants {
    // Asked at each `initialize`: a server with neither grant answers without loading @frontmcp/auth
    const { clientCredentials, assertionGrants } = this.options as {
      clientCredentials?: boolean;
      assertionGrants?: unknown;
    };
    if (!clientCredentials && !assertionGrants) {
      return { clientCredentials: false, idJag: false, wag: false, keyClients: false };
    }
    const takesAssertions = clientAssertionIssuers(this.clientAssertionAddress(request)).includes(
      this.issuerFor(request),
    );
    const redeemsAssertionGrants = this.assertionGrantAudienceFor(request) !== undefined;
    const signsAssertions = (client: RegisteredClient) => client.token_endpoint_auth_method === 'private_key_jwt';
    const clientsWith = (grantType: string) =>
      this.dcrClientRegistry
        .preRegisteredClients()
        .filter((client) => client.grant_types.includes(grantType) && (takesAssertions || !signsAssertions(client)));
    const machines = this.isClientCredentialsEnabled() ? clientsWith('client_credentials') : [];
    const idJag = redeemsAssertionGrants && this.hasIdJagEntries();
    const wag = redeemsAssertionGrants && this.hasWagEntries();
    const redeemers = idJag || wag ? clientsWith(JWT_BEARER_GRANT_TYPE) : [];
    return {
      clientCredentials: machines.length > 0,
      idJag,
      wag,
      keyClients: [...machines, ...redeemers].some(signsAssertions),
    };
  }

  /**
   * Issue a token to a client acting for itself (RFC 6749 §4.4): a `dcr.clients` entry that lists the grant and
   * authenticates with its secret or a `private_key_jwt` assertion. Its subject is `client:<client id>`, which no
   * person's subject equals, and with `gty` it makes the caller a `machine` principal. It carries the requested scopes,
   * or all the client's when none is requested, each within the client's `scope` and `allowedScopes`. No refresh token is issued (RFC 6749 §4.4.3).
   */
  async issueClientCredentialsToken(request: {
    clientId: string;
    clientSecret?: PresentedClientSecret;
    clientAssertion: ClientAssertionInput;
    requestedScopes: string[];
    audience: string;
    issuer: string;
    dpopJkt?: string;
    /** The apps a client without an `apps` list may use with these scopes. */
    appsForScopes: (scopes: readonly string[]) => string[];
  }): Promise<TokenResponse | { error: string; error_description: string }> {
    const invalidClient = { error: 'invalid_client', error_description: 'Client authentication failed' };
    const client = this.dcrClientRegistry.get(request.clientId);
    if (!client?.preRegistered) {
      this.logger.warn('Client authentication failed at token endpoint (client_credentials): unknown client');
      return invalidClient;
    }
    if (client.token_endpoint_auth_method === 'none') {
      this.logger.warn('A public client asked for the client_credentials grant');
      return {
        error: 'unauthorized_client',
        error_description: 'A public client may not use the client_credentials grant',
      };
    }
    if (!(await this.authenticatesClient(client, request))) {
      this.logger.warn('Client authentication failed at token endpoint (client_credentials)');
      return invalidClient;
    }
    if (!client.grant_types.includes('client_credentials')) {
      this.logger.warn('Client did not declare the client_credentials grant');
      return {
        error: 'unauthorized_client',
        error_description: 'This client may not use the client_credentials grant',
      };
    }
    const scopes = this.clientCredentialsScopes(client, request.requestedScopes);
    if (!scopes) {
      return { error: 'invalid_scope', error_description: 'None of the requested scopes is allowed for this client' };
    }

    const { SignJWT } = await loadJose();
    const ttlSeconds = Math.min(client.access_token_ttl_seconds ?? Infinity, this.accessTokenTtlSeconds);
    const accessToken = await new SignJWT({
      sub: clientSubjectOf(client.client_id),
      client_id: client.client_id,
      gty: 'client_credentials',
      [CLIENT_PROOF_CLAIM]: clientProofOf(client.token_endpoint_auth_method),
      scope: scopes.join(' '),
      ...(isIncrementalAuthEnabled(this.options) && {
        authorized_apps: client.apps ?? request.appsForScopes(scopes),
      }),
      ...(request.dpopJkt !== undefined && { cnf: { jkt: request.dpopJkt } }),
      ...issuingServerClaim(this.serverName),
    })
      .setProtectedHeader(this.tokenKeys.protectedHeader())
      .setIssuedAt()
      .setIssuer(request.issuer)
      .setAudience(request.audience)
      .setExpirationTime(`${ttlSeconds}s`)
      .setJti(randomUUID())
      .sign(await this.tokenKeys.signingKey());
    this.logger.info(`Machine token issued to client: ${client.client_id}`);
    return {
      access_token: accessToken,
      token_type: request.dpopJkt === undefined ? 'Bearer' : 'DPoP',
      expires_in: ttlSeconds,
      ...(scopes.length > 0 ? { scope: scopes.join(' ') } : {}),
    };
  }

  /** `auth.dpop`: the token endpoint binds tokens to the key of a request that sends a DPoP proof. */
  get dpopOptions(): DpopOptions | undefined {
    return (this.options as { dpop?: DpopOptions }).dpop;
  }

  /**
   * Verify the DPoP proof of a token request (RFC 9449 §5): `htm` POST, `htu` the token endpoint, no access token.
   * @returns the thumbprint of its key, or the refusal
   */
  async verifyTokenRequestProof(proof: string, url: string): Promise<{ jkt: string } | { refusal: string }> {
    const options = this.dpopOptions;
    try {
      const { jkt } = await verifyDpopProof({
        proof,
        method: 'POST',
        url,
        algorithms: options?.algorithms,
        maxAgeSeconds: options?.proofMaxAgeSeconds,
        claimOnce: (key, ttlMs) => this.claimOnce(key, ttlMs),
      });
      return { jkt };
    } catch (err) {
      if (!(err instanceof DpopProofError)) throw err;
      this.logger.warn(`DPoP proof refused at token endpoint: ${err.reason}`);
      return { refusal: err.reason };
    }
  }

  /** `auth.assertionGrants`: the issuers whose JWT authorization grants `/oauth/token` redeems. */
  get assertionGrantsOptions(): AssertionGrantsOptions | undefined {
    return isOrchestratedMode(this.options) ? this.options.assertionGrants : undefined;
  }

  /** Whether `auth.assertionGrants` has a `wag` entry or the registry, so the token endpoint redeems workload grants. */
  hasWagEntries(): boolean {
    const grants = this.assertionGrantsOptions;
    return grants?.registry !== undefined || (grants?.issuers ?? []).some((entry) => entry.profile === 'wag');
  }

  /** Whether `auth.assertionGrants` has an `id-jag` entry or `resolveIssuer`, so the token endpoint redeems ID-JAGs. */
  hasIdJagEntries(): boolean {
    const grants = this.assertionGrantsOptions;
    return grants?.resolveIssuer !== undefined || redeemsIdJags(grants?.issuers ?? []);
  }

  /** `auth.tenant`: how the caller's tenant is read from a verified token. */
  private tenantResolver(): TenantResolver | undefined {
    return (this.options as { tenant?: TenantResolver }).tenant;
  }

  /** The store used assertions (`jti`) are recorded in, once for all servers on it; set at startup. */
  private assertionStore?: WagStore;
  /** Where admitted WAG agents are kept, under this server's prefix; `wagSharedAgentStore` where that store cannot lock. */
  private wagAgentStore?: WagStore;
  private wagSharedAgentStore?: WagStore;
  private wagRedeemerImpl?: WagRedeemer;
  /** The store-backed registry of `wag` entries (`auth.assertionGrants.registry`); set at startup. */
  private wagRegistryImpl?: WagRegistry;

  /**
   * With `auth.assertionGrants`: refuse a tenant setup the server could not read back from its tokens, and choose the
   * store that records each used assertion once for every instance; then what WAG needs besides.
   */
  private async initializeAssertionGrants(): Promise<void> {
    const grants = this.assertionGrantsOptions;
    if (!grants) return;
    const problem = this.idJagTenantProblem(grants);
    if (problem !== undefined) throw new AssertionGrantStartupError(problem);
    if (this.hasWagEntries()) await this.initializeWagStore(grants);
    else if (this.hasIdJagEntries()) this.assertionStore = await this.prepareAssertionStore(grants);
  }

  private idJagTenantProblem(grants: AssertionGrantsOptions): string | undefined {
    return idJagTenantSetupProblem(
      grants,
      this.tenantResolver(),
      issuingServerClaim(this.serverName),
      this.claimsMapping,
    );
  }

  /** The claims that rules read roles, permissions and the user from: no tenant is written to one of them. */
  private get claimsMapping(): AuthoritiesClaimsMapping | undefined {
    return this.scope.metadata.authorities?.claimsMapping;
  }

  /** With a `dcr.clients` entry that signs assertions: record each used one where every instance sees it. */
  private async initializeClientAssertions(): Promise<void> {
    if (!this.isClientCredentialsEnabled() && !this.assertionGrantsOptions) return;
    const clients = this.getDcrConfig()?.clients ?? [];
    if (!clients.some(({ tokenEndpointAuthMethod }) => tokenEndpointAuthMethod === 'private_key_jwt')) return;
    const store = await this.chooseAssertionStore(
      this.allowsPerInstanceReplay(),
      'auth.clientAssertions.allowPerInstanceReplay',
    );
    this.ticketReplayStorage = Promise.resolve(store);
  }

  /** Whether each instance may record on its own what works once (`auth.clientAssertions.allowPerInstanceReplay`). */
  private allowsPerInstanceReplay(): boolean {
    const { clientAssertions } = this.options as { clientAssertions?: ClientAssertionsConfig };
    return clientAssertions?.allowPerInstanceReplay ?? this.assertionGrantsOptions?.allowPerInstanceReplay ?? false;
  }

  private prepareAssertionStore(grants: AssertionGrantsOptions): Promise<StorageAdapter> {
    const isAllowed = grants.allowPerInstanceReplay === true;
    return this.chooseAssertionStore(isAllowed, 'auth.assertionGrants.allowPerInstanceReplay');
  }

  private chooseAssertionStore(
    allowPerInstanceReplay: boolean,
    option: Parameters<typeof prepareAssertionReplayStore>[0]['option'],
  ): Promise<StorageAdapter> {
    return prepareAssertionReplayStore({
      persistent: this.storageAdapter,
      allowPerInstanceReplay,
      option,
      deployment: getRuntimeContext().deployment,
      logger: this.logger,
      createMemory: () => this.createAssertionMemoryStore(),
    });
  }

  /**
   * With a `wag` entry or the registry: refuse a tenant setup the server could not read back, say WAG support is
   * experimental, choose where `jti` records live, bind each static WAG entry id, and open the registry.
   */
  private async initializeWagStore(grants: AssertionGrantsOptions): Promise<void> {
    const wag = await loadWagModules();
    const tenant = this.tenantResolver();
    wag.checkWagTenantSetup(grants, tenant, issuingServerClaim(this.serverName), this.claimsMapping);
    wag.checkWagRegistryTenantSetup(grants, tenant, this.claimsMapping);
    wag.announceWagSupport(this.logger, this.dpopOptions?.required === true);
    const entries = wag.wagEntriesOf(grants);
    const store = await this.prepareAssertionStore(grants);
    const agentCapEntry = entries.find((entry) => entry.maxAgents !== undefined)?.id;
    if (agentCapEntry !== undefined) await wag.checkCompareAndSet(store, agentCapEntry);
    await wag.bindStaticWagEntries(
      {
        store: this.ownWagStore(this.storageAdapter ?? store),
        allowPerInstanceReplay: grants.allowPerInstanceReplay === true,
        logger: this.logger,
      },
      entries,
    );
    this.assertionStore = store;
    this.wagAgentStore = this.ownWagStore(store);
    // Replay kept in memory next to a shared store without conditional writes (KV): agents are admitted there
    if (
      this.storageAdapter &&
      store !== this.storageAdapter &&
      !(this.storageAdapter instanceof MemoryStorageAdapter)
    ) {
      this.wagSharedAgentStore = this.ownWagStore(this.storageAdapter);
    }
    if (grants.registry) await this.initializeWagRegistry(wag, grants, store);
  }

  /** `store` under a prefix that names this server: another server on it has registry entries and agents of its own. */
  private ownWagStore(store: StorageAdapter): StorageAdapter {
    return createNamespacedStorage(store, `wag:${serverKeyPart(this.serverName ?? '')}`);
  }

  /** Open the registry on a store with compare-and-set, disable stored entries that overlap static ones, expose it. */
  private async initializeWagRegistry(
    wag: Awaited<ReturnType<typeof loadWagModules>>,
    grants: AssertionGrantsOptions,
    replayStore: WagStore,
  ): Promise<void> {
    const registryOptions = grants.registry;
    if (!registryOptions) return;
    wag.checkWagRegistrySecret(this.secretConfigured);
    const scope = this.providers.getActiveScope();
    // The scope's authorities engine may be built after this; profile names in admins are checked when evaluated
    const ruleProblems = findAuthoritiesRuleProblems(registryOptions.admins);
    if (ruleProblems.length > 0) {
      throw new wag.WagStartupError(`auth.assertionGrants.registry.admins: ${ruleProblems.join('; ')}`);
    }
    const registryStore = await wag.prepareWagRegistryStore({
      persistent: this.storageAdapter,
      deployment: getRuntimeContext().deployment,
      logger: this.logger,
      memory: async () =>
        replayStore instanceof MemoryStorageAdapter ? replayStore : this.createAssertionMemoryStore(),
    });
    const { createAuthoritiesEngine } = await import('../../front-mcp/authorities-engine.js');
    const fallbackEngine = createAuthoritiesEngine({});
    const tenantClaim = wag.wagTenantClaimFor(grants, this.tenantResolver());
    const previousSecrets = wag.wagRegistryPreviousSecrets(
      registryOptions.previousSecrets,
      this.secret,
      this.logger,
      isProduction(),
    );
    const registry = new WagRegistry({
      store: this.ownWagStore(registryStore),
      macKey: wagRegistryMacKey(this.secret),
      previousMacKeys: previousSecrets.map((secret) => wagRegistryMacKey(secret)),
      options: registryOptions,
      staticEntries: grants.issuers,
      allowedScopes: (this.options as { allowedScopes?: string[] }).allowedScopes,
      maxAccessTokenTtlSeconds: this.accessTokenTtlSeconds,
      tenantsAllowed: tenantClaim !== undefined,
      tenantReadsBack: wag.wagRegistryTenantReadsBack(
        grants,
        this.tenantResolver(),
        issuingServerClaim(this.serverName),
      ),
      logger: this.logger,
      audit: (record) => this.logger.info('WAG registry write', { ...record }),
    });
    registry.onEntriesChanged((entryIds) => this.wagRedeemerImpl?.dropEntryKeys(entryIds));
    await wag.checkStaticIdsNotStored(registry, wag.wagEntriesOf(grants));
    await registry.disableOverlapsWithStatic();
    if (previousSecrets.length > 0) await wag.resealWagRegistry(registry, this.logger);
    this.wagRegistryImpl = registry;
    await this.providers.addDynamicProviders(
      wag.createWagRegistryProviders({
        registry,
        admins: registryOptions.admins,
        engine: () => scope.authoritiesEngine ?? fallbackEngine,
        contextBuilder: () => scope.authoritiesContextBuilder ?? new AuthoritiesContextBuilder(),
        asksByFormElicitation: wag.wagRegistryElicitationCheck(() => scope.notifications),
      }),
    );
    installContextExtensions('wagRegistry', [wag.wagRegistryContextExtension]);
  }

  /**
   * Whether a WAG token this server issued is still good: its entry is static, or stored and active, on its issuer.
   * Fails closed when the registry cannot be read.
   * @experimental
   */
  async isWorkloadEntryLive(workload: { entry: string; issuer: string }): Promise<boolean> {
    try {
      return await this.readWorkloadEntryLive(workload);
    } catch (error) {
      this.logger.error(`The WAG registry could not be read to check a workload token: ${String(error)}`);
      return false;
    }
  }

  /**
   * Whether a token this server issued may still be used: one of a client acting for itself only while the client is
   * registered as it was ({@link isMachineClientLive}), one of an assertion grant only while its entry is live. An
   * ID-JAG's token ends once its entry is removed or changed. Both fail closed when the entry cannot be read.
   */
  async isIssuedTokenLive(claims: Record<string, unknown>): Promise<boolean> {
    return (await this.issuedTokenState(claims)) === 'live';
  }

  /** What {@link isIssuedTokenLive} answers, with why not: `'unchecked'` for an ID-JAG's entry that cannot be read. */
  async issuedTokenState(claims: Record<string, unknown>): Promise<IdJagTokenState> {
    const client = machineClientOf(claims);
    if (client) return this.isMachineClientLive(client) ? 'live' : 'ended';
    if (isIdJagToken(claims)) return (await this.checkAssertedToken(claims)).state;
    const { workload } = detectPrincipal(claims, { issuedHere: true });
    return workload === undefined || (await this.isWorkloadEntryLive(workload)) ? 'live' : 'ended';
  }

  /** {@link issuedTokenState} of an ID-JAG's token, with the entry that was checked. */
  async checkAssertedToken(claims: Record<string, unknown>): Promise<IdJagTokenCheck> {
    try {
      return await this.idJagIssuers.check(claims);
    } catch (error) {
      this.logger.error(`The entry of an ID-JAG's token could not be asked for: ${(error as Error).message}`);
      return { state: 'unchecked' };
    }
  }

  /**
   * Whether a client may still have a token of its own with these scopes: its `dcr.clients` entry is there, has the
   * grant, the scopes and the apps, and authenticates with a key or a secret as it did. A replaced secret or key ends nothing.
   */
  isMachineClientLive({ clientId, proof, scopes, apps = [] }: MachineClientRef): boolean {
    if (!isOrchestratedMode(this.options)) return true;
    const client = this.dcrClientRegistry.get(clientId);
    if (!client?.preRegistered || !this.isClientCredentialsEnabled()) return false;
    if (!client.grant_types.includes('client_credentials')) return false;
    if (proof === undefined || proof !== clientProofOf(client.token_endpoint_auth_method)) return false;
    const allowed = this.scopesOfClient(client);
    const mayUse = (app: string) => !client.apps || client.apps.includes(app);
    return scopes.every((scope) => allowed.includes(scope)) && apps.every(mayUse);
  }

  /**
   * Whether work a WAG principal or a client acting for itself owns (a subscription, run or task) may go on: its entry
   * is live. A record that names none, whose subject is in one of their namespaces, is owned by a removed one. Throws
   * when the registry cannot be read.
   * @experimental
   */
  async isWorkloadOwnerLive(owner: {
    sub?: string;
    workload?: { entry: string; issuer: string };
    client?: MachineClientRef;
  }): Promise<boolean> {
    if (owner.workload) return this.readWorkloadEntryLive(owner.workload);
    if (owner.client) return this.isMachineClientLive(owner.client);
    return !(isOrchestratedMode(this.options) && isReservedPersonSubject(owner.sub ?? ''));
  }

  /** {@link isWorkloadEntryLive}, throwing when the registry cannot be read. */
  private async readWorkloadEntryLive(workload: { entry: string; issuer: string }): Promise<boolean> {
    const grants = this.assertionGrantsOptions;
    const isStatic = (grants?.issuers ?? []).some(
      (entry) => entry.profile === 'wag' && entry.id === workload.entry && entry.issuer === workload.issuer,
    );
    if (isStatic || !grants?.registry) return isStatic;
    await this.ready;
    const registry = this.wagRegistryImpl;
    if (!registry) return false;
    return registry.isLive(workload.entry, workload.issuer);
  }

  /** A dedicated in-memory store that never drops a live key before its TTL. */
  private async createAssertionMemoryStore(): Promise<StorageAdapter> {
    const memory = new MemoryStorageAdapter();
    await memory.connect();
    this.storageClosers.push(() => memory.disconnect());
    return memory;
  }

  private async readyAssertionStore(): Promise<WagStore> {
    await this.ready;
    if (!this.assertionStore) throw new Error('The store of used assertions is not ready');
    return this.assertionStore;
  }

  private async wagRedeemer(): Promise<WagRedeemer> {
    if (this.wagRedeemerImpl) return this.wagRedeemerImpl;
    const wag = await loadWagModules();
    const grants = this.assertionGrantsOptions ?? { issuers: [] };
    this.wagRedeemerImpl ??= new wag.WagRedeemer(
      {
        grants,
        allowedScopes: (this.options as { allowedScopes?: string[] }).allowedScopes,
        tenantClaim: wag.wagTenantClaimFor(grants, this.tenantResolver()),
        incrementalAuth: isIncrementalAuthEnabled(this.options as Parameters<typeof isIncrementalAuthEnabled>[0]),
      },
      {
        logger: wag.redactingLogger(this.logger),
        store: () => this.readyAssertionStore(),
        agentStore: async () => {
          await this.ready;
          return this.wagAgentStore;
        },
        sharedAgentStore: async () => {
          await this.ready;
          return this.wagSharedAgentStore;
        },
        limiter: () => this.ownRateLimiter(),
        sign: (claims) => this.signAssertionGrantToken(claims),
        issuingServer: issuingServerClaim(this.serverName),
        ...(grants.registry !== undefined && {
          registry: {
            entriesFor: async (issuer: string) => {
              await this.ready;
              if (!this.wagRegistryImpl) throw new Error('The WAG registry is not ready');
              return this.wagRegistryImpl.entriesFor(issuer);
            },
            statusOf: (entry) => this.wagRegistryImpl?.statusOf(entry),
            activationOf: (entry) => this.wagRegistryImpl?.activationOf(entry),
            activate: async (entry, grantSubject) =>
              (await this.wagRegistryImpl?.activate(entry, grantSubject)) === true,
          },
        }),
      },
    );
    return this.wagRedeemerImpl;
  }

  /**
   * Redeem a Workload Authorization Grant (draft-carleton-workload-authz-grant-02) for an access token naming
   * `wag:<entry id>:<sub>`, with no client and no refresh token.
   * @experimental
   */
  async redeemWag(request: WagRedemptionRequest): Promise<WagRedemptionResult> {
    return (await this.wagRedeemer()).redeem(request);
  }

  /** Sign an assertion grant's access token whose claims, `iss`, `iat`, `exp` and `jti` included, are already built. */
  private async signAssertionGrantToken(claims: Record<string, unknown>): Promise<string> {
    const { SignJWT } = await loadJose();
    return new SignJWT({ ...claims })
      .setProtectedHeader(this.tokenKeys.protectedHeader())
      .sign(await this.tokenKeys.signingKey());
  }

  /**
   * Whether client credentials sent with a WAG authenticate a registered client by its registered method; they never
   * bind the token to it.
   */
  async authenticatesWagClient(request: {
    clientId: string | undefined;
    clientSecret?: PresentedClientSecret;
    clientAssertion: ClientAssertionInput;
  }): Promise<boolean> {
    if (request.clientId === undefined) return false;
    const registered = await this.dcrClientRegistry.load(request.clientId);
    if (!registered || registered.token_endpoint_auth_method === 'none') return false;
    return this.authenticatesClient(registered, request);
  }

  /**
   * Count a jwt-bearer request against `assertionGrants.rateLimit.perIp` (default 600 per minute); undefined when off.
   * @throws GuardStorageUnavailableError when the limit's store cannot be reached
   */
  async checkJwtBearerRate(clientIp: string | undefined): Promise<RateLimitResult | undefined> {
    const perIp = this.assertionGrantsOptions?.rateLimit?.perIp;
    if (perIp === false) return undefined;
    // The default limit comes with wag entries, the registry or resolveIssuer; configured ID-JAG entries need none
    const asksTheHost = this.assertionGrantsOptions?.resolveIssuer !== undefined;
    if (perIp === undefined && !asksTheHost && !this.hasWagEntries()) return undefined;
    const limit = perIp ?? { maxRequests: 600, windowMs: 60_000 };
    const manager = await this.ownRateLimiter();
    return manager.checkRateLimit(
      'oauth:jwt-bearer',
      { maxRequests: limit.maxRequests, windowMs: limit.windowMs ?? 60_000, partitionBy: 'ip' },
      { sessionId: 'anonymous', clientIp },
    );
  }

  /**
   * Redeem an ID-JAG (SEP-990, draft-ietf-oauth-identity-assertion-authz-grant §4.4) once: the client authenticates as
   * registered here or as its document declares, the ID-JAG is verified for it, and the access token names the ID-JAG's
   * subject (after its entry's `subjectPrefix`) with the identity provider that named it (`sub_id`, unless its entry
   * says that the subjects are this server's own), its client, and the ID-JAG's scopes within `allowedScopes`. Its
   * audience is this server. No refresh token: the client asks its identity provider for a new ID-JAG.
   */
  async redeemIdJag(
    request: IdJagRedemptionRequest & { clientSecret?: PresentedClientSecret; clientAssertion: ClientAssertionInput },
  ): Promise<TokenResponse | IdJagTokenError> {
    const client = await this.idJagClientCheck(request);
    return 'error' in client ? client : this.idJagRedeemer().redeem(request, client);
  }

  private idJagRedeemer(): IdJagRedeemer {
    return (this.idJagRedeemerImpl ??= new IdJagRedeemer(
      {
        grants: this.assertionGrantsOptions ?? { issuers: [] },
        allowedScopes: (this.options as { allowedScopes?: string[] }).allowedScopes,
        tenant: this.tenantResolver(),
        tenantRequired: (this.options as { tenantRequired?: boolean }).tenantRequired,
        ownIssuer: () => this.ownSubjectIssuer(),
        signInIssuer: (issuer) => this.signInIssuer(issuer),
        mayNameTenant: (issuer, tenant, entry) => mayIssuerNameTenant(this.tenantOptionsWith(entry), issuer, tenant),
        claimsMapping: this.claimsMapping,
        incrementalAuth: isIncrementalAuthEnabled(this.options as Parameters<typeof isIncrementalAuthEnabled>[0]),
      },
      {
        logger: this.logger,
        issuers: this.idJagIssuers,
        store: () => this.readyAssertionStore(),
        sign: (claims) => this.signAssertionGrantToken(claims),
        issuingServer: issuingServerClaim(this.serverName),
        isReservedSubject: (subject) => this.isReservedPersonSubject(subject),
      },
    ));
  }

  /** How the client of an ID-JAG request is authenticated; an error for one neither registered nor known by a URL. */
  private async idJagClientCheck(request: {
    clientId: string;
    clientSecret?: PresentedClientSecret;
    clientAssertion: ClientAssertionInput;
  }): Promise<IdJagClientCheck | IdJagTokenError> {
    const { clientId, clientAssertion } = request;
    const invalidClient = { error: 'invalid_client', error_description: 'Client authentication failed' };
    const registered = await this.dcrClientRegistry.load(clientId);
    const readsDocument = !!this.cimdService?.enabled && this.cimdService.isCimdClientId(clientId);
    if (!registered && !readsDocument) {
      this.logger.warn('Client authentication failed at token endpoint (jwt-bearer): unknown client');
      return invalidClient;
    }
    const authenticate = async () => {
      const isConfidential = registered !== undefined && registered.token_endpoint_auth_method !== 'none';
      if (isConfidential && !(await this.authenticatesClient(registered, request))) {
        this.logger.warn('Client authentication failed at token endpoint (jwt-bearer)');
        return invalidClient;
      }
      const declared = await this.checkDeclaredGrant(clientId, JWT_BEARER_GRANT_TYPE, clientAssertion, registered);
      if ('error' in declared) return declared;
      return { authenticated: isConfidential || (declared.authMethod ?? 'none') !== 'none' };
    };
    const presentsCredentials = request.clientSecret !== undefined || clientAssertion.assertion !== undefined;
    return { readsDocument, presentsCredentials, authenticate };
  }

  /** The failed sign-ins and client secrets of the last minutes, by kind and address; each instance counts its own. */
  get failedAttempts(): SessionRateLimiter {
    return (this.failedAttemptsImpl ??= new SessionRateLimiter({ maxRequests: 50, windowMs: 5 * 60_000 }));
  }

  /**
   * Counts an attempt of one kind from the address of the current request as failed, until {@link attemptSucceeded}
   * takes it back; the seconds to wait, and nothing counted, when too many failed.
   */
  countAttempt(kind: string): number | undefined {
    const { allowed, retryAfterMs = 0 } = this.failedAttempts.check(this.attemptKey(kind));
    return allowed ? undefined : Math.ceil(retryAfterMs / 1000);
  }

  attemptSucceeded(kind: string): void {
    this.failedAttempts.giveBack(this.attemptKey(kind));
  }

  private attemptKey(kind: string): string {
    return `${kind}:${requestClientIp() ?? 'unknown'}`;
  }

  /** Whether a client has this id: a registered one, or the URL of a client ID metadata document. */
  async hasClient(clientId: string): Promise<boolean> {
    if (this.cimdService?.enabled && this.cimdService.isCimdClientId(clientId)) return true;
    return (await this.dcrClientRegistry.load(clientId)) !== undefined;
  }

  /** Judges a client's secret; answers 429 instead after too many wrong ones for the client from one address. */
  private verifyClientSecret(
    clientId: string,
    secret: PresentedClientSecret | undefined,
    client: RegisteredClient | undefined,
  ) {
    const attempt = `client:${clientId}`;
    const retryAfter = this.countAttempt(attempt);
    if (retryAfter !== undefined) {
      this.logger.warn(
        'Too many failed client authentications from one address: the request is refused. ' +
          'Behind a proxy, clients share its address unless FRONTMCP_TRUST_PROXY=1 is set.',
      );
      FlowControl.respond(
        httpRespond.json(
          { error: 'too_many_requests', error_description: 'Too many failed client authentications; retry later.' },
          { status: 429, headers: { 'Retry-After': String(retryAfter) } },
        ),
      );
    }
    const verdict = this.dcrClientRegistry.verifyClientSecret(clientId, secret, client);
    if (verdict !== 'invalid') this.attemptSucceeded(attempt);
    return verdict;
  }

  /** Whether the request authenticates the client by the method it was registered with: its secret, or its key. */
  private async authenticatesClient(
    client: RegisteredClient,
    presented: { clientSecret?: PresentedClientSecret; clientAssertion: ClientAssertionInput },
  ): Promise<boolean> {
    const method = client.token_endpoint_auth_method;
    if (method === 'client_secret_basic' || method === 'client_secret_post') {
      return this.verifyClientSecret(client.client_id, presented.clientSecret, client) === 'ok';
    }
    if (method !== 'private_key_jwt') return false;
    try {
      const keys = async (refresh: boolean) => {
        const known = await this.dcrClientRegistry.keysOf(client, refresh);
        if (!known) throw new CimdClientAssertionError(client.client_id, 'no_keys');
        return known;
      };
      const check = this.clientAssertionCheck(client.client_id, presented.clientAssertion, true);
      const verified = await verifyClientAssertion({ ...check, clientId: client.client_id, keys });
      this.noteTokenEndpointAudience(client.client_id, verified, check);
      return true;
    } catch (err) {
      this.logger.warn(`Client assertion refused at token endpoint (client_credentials): ${(err as Error).message}`);
      return false;
    }
  }

  /** What a client's assertion is checked against, and whether it may name the token endpoint (`auth.clientAssertions`). */
  private clientAssertionCheck(
    clientId: string,
    assertion: ClientAssertionInput | undefined,
    isRegistered: boolean,
  ): ClientAssertionCheck {
    const { clientAssertions } = this.options as { clientAssertions?: ClientAssertionsConfig };
    const listed = clientAssertions?.tokenEndpointAudienceClients ?? TOKEN_ENDPOINT_AUDIENCE_CLIENTS;
    return {
      audiences: [],
      ...assertion,
      mayNameTokenEndpoint: mayNameTokenEndpoint(clientId, listed, isRegistered),
      claimOnce: (key, ttlMs) => this.claimOnce(key, ttlMs),
    };
  }

  /** Say once per client that it signs for the token endpoint, so the list of `auth.clientAssertions` can shrink. */
  private noteTokenEndpointAudience(
    clientId: string,
    { audience }: VerifiedClientAssertion,
    { audiences }: ClientAssertionCheck,
  ): void {
    const noted = this.tokenEndpointAudienceNoted;
    if (audiences.includes(audience) || noted.has(clientId) || noted.size >= MAX_NOTED_CLIENTS) return;
    noted.add(clientId);
    this.logger.info(
      `Client ${requestTextForLog(clientId)} signs its client assertions for the token endpoint instead of the issuer (RFC 10070). ` +
        'auth.clientAssertions.tokenEndpointAudienceClients allows it.',
    );
  }

  /**
   * The scopes of a `client_credentials` token: all the client may have when none is requested, else the requested ones
   * among them, which the answer names (RFC 6749 §3.3); undefined when it may have none of those. Official MCP clients
   * request every scope the server publishes.
   */
  private clientCredentialsScopes(client: RegisteredClient, requested: readonly string[]): string[] | undefined {
    const clientScopes = this.scopesOfClient(client);
    if (requested.length === 0) return clientScopes;
    const granted = [...new Set(requested)].filter((scope) => clientScopes.includes(scope));
    return granted.length > 0 ? granted : undefined;
  }

  /** The answer for a grant of which nothing is allowed any more. It has ended: the client starts a new one. */
  private noScopeLeft(credential: string): { error: string; error_description: string } {
    this.logger.warn(`${credential} refused: none of the scopes of its grant is allowed any more`);
    return {
      error: 'invalid_grant',
      error_description: 'Sign in again: none of the scopes of the grant is allowed any more',
    };
  }

  /** The scopes a token of the client's own may have: its `scope` within `allowedScopes`. */
  private scopesOfClient(client: RegisteredClient): string[] {
    const allowedScopes = (this.options as { allowedScopes?: string[] }).allowedScopes;
    return grantScopes(client.scope?.split(' ') ?? [], allowedScopes);
  }

  /**
   * Create an authorization code for a user (called after login)
   */
  async createAuthorizationCode(params: {
    clientId: string;
    redirectUri: string;
    scopes: string[];
    codeChallenge: string;
    userSub: string;
    /** The issuer that named `userSub`, when an upstream provider named it. */
    subjectIssuer?: string;
    /** Who named `userSub`; leave it out only for a grant whose origin is unknown. */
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
    /** The authorization id of the same user's and client's grant the code expands: the new token gets its provider tokens. */
    existingAuthorizationId?: string;
    // Progressive/Incremental authorization: granted app-id set (embedded as the
    // `authorized_apps` claim). Only set when incrementalAuth is enabled.
    authorizedAppIds?: string[];
    // Custom claims from a local authenticate() verifier (Checkpoint 3a)
    customClaims?: Record<string, unknown>;
    // How the client authenticates, recorded when the authorization started; undefined when it wasn't.
    clientAuthMethod: string | undefined;
    /** When the grant started and its user signed in: by default it starts now, at a sign-in of an unknown time. */
    grantTimes?: GrantTimes;
  }): Promise<string> {
    const codeRecord = this.authorizationStore.createCodeRecord({
      clientId: params.clientId,
      redirectUri: params.redirectUri,
      scopes: params.scopes,
      pkce: { challenge: params.codeChallenge, method: 'S256' },
      userSub: params.userSub,
      subjectIssuer: params.subjectIssuer,
      subjectOrigin: params.subjectIssuer !== undefined ? 'issuer' : params.subjectOrigin,
      userEmail: params.userEmail,
      userName: params.userName,
      state: params.state,
      resource: params.resource,
      // Consent and Federated Login Data
      selectedToolIds: params.selectedToolIds,
      selectedProviderIds: params.selectedProviderIds,
      skippedProviderIds: params.skippedProviderIds,
      consentEnabled: params.consentEnabled,
      federatedLoginUsed: params.federatedLoginUsed,
      // Token migration ID (for federated auth)
      pendingAuthId: params.pendingAuthId,
      existingAuthorizationId: params.existingAuthorizationId,
      // Progressive/Incremental authorization: granted app-id set.
      authorizedAppIds: params.authorizedAppIds,
      // Custom claims from a local authenticate() verifier (Checkpoint 3a)
      customClaims: params.customClaims,
      clientAuthMethod: params.clientAuthMethod,
      grantTimes: params.grantTimes,
    });

    await this.authorizationStore.storeAuthorizationCode(codeRecord);
    this.logger.info(`Authorization code created for user: ${params.userSub}`);

    return codeRecord.code;
  }

  protected async initialize(): Promise<void> {
    // A configured signKey that can't be imported stops the server here, not on the first token.
    await this.tokenKeysImpl?.signingKey();

    // Swap in persistent (Redis/SQLite) stores when configured. Runs before the
    // server signals ready, so flows always see the final store instances.
    await this.initializeStores();
    await this.initializeAssertionGrants();
    await this.initializeClientAssertions();
    await this.initializeSingleUseRecords();

    // Bridge declarative `auth.providers` (local-mode multi-provider
    // orchestration) into the upstream-provider registry so the federated
    // /oauth/authorize + /oauth/provider/:id/callback flows can drive them.
    this.registerConfiguredProviders();

    // Remote mode (`mode: 'remote'`): register the flat remote config as the
    // single MANDATORY upstream provider so /oauth/authorize federates straight
    // to the upstream IdP (no in-tree login page) and the provider-callback flow
    // exchanges/stores its tokens + derives the session identity from upstream.
    await this.registerRemoteProvider();

    // Build the per-session credential vault and register `this.credentials`
    // (Checkpoint 3b). Runs after initializeStores so it can share the same
    // persistent StorageAdapter when one is configured.
    await this.initializeCredentialVault();

    // Build the general session secure-secret store and register
    // `this.secureStore` (#470). Runs after initializeStores so it can share the
    // same persistent StorageAdapter when configured for the same backing.
    await this.initializeSecureStore();

    // TODO: create separated jwk service for local/remote auth options
    this.providers.injectProvider({
      value: this.jwks,
      metadata: {
        scope: ProviderScope.GLOBAL,
        name: 'auth:jwk-service',
      },
      provide: JwksService,
    });

    // Register CIMD service if initialized; its cache (Redis with `cimd.cache.type: 'redis'`) is created now
    if (this.cimdService) {
      const cimdService = this.cimdService;
      if (cimdService.enabled && !this.isStartedToBeRead()) await cimdService.initialize();
      this.scope.onDispose(() => cimdService.dispose());
      this.providers.injectProvider({
        value: cimdService,
        metadata: {
          scope: ProviderScope.GLOBAL,
          name: 'auth:cimd-service',
        },
        provide: CimdService,
      });
      this.logger.debug('CIMD service registered');
    }

    await this.registerAuthFlows();

    return Promise.resolve();
  }

  override fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    return fetch(input, init);
  }

  override validate(request: ServerRequest): Promise<void> {
    return Promise.resolve();
  }

  private async registerAuthFlows() {
    const scope = this.providers.getActiveScope();
    await scope.registryFlows(
      wellKnownPrmFlow /** /.well-known/oauth-protected-resource */,
      wellKnownAsFlow /** /.well-known/oauth-authorization-server */,
      wellKnownJwksFlow /** /.well-known/jwks.json */,
      SessionVerifyFlow /** Session verification flow */,
      ...oauthFlows,
    );
  }

  // ============================================
  // Upstream Provider OAuth Methods
  // ============================================

  /**
   * Register an upstream OAuth provider configuration
   */
  registerProvider(config: UpstreamProviderConfig): void {
    this.assertProviderAddress(config.id, 'authorization endpoint', config.authorizationEndpoint);
    this.assertProviderAddress(config.id, 'token endpoint', config.tokenEndpoint);
    if (config.userInfoEndpoint) this.assertProviderAddress(config.id, 'userinfo endpoint', config.userInfoEndpoint);

    // Credentials are bound to the authorization server that issued them
    // (MCP 2026-07-28, SEP-2352). Re-registering a provider under a DIFFERENT
    // issuer means the counterparty changed: the token store refuses and deletes
    // what the old one issued rather than reusing it against the new AS.
    const previous = this.providerConfigs.get(config.id);
    // Compare normalized, exactly as `validateAuthorizationIssuer` does — a bare
    // trailing-slash difference names the SAME issuer and must not throw away
    // working credentials.
    const issuerChanged =
      previous?.issuer !== undefined &&
      config.issuer !== undefined &&
      normalizeIssuer(previous.issuer) !== normalizeIssuer(config.issuer);
    if (issuerChanged) {
      this.logger.warn(
        `Upstream provider "${config.id}" changed issuer (${previous.issuer} → ${config.issuer}); ` +
          `the tokens the previous authorization server issued are no longer used, and users link it again`,
      );
    }

    this.providerConfigs.set(config.id, config);
    this.logger.info(`Registered upstream provider: ${config.id}`);
  }

  private assertProviderAddress(providerId: string, what: string, url: string): void {
    const problem = providerAddressProblem(url);
    if (!problem) return;
    const address = shownAddress(url, { path: true });
    throw new AuthConfigurationError(`Provider "${providerId}": the ${what} ${address} ${problem}`);
  }

  /** The authorization server a provider's tokens come from: its issuer, else its token endpoint. */
  providerAuthorizationServer(providerId: string): string | undefined {
    const config = this.providerConfigs.get(providerId);
    if (!config) {
      return undefined;
    }
    return config.issuer ? normalizeIssuer(config.issuer) : config.tokenEndpoint;
  }

  /**
   * Bridge declarative `auth.providers` (local-mode multi-provider orchestration)
   * into the upstream-provider registry. Runs once during `initialize()`.
   *
   * For each declared provider we map the ergonomic `authorizeUrl`/`tokenUrl`
   * aliases onto the canonical `authorizationEndpoint`/`tokenEndpoint`, default
   * `name`/`scopes`, and compute the per-provider callback URL from the issuer
   * ({@link providerCallbackUrl}). No-op when not local mode or
   * when no providers are declared, so existing configs are unaffected.
   *
   * Security: only non-PII provider metadata is read here; client secrets are
   * kept in the provider config and never logged or exposed to the LLM.
   */
  private registerConfiguredProviders(): void {
    if (!isLocalMode(this.options)) {
      return;
    }
    const providers = this.options.providers;
    if (!providers || providers.length === 0) {
      return;
    }

    for (const p of providers) {
      const authorizationEndpoint = p.authorizationEndpoint ?? p.authorizeUrl;
      const tokenEndpoint = p.tokenEndpoint ?? p.tokenUrl;
      if (!authorizationEndpoint || !tokenEndpoint) {
        // Fail fast: a half-configured provider would silently drop out of the
        // registry, and `handleFederatedAuth` could then fall through to the
        // next provider as if this one were never declared. Rejecting in
        // initialize() (which surfaces via `ready`) forces the config to be
        // fixed before the server accepts traffic.
        const missing = !authorizationEndpoint
          ? !tokenEndpoint
            ? 'authorization and token endpoints'
            : 'authorization endpoint (authorizationEndpoint/authorizeUrl)'
          : 'token endpoint (tokenEndpoint/tokenUrl)';
        throw new Error(`Provider "${p.id}" is missing its ${missing}.`);
      }

      this.registerProvider({
        id: p.id,
        name: p.name ?? p.id,
        authorizationEndpoint,
        tokenEndpoint,
        userInfoEndpoint: p.userInfoEndpoint,
        jwksUri: p.jwksUri,
        clientId: p.clientId,
        clientSecret: p.clientSecret,
        scopes: p.scopes ?? [],
        callbackUrl: this.providerCallbackUrl(p.id),
        issuer: p.issuer,
        additionalIssuers: p.additionalIssuers,
        verifiesEmail: p.verifiesEmail,
      });
    }
  }

  /**
   * The address the OAuth endpoints (`/oauth/...`) are under, for a link made without a request: the pinned issuer,
   * else the one at Vercel's production address, else {@link issuerFor}; without the entry path, which they are not under.
   */
  private oauthAddress(): string {
    const [vercelIssuer] = this.isIssuerPinned() ? [] : this.vercelIssuers();
    const issuer = vercelIssuer ?? this.issuerFor();
    const entryPath = oauthBasePath(this.scope) ? '' : this.scope.fullPath;
    return entryPath && addressPathEndsWith(issuer, entryPath) ? issuer.slice(0, -entryPath.length) : issuer;
  }

  /** Where a provider sends people back to. A provider must know this address beforehand, so no request changes it. */
  private providerCallbackUrl(providerId: string): string {
    const callbackUrl = `${this.oauthAddress()}/oauth/provider/${providerId}/callback`;
    const namesPublicUrl = this.configuredIssuer(this.options) !== undefined || getPinnedPublicUrl() !== undefined;
    if (isProduction() && !namesPublicUrl && !this.isStartedToBeRead()) {
      const sendsBack = `The provider "${providerId}" sends people back to ${callbackUrl}`;
      if (getVercelProductionUrl() && !this.publicHostPinned) {
        this.logger.info(`${sendsBack}. Allow it at the provider, or set FRONTMCP_PUBLIC_URL to use another domain`);
      } else {
        this.logger.warn(
          `${sendsBack}. Set FRONTMCP_PUBLIC_URL to the public address of this server, and allow it at the provider ` +
            `with the path ${new URL(callbackUrl).pathname}`,
        );
      }
    }
    return callbackUrl;
  }

  /**
   * Remote mode (`mode: 'remote'`): register the flat remote config as the
   * SINGLE mandatory upstream provider. Runs once during `initialize()`.
   *
   * The flat fields (`provider` base URL + `clientId`/`clientSecret`/`scopes`)
   * and the `providerConfig` endpoint overrides (`authEndpoint`/`tokenEndpoint`/
   * `userInfoEndpoint`/`jwksUri`) are mapped onto an {@link UpstreamProviderConfig}.
   * Endpoints not explicitly overridden are derived from the `provider` base URL
   * using the standard OIDC paths (`/authorize`, `/token`, `/userinfo`,
   * `/.well-known/jwks.json`) — the same convention `transparent` mode uses for
   * discovery. The provider id comes from `providerConfig.id` when set, else it
   * is derived from the provider hostname (mirroring `deriveProviderId`).
   *
   * Without a `clientId`, `providerConfig.dcrEnabled` registers this server with
   * the provider (RFC 7591) and uses that client; a failed registration fails startup.
   *
   * No-op outside remote mode, so local/public/transparent are unaffected.
   *
   * Security: only non-PII provider metadata is read here; the client secret is
   * kept in the provider config and never logged or exposed to the LLM.
   */
  private async registerRemoteProvider(): Promise<void> {
    if (!isRemoteMode(this.options)) {
      return;
    }

    const options = this.options;
    // eslint-disable-next-line regexp/no-super-linear-move -- the provider URL comes from the server's own config
    const base = options.provider.replace(/\/+$/, '');
    const cfg = options.providerConfig;

    const id = cfg?.id ?? this.deriveRemoteProviderId(options.provider);
    this.remoteProviderIdImpl = id;

    const callbackUrl = this.providerCallbackUrl(id);
    const scopes = options.scopes ?? ['openid'];
    this.assertProviderAddress(id, 'issuer (auth.provider)', options.provider);
    if (this.isStartedToBeRead()) return;
    const client = await this.resolveRemoteClient(options, id, callbackUrl, scopes);
    if (!client) {
      return;
    }

    let discovered: RemoteProviderEndpoints | undefined;
    if (discoversRemoteEndpoints(cfg)) {
      discovered = await discoverRemoteProviderEndpoints(options.provider);
    }

    this.registerProvider({
      id,
      name: cfg?.name ?? id,
      authorizationEndpoint: cfg?.authEndpoint ?? discovered?.authorizationEndpoint ?? `${base}/authorize`,
      tokenEndpoint: cfg?.tokenEndpoint ?? discovered?.tokenEndpoint ?? `${base}/token`,
      userInfoEndpoint: cfg?.userInfoEndpoint ?? discovered?.userInfoEndpoint ?? `${base}/userinfo`,
      jwksUri: cfg?.jwksUri ?? discovered?.jwksUri ?? `${base}/.well-known/jwks.json`,
      jwks: cfg?.jwks,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      scopes,
      callbackUrl,
      // The provider is the issuer, as in transparent mode (#271): an RFC 9207
      // `iss` on its callback and its id_token's `iss` must name it.
      issuer: options.provider,
      additionalIssuers: cfg?.additionalIssuers,
      verifyIssuer: cfg?.verifyIssuer,
      verifiesEmail: cfg?.verifiesEmail,
    });
  }

  /**
   * The client remote mode signs in to the provider with: the configured `clientId`, or one
   * registered with the provider when `providerConfig.dcrEnabled` is set. Undefined when there is neither.
   */
  private async resolveRemoteClient(
    options: RemoteAuthOptions,
    providerId: string,
    callbackUrl: string,
    scopes: string[],
  ): Promise<{ clientId: string; clientSecret?: string } | undefined> {
    const cfg = options.providerConfig;
    if (options.clientId) {
      if (cfg?.dcrEnabled) {
        this.logger.info(`Remote mode: clientId is set, so provider "${providerId}" is not registered dynamically`);
      }
      return { clientId: options.clientId, clientSecret: options.clientSecret };
    }

    if (!cfg?.dcrEnabled) {
      // Without a client we cannot drive the upstream authorization-code flow. Skip registration so
      // the failure is a clear "provider not configured" rather than an upstream 400 mid-redirect.
      this.logger.warn(
        `Remote mode: no clientId configured for provider "${providerId}"; upstream OAuth is not available. ` +
          'Set clientId, or providerConfig.dcrEnabled to register with the provider.',
      );
      return undefined;
    }

    return resolveUpstreamClient({
      provider: options.provider,
      registrationEndpoint: cfg.registrationEndpoint,
      redirectUri: callbackUrl,
      clientName: this.scope.metadata.info?.name ?? 'FrontMCP',
      scopes,
      storage: this.storageAdapter,
      encryptionKey: this.secret,
      logger: this.logger,
    });
  }

  /**
   * Derive a stable provider id from the upstream `provider` base URL, mirroring
   * the detection layer's `deriveProviderId`/`urlToProviderId` (hostname with
   * dots replaced by underscores) so the id is consistent across surfaces.
   */
  private deriveRemoteProviderId(provider: string): string {
    try {
      return new URL(provider).hostname.replace(/\./g, '_');
    } catch {
      return provider.replace(/[^a-zA-Z0-9]/g, '_');
    }
  }

  /**
   * Get provider configuration
   */
  getProviderConfig(providerId: string): UpstreamProviderConfig | undefined {
    return this.providerConfigs.get(providerId);
  }

  /**
   * Build OAuth authorize URL for an upstream provider
   */
  async buildProviderAuthorizeUrl(
    providerId: string,
    params: {
      state: string;
      codeChallenge: string;
      codeChallengeMethod: 'S256';
      scopes?: string[];
    },
  ): Promise<string | null> {
    const config = this.providerConfigs.get(providerId);

    if (!config) {
      this.logger.error(`Provider not found: ${providerId}`);
      return null;
    }

    const url = new URL(config.authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('redirect_uri', config.callbackUrl);
    url.searchParams.set('state', params.state);
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('code_challenge_method', params.codeChallengeMethod);

    const scopes = params.scopes ?? config.scopes;
    if (scopes.length > 0) {
      url.searchParams.set('scope', scopes.join(' '));
    }

    return url.toString();
  }

  /**
   * Exchange authorization code with upstream provider for tokens
   */
  async exchangeProviderCode(
    providerId: string,
    code: string,
    codeVerifier?: string,
  ): Promise<UpstreamTokenResponse | { error: string; error_description: string }> {
    const config = this.providerConfigs.get(providerId);

    if (!config) {
      return {
        error: 'invalid_provider',
        error_description: `Provider not configured: ${providerId}`,
      };
    }

    try {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: config.callbackUrl,
        client_id: config.clientId,
      });

      // Add client secret for confidential clients
      if (config.clientSecret) {
        body.set('client_secret', config.clientSecret);
      }

      // Add PKCE verifier if provided
      if (codeVerifier) {
        body.set('code_verifier', codeVerifier);
      }

      this.logger.debug(`Exchanging code with provider: ${providerId}`);

      const response = await fetchWithoutRedirect(config.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
        signal: AbortSignal.timeout(PROVIDER_ANSWER_TIMEOUT_MS),
      });

      if (!response.ok) {
        const errorData = await readProviderAnswer<ProviderError>(response).catch((): ProviderError => ({}));
        this.logger.error(`Provider token exchange failed: ${response.status}`, errorData);
        return {
          error: errorData.error || 'provider_error',
          error_description: errorData.error_description || `Provider returned ${response.status}`,
        };
      }

      const tokenData = await readProviderAnswer<UpstreamTokenResponse>(response);

      // Defensive: a 200 MUST carry a usable access_token. A misbehaving upstream
      // (or a proxy under load) can return 200 with an error-ish or empty body that
      // omits `access_token`. Without this guard the federated callback stores an
      // empty credential and still mints a JWT that claims the provider is linked,
      // so `this.orchestration.getToken()` later resolves to null. Treat a tokenless
      // 200 as an exchange error so the flow halts and no tokenless JWT is issued.
      if (typeof tokenData?.access_token !== 'string' || tokenData.access_token.length === 0) {
        this.logger.error(`Provider ${providerId} returned 200 without an access_token`);
        return {
          error: 'provider_error',
          error_description: `Provider ${providerId} did not return an access_token`,
        };
      }

      this.logger.info(`Successfully exchanged code with provider: ${providerId}`);

      return tokenData;
    } catch (err) {
      this.logger.error(`Provider token exchange error for ${providerId}:`, err);
      return {
        error: 'provider_error',
        error_description: `Failed to exchange code with provider: ${err}`,
      };
    }
  }

  /**
   * Get user info from upstream provider
   */
  async getProviderUserInfo(
    providerId: string,
    accessToken: string,
    idToken?: string,
  ): Promise<{
    sub: string;
    issuer?: string;
    email?: string;
    name?: string;
    picture?: string;
    claims?: Record<string, unknown>;
  }> {
    const config = this.providerConfigs.get(providerId);

    // The id_token names the user only when it verifies (#271): signed by a key
    // the provider publishes (`providerConfig.jwks` / `jwksUri`), issued by the
    // provider, for THIS client, and not expired. An id_token that doesn't
    // verify, or can't be (no keys or no issuer configured), is ignored and the
    // identity comes from the userinfo endpoint, which answers for the access
    // token.
    if (idToken && config) {
      const claims = await this.verifyProviderIdToken(config, idToken);
      const sub = typeof claims?.['sub'] === 'string' && claims['sub'].trim() ? claims['sub'] : undefined;
      if (claims && sub) {
        const issuer = typeof claims['iss'] === 'string' && claims['iss'] ? normalizeIssuer(claims['iss']) : undefined;
        return {
          sub,
          ...(issuer !== undefined && { issuer }),
          email: claims['email'] as string | undefined,
          name: claims['name'] as string | undefined,
          picture: claims['picture'] as string | undefined,
          claims,
        };
      }
      this.logger.warn(`ID token for ${providerId} was not verified; using the userinfo endpoint for identity`);
    }

    // Try userinfo endpoint if available
    if (config?.userInfoEndpoint) {
      try {
        const response = await fetchWithinOrigin(config.userInfoEndpoint, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(PROVIDER_ANSWER_TIMEOUT_MS),
        });

        if (response.ok) {
          const userInfo = await readProviderAnswer<Record<string, unknown>>(response);
          const sub =
            typeof userInfo['sub'] === 'string' && userInfo['sub'].trim() ? (userInfo['sub'] as string) : undefined;
          if (sub) {
            return {
              sub,
              email: userInfo['email'] as string | undefined,
              name: userInfo['name'] as string | undefined,
              picture: userInfo['picture'] as string | undefined,
              claims: userInfo,
            };
          }
          this.logger.warn(`userinfo for ${providerId} returned no usable sub`);
        } else {
          await response.body?.cancel().catch(() => undefined);
        }
      } catch (err) {
        this.logger.warn(`Failed to get userinfo from ${providerId}: ${err}`);
      }
    }

    // SECURITY: no stable identity could be determined. Previously this returned
    // a DETERMINISTIC placeholder `"${providerId}:unknown"`, so every user who
    // authenticated via such a provider collapsed to ONE shared FrontMCP
    // identity (shared session / credential vault → cross-user exposure). Fail
    // closed instead: the caller must abort the federated login.
    throw new Error(
      `Unable to determine a stable user identity from provider "${providerId}" ` +
        `(no id_token sub and no usable userinfo endpoint)`,
    );
  }

  /**
   * Verify an upstream provider's `id_token` and return its claims, or
   * `undefined` when it doesn't verify or no keys are configured to verify it.
   *
   * Checks the signature against the provider's published keys (inline
   * `jwks`, else `jwksUri`, else the provider's discovery document), the
   * issuer (the provider, plus `additionalIssuers`, unless `verifyIssuer` is
   * false), `exp`, and that `aud` names this client. With no issuer configured
   * (a local-mode provider without `issuer`) the token is not used: a key set
   * an IdP shares between tenants would vouch for every tenant's tokens.
   */
  private async verifyProviderIdToken(
    config: UpstreamProviderConfig,
    idToken: string,
  ): Promise<Record<string, unknown> | undefined> {
    if (!config.jwks?.keys?.length && !config.jwksUri) return undefined;
    if (!config.issuer && config.verifyIssuer !== false) {
      this.logger.warn(`ID token for ${config.id} not used: the provider has no configured issuer to check it against`);
      return undefined;
    }
    const result = await this.jwks.verifyTransparentToken(idToken, [
      {
        id: `upstream:${config.id}`,
        issuerUrl: config.issuer ?? '',
        additionalIssuers: config.additionalIssuers,
        verifyIssuer: config.verifyIssuer,
        jwks: config.jwks,
        jwksUri: config.jwksUri,
      },
    ]);
    if (!result.ok || !result.payload) {
      this.logger.warn(`ID token for ${config.id} failed verification: ${result.error ?? 'unknown'}`);
      return undefined;
    }
    const aud = result.payload['aud'];
    const audiences = typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud : [];
    if (!audiences.includes(config.clientId)) {
      this.logger.warn(`ID token for ${config.id} was issued for another client`);
      return undefined;
    }
    return result.payload;
  }

  /**
   * Refresh tokens from upstream provider
   */
  async refreshProviderToken(
    providerId: string,
    refreshToken: string,
  ): Promise<UpstreamTokenResponse | { error: string; error_description: string; isTemporary?: boolean }> {
    const config = this.providerConfigs.get(providerId);

    if (!config) {
      return {
        error: 'invalid_provider',
        error_description: `Provider not configured: ${providerId}`,
      };
    }

    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: config.clientId,
      });

      if (config.clientSecret) {
        body.set('client_secret', config.clientSecret);
      }

      const response = await fetchWithoutRedirect(config.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
        signal: AbortSignal.timeout(PROVIDER_RENEWAL_TIMEOUT_MS),
      });

      if (!response.ok) {
        const errorData = await readProviderAnswer<ProviderError>(response).catch((): ProviderError => ({}));
        return {
          error: errorData.error || 'provider_error',
          error_description: errorData.error_description || `Provider returned ${response.status}`,
          isTemporary: isTemporaryRefusal(response.status, errorData.error),
        };
      }

      return await readProviderAnswer<UpstreamTokenResponse>(response);
    } catch (err) {
      return {
        error: 'provider_error',
        error_description: `Failed to refresh token with provider: ${err}`,
        isTemporary: true,
      };
    }
  }

  /**
   * What renews an upstream provider's access token with its refresh token when `this.orchestration`
   * finds it expired, or none with `refresh.enabled: false`. Renewals with the same refresh token
   * share one request: a provider that rotates refresh tokens accepts each only once.
   */
  providerTokenRefresher(): TokenRefreshCallback | undefined {
    if (!isOrchestratedMode(this.options) || this.options.refresh?.enabled === false) return undefined;
    return (providerId, refreshToken) => {
      const key = JSON.stringify([providerId, refreshToken]);
      const inFlight = this.providerRenewals.get(key);
      if (inFlight) return inFlight;
      const renewal = this.renewProviderToken(providerId, refreshToken).finally(() =>
        this.providerRenewals.delete(key),
      );
      this.providerRenewals.set(key, renewal);
      return renewal;
    };
  }

  private async renewProviderToken(providerId: string, refreshToken: string): ReturnType<TokenRefreshCallback> {
    const issuer = this.providerAuthorizationServer(providerId);
    const result = await this.refreshProviderToken(providerId, refreshToken);
    if ('error' in result || typeof result.access_token !== 'string' || !result.access_token) {
      this.logger.warn(
        `Provider ${providerId} did not refresh its token: ${'error' in result ? result.error : 'no access_token'}`,
      );
      throw new TokenNotAvailableError(
        `Provider "${providerId}" did not refresh its token; the user has to sign in again`,
        { isTemporary: 'error' in result && result.isTemporary === true },
      );
    }
    return {
      accessToken: result.access_token,
      refreshToken: result.refresh_token,
      expiresIn: result.expires_in,
      issuer,
      idToken: result.id_token,
    };
  }

  /** How long before its expiry a provider token is renewed: `refresh.skewSeconds` (default 60), none with `refresh` off. */
  private providerRefreshSkewMs(): number {
    if (!isOrchestratedMode(this.options) || this.options.refresh?.enabled === false) return 0;
    return (this.options.refresh?.skewSeconds ?? 60) * 1000;
  }
}

/** Whether a client authenticates with nothing but its id (`none`, or unknown): its refresh tokens carry its DPoP key. */
function isPublicClientAuth(authMethod: string | undefined): boolean {
  return authMethod === undefined || authMethod === 'none';
}
