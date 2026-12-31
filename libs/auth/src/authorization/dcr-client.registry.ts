// authorization/dcr-client.registry.ts
//
// Local Authorization Server Dynamic Client Registration (DCR) registry (#462).
//
// Holds the set of OAuth clients the LOCAL AS will accept and enforces the
// declarative `dcr` control surface (enabled flag, redirect_uri / client_id
// allowlists, initial access token). Pre-registered trusted clients are seeded
// at construction so the authorize/token flows accept them without a DCR
// round-trip.
//
// This is instance state on `LocalPrimaryAuth` (not a module-level Map) so each
// server gets an isolated registry and tests don't bleed into one another. With
// a persistent token storage, dynamically registered clients are kept there too
// (#1478), so a restart or another instance on that storage knows them. No PII
// is stored — only OAuth client metadata.

import {
  base64urlDecode,
  sha256,
  sha256Base64url,
  sha256Hex,
  timingSafeEqual,
  TypedStorage,
  type StorageAdapter,
} from '@frontmcp/utils';

import { JWT_BEARER_GRANT_TYPE } from '../assertion-grants/assertion-grants.constants';
import type { JSONWebKeySet } from '../common/jwt.types';
import { AuthInvalidInputError } from '../errors/auth-internal.errors';
import { isSecureIdJagUrl } from '../id-jag/id-jag.config';
import { REFRESH_TOKEN_TTL_MS } from '../session/authorization.store';
import { namedRecord, ownRecord, type RecordServer } from '../session/record-server';
import { isLoopbackRedirectUri } from '../utils/redirect-uri.utils';
import { ClientKeySet, publicKeySetProblem } from './client-key-set';
import { storedClientSchema } from './dcr-client.metadata';

/** A registered OAuth client record held by the local AS. */
export interface RegisteredClient {
  client_id: string;
  client_secret?: string;
  /** The other secret of a pre-registered client whose secret is being replaced: it counts as much as the first. */
  other_client_secret?: string;
  /** Base64url SHA-256 of the secret of a client read from the token storage, which never keeps the secret itself. */
  client_secret_sha256?: string;
  token_endpoint_auth_method:
    'none' | 'client_secret_basic' | 'client_secret_post' | 'private_key_jwt' | 'tls_client_auth';
  grant_types: string[];
  response_types: string[];
  redirect_uris: string[];
  client_name?: string;
  scope?: string;
  /** The public keys of a pre-registered `private_key_jwt` client. */
  jwks?: JSONWebKeySet;
  /** Where such a client publishes them instead. */
  jwks_uri?: string;
  /** The life of the tokens a pre-registered client gets for itself; the server's own when it is not set. */
  access_token_ttl_seconds?: number;
  /** The apps such a client may use, on a server with `incrementalAuth`. */
  apps?: readonly string[];
  /** Seconds since epoch when the client was registered/seeded. */
  created_at: number;
  /** True for clients minted by DCR (vs pre-registered trusted clients). */
  dev: boolean;
  /** True for clients declared via `dcr.clients` (seeded at startup). */
  preRegistered?: boolean;
}

/** The secret a token request presents: one, or each reading of an HTTP Basic header that names the client. */
export type PresentedClientSecret = string | readonly string[];

/** Shape of a pre-registered client as declared in `dcr.clients`. */
export interface PreRegisteredClientInput {
  clientId: string;
  clientSecret?: string | readonly string[];
  redirectUris?: string[];
  clientName?: string;
  tokenEndpointAuthMethod?: 'none' | 'client_secret_basic' | 'client_secret_post' | 'private_key_jwt';
  jwks?: JSONWebKeySet;
  jwksUri?: string;
  accessTokenTtlSeconds?: number;
  apps?: string[];
  grantTypes?: Array<'authorization_code' | 'refresh_token' | 'client_credentials' | typeof JWT_BEARER_GRANT_TYPE>;
  responseTypes?: Array<'code'>;
  scope?: string;
}

/** Resolved DCR configuration consumed by the registry. */
export interface DcrRegistryConfig {
  /**
   * Whether DCR (`POST /oauth/register`) is active. `undefined` means "defer to
   * the historical environment guard" (on in dev, off in production), which the
   * register flow resolves; the registry treats `undefined` as "not explicitly
   * disabled".
   */
  enabled?: boolean;
  allowedRedirectUris?: string[];
  allowedClientIds?: string[];
  initialAccessToken?: string;
  clients?: PreRegisteredClientInput[];
  /**
   * Bound on DYNAMICALLY-registered (DCR) clients. Defaults to 1000. Pre-registered / declarative clients never count.
   *
   * A process keeps at most this many of them in memory. Once full, a registration no token was issued to for an
   * hour makes way for a new one; with a token storage, so does the least recently used client, which is read back
   * from the storage when it is needed. A registration that finds no room is refused. Clients read from the token
   * storage are held apart, at most this many too.
   *
   * With a token storage, the instances on it accept at most this many registrations an hour between them, and a
   * registration no token was issued to is kept there for an hour.
   */
  maxDynamicClients?: number;
}

/** How the token storage keeps clients registered through DCR (#1478). */
export interface DcrClientStoreOptions {
  /**
   * Seconds a client is kept after its last token grant. Defaults to a refresh token's lifetime. One no token was
   * issued to is kept for an hour at most.
   */
  ttlSeconds?: number;
  /**
   * The server these clients belong to: its `info.name`, the same on all its instances. A client that another server
   * registered is not found; one kept without a name, as versions before 2.0 did, is. Without it every client is found.
   */
  serverName?: string;
  /** Told when the store cannot be read or written; the client is then known to this process only. */
  onError?: (operation: 'read' | 'write', error: unknown) => void;
}

/** What the token storage keeps of a client registered through DCR: its secret only as a SHA-256 digest. */
type StoredClient = Omit<RegisteredClient, 'client_secret' | 'dev' | 'preRegistered'> & RecordServer;

/** The life of the server's own access tokens, which no client may have longer ones than. */
const MAX_CLIENT_TOKEN_TTL_SECONDS = 3600;

/** Default cap on dynamically-registered clients when not configured. */
const DEFAULT_MAX_DYNAMIC_CLIENTS = 1000;

/** How long a dynamic registration no token was issued to is kept: in the token storage, and in memory once full. */
const UNUSED_REGISTRATION_TTL_MS = 60 * 60 * 1000;

const storedClientKey = (clientId: string) => `oauth:client:${clientId}`;

/** The token storage counts the registrations at a server in each hour under this key. */
const registrationCountKey = (hour: number, serverName: string | undefined) =>
  `oauth:client-registrations:${serverName === undefined ? '' : `${sha256Hex(serverName).slice(0, 16)}:`}${hour}`;

function toStoredClient(client: RegisteredClient): StoredClient {
  return {
    client_id: client.client_id,
    client_secret_sha256: client.client_secret ? sha256Base64url(client.client_secret) : client.client_secret_sha256,
    token_endpoint_auth_method: client.token_endpoint_auth_method,
    grant_types: client.grant_types,
    response_types: client.response_types,
    redirect_uris: client.redirect_uris,
    client_name: client.client_name,
    scope: client.scope,
    created_at: client.created_at,
  };
}

const isDynamicClient = (client: RegisteredClient) => client.dev && !client.preRegistered;

/**
 * Match `input` against a simple glob where `*` = any run of characters and
 * every other character is matched literally (so a plain string with no `*` is
 * an exact match). Full-string match. Used per-URI-COMPONENT by
 * {@link globMatchRedirectUri} — on its own a `*` here still crosses any
 * character, so it must only ever be applied within a single component.
 *
 * Implemented as a linear two-pointer scan (the classic wildcard-match
 * algorithm) rather than compiling to a RegExp — this avoids the regex engine's
 * backtracking entirely (no `.*.*` ReDoS surface) on the attacker-supplied
 * `redirect_uri` we test allowlist patterns against.
 */
export function globMatch(pattern: string, input: string): boolean {
  let p = 0;
  let i = 0;
  let starIdx = -1; // index in `pattern` of the last `*` seen
  let matchIdx = 0; // index in `input` that the last `*` is currently absorbing up to
  while (i < input.length) {
    if (p < pattern.length && pattern[p] === input[i]) {
      p++;
      i++;
    } else if (p < pattern.length && pattern[p] === '*') {
      starIdx = p;
      matchIdx = i;
      p++;
    } else if (starIdx !== -1) {
      // Backtrack to the last `*` and have it absorb one more input char.
      p = starIdx + 1;
      matchIdx++;
      i = matchIdx;
    } else {
      return false;
    }
  }
  // Consume any trailing `*` in the pattern.
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

/**
 * Split a redirect-URI (or a redirect-URI glob pattern) into components. The
 * authority ends at the FIRST `/`, `?`, or `#`, so nothing after those
 * delimiters is part of scheme/userinfo/host/port. Returns `null` for a
 * non-hierarchical value (no `://`) so the caller can fall back to a
 * whole-string match (e.g. a bare `*` or an opaque `urn:` pattern).
 */
function splitRedirectUri(
  s: string,
): { scheme: string; userinfo: string; host: string; port: string; rest: string } | null {
  const schemeSep = s.indexOf('://');
  if (schemeSep === -1) return null;
  const scheme = s.slice(0, schemeSep);
  const afterScheme = s.slice(schemeSep + 3);
  let boundary = afterScheme.length;
  for (let i = 0; i < afterScheme.length; i++) {
    const ch = afterScheme[i];
    if (ch === '/' || ch === '?' || ch === '#') {
      boundary = i;
      break;
    }
  }
  const authority = afterScheme.slice(0, boundary);
  const rest = afterScheme.slice(boundary); // path + query + fragment (may be '')
  const at = authority.lastIndexOf('@');
  const userinfo = at === -1 ? '' : authority.slice(0, at);
  const hostport = at === -1 ? authority : authority.slice(at + 1);
  let host = hostport;
  let port = '';
  if (hostport.startsWith('[')) {
    // IPv6 literal `[::1]` (optionally `[::1]:port`).
    const close = hostport.indexOf(']');
    if (close !== -1) {
      host = hostport.slice(0, close + 1);
      if (hostport[close + 1] === ':') port = hostport.slice(close + 2);
    }
  } else {
    const colon = hostport.indexOf(':');
    if (colon !== -1) {
      host = hostport.slice(0, colon);
      port = hostport.slice(colon + 1);
    }
  }
  return { scheme, userinfo, host, port, rest };
}

/** Whether a URI holds a backslash (which browsers read as `/` in http and https URLs), a space or a control character. */
function hasAmbiguousCharacter(uri: string): boolean {
  for (let index = 0; index < uri.length; index++) {
    const code = uri.charCodeAt(index);
    if (code <= 0x20 || code === 0x5c || code === 0x7f) return true;
  }
  return false;
}

/**
 * Match a `redirect_uri` against an allowlist glob COMPONENT-BY-COMPONENT so a
 * `*` cannot cross a URI delimiter (`/`, `@`, `?`, `#`, or the host/port `:`).
 *
 * SECURITY: a single whole-string glob lets an attacker satisfy a HOST wildcard
 * with content placed later in the URL — `https://*.example.com/cb` would match
 * `https://evil.com/.example.com/cb` (real host `evil.com`, expected suffix in
 * the path) or the `@`/`?`/`#` variants. Matching scheme / userinfo / host /
 * port / path separately blocks that while preserving subdomain wildcards
 * (`*.example.com`, matched within the single host component) and path
 * wildcards (`/*`, matched within the single path component).
 */
function globMatchRedirectUri(pattern: string, input: string): boolean {
  const p = splitRedirectUri(pattern);
  if (!p) return globMatch(pattern, input); // non-hierarchical pattern (e.g. a lone `*`)
  if (hasAmbiguousCharacter(input)) return false;
  const u = splitRedirectUri(input);
  if (!u) return false; // a hierarchical pattern requires a hierarchical redirect_uri
  return (
    globMatch(p.scheme, u.scheme) &&
    globMatch(p.userinfo, u.userinfo) &&
    globMatch(p.host, u.host) &&
    globMatch(p.port, u.port) &&
    globMatch(p.rest, u.rest)
  );
}

/** The SHA-256 digests of a client's secrets: of those it holds, or the one the token storage kept. */
function secretDigests(client: RegisteredClient): Uint8Array[] {
  const secrets = [client.client_secret, client.other_client_secret].filter((secret) => !!secret);
  if (secrets.length > 0) return secrets.map((secret) => sha256(secret as string));
  return client.client_secret_sha256 ? [base64urlDecode(client.client_secret_sha256)] : [];
}

function isSameDigest(presented: Uint8Array, expected: Uint8Array): boolean {
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/**
 * Refuse a `dcr.clients` entry that would hold the `client_credentials` grant without authenticating, or a
 * `private_key_jwt` entry without keys or with another grant: the code grant checks no assertion for such a client.
 */
function assertClientCredentialsClient(client: PreRegisteredClientInput): void {
  const grantTypes = client.grantTypes ?? ['authorization_code', 'refresh_token'];
  const method = client.tokenEndpointAuthMethod ?? 'none';
  if (grantTypes.includes('client_credentials') && method === 'none') {
    throw new AuthInvalidInputError(
      `dcr.clients "${client.clientId}": a client_credentials client must authenticate with client_secret_basic, client_secret_post or private_key_jwt`,
    );
  }
  const assertionGrantsOnly =
    grantTypes.length > 0 &&
    grantTypes.every((grantType) => grantType === 'client_credentials' || grantType === JWT_BEARER_GRANT_TYPE);
  const hasKeys = !!client.jwks?.keys.length || client.jwksUri !== undefined;
  if (method === 'private_key_jwt' && (!assertionGrantsOnly || !hasKeys)) {
    throw new AuthInvalidInputError(
      `dcr.clients "${client.clientId}": a private_key_jwt client needs jwks or jwksUri, and only the client_credentials or jwt-bearer grants`,
    );
  }
  const problem = secretsProblem(client) ?? keysProblem(client) ?? ownTokenProblem(client, grantTypes);
  if (problem) throw new AuthInvalidInputError(`dcr.clients "${client.clientId}": ${problem}`);
}

/** Why the secrets of an entry cannot be used: one, or two while the first replaces the second. */
function secretsProblem({ clientSecret }: PreRegisteredClientInput): string | undefined {
  if (clientSecret === undefined) return undefined;
  const secrets = [clientSecret].flat();
  if (secrets.length === 0 || secrets.length > 2) return 'clientSecret takes one secret, or two while one is replaced';
  if (secrets.some((secret) => secret.trim() === '')) return 'a clientSecret is blank';
  return secrets[0] === secrets[1] ? 'the two values of clientSecret are the same' : undefined;
}

/** Why the keys of an entry cannot be used: public ones, from one place. */
function keysProblem({ jwks, jwksUri }: PreRegisteredClientInput): string | undefined {
  if (jwks && jwksUri !== undefined) return 'it takes jwks or jwksUri, not both';
  if (jwksUri !== undefined && !isSecureIdJagUrl(jwksUri)) return 'jwksUri must be https, or http on a loopback host';
  const problem = jwks && publicKeySetProblem(jwks);
  return problem && `jwks cannot be used: ${problem}`;
}

/** Why what an entry says of the client's own tokens cannot be used; `accessTokenTtlSeconds` only shortens them. */
function ownTokenProblem(
  { accessTokenTtlSeconds: seconds, apps }: PreRegisteredClientInput,
  grantTypes: readonly string[],
): string | undefined {
  const option = seconds === undefined ? apps && 'apps' : 'accessTokenTtlSeconds';
  if (option && !grantTypes.includes('client_credentials')) {
    return `${option} is for the client_credentials grant, which its grantTypes do not have`;
  }
  if (seconds === undefined) return undefined;
  const isUsable = Number.isInteger(seconds) && seconds > 0 && seconds <= MAX_CLIENT_TOKEN_TTL_SECONDS;
  return isUsable
    ? undefined
    : `accessTokenTtlSeconds must be a whole number from 1 to ${MAX_CLIENT_TOKEN_TTL_SECONDS}`;
}

/**
 * Local-AS DCR client registry. Seeded from `dcr.clients` at construction and
 * mutated by `POST /oauth/register` at runtime.
 */
export class DcrClientRegistry {
  /** Pre-registered clients, and the dynamic ones registered here, least recently used first. */
  private readonly clients = new Map<string, RegisteredClient>();
  /** The dynamic clients in {@link clients} a token was issued to. */
  private readonly grantedClients = new Set<string>();
  /** What the pre-registered clients with a `jwksUri` publish there, by client id. */
  private readonly keySets = new Map<string, ClientKeySet>();
  /** Clients read from the token storage, oldest first, at most the dynamic-client cap. */
  private readonly storedClients = new Map<string, RegisteredClient>();
  private store?: {
    adapter: StorageAdapter;
    storage: TypedStorage<StoredClient>;
    ttlSeconds: number;
    serverName?: string;
    onError?: DcrClientStoreOptions['onError'];
  };
  /** Configured redirect_uri allowlist globs (matched via `globMatch`). */
  private readonly redirectGlobs: string[] | undefined;

  constructor(private readonly config: DcrRegistryConfig = {}) {
    this.redirectGlobs = config.allowedRedirectUris;
    this.seedPreRegisteredClients();
  }

  /** Seed `dcr.clients` so the authorize/token flows accept them without DCR. */
  private seedPreRegisteredClients(): void {
    const clients = this.config.clients ?? [];
    const now = Math.floor(Date.now() / 1000);
    for (const c of clients) {
      assertClientCredentialsClient(c);
      const [secret, otherSecret] = [c.clientSecret ?? []].flat();
      this.clients.set(c.clientId, {
        client_id: c.clientId,
        client_secret: secret,
        other_client_secret: otherSecret,
        token_endpoint_auth_method: c.tokenEndpointAuthMethod ?? 'none',
        grant_types: c.grantTypes ?? ['authorization_code', 'refresh_token'],
        response_types: c.responseTypes ?? ['code'],
        redirect_uris: c.redirectUris ?? [],
        client_name: c.clientName,
        scope: c.scope,
        jwks: c.jwks,
        jwks_uri: c.jwksUri,
        access_token_ttl_seconds: c.accessTokenTtlSeconds,
        apps: c.apps,
        created_at: now,
        dev: false,
        preRegistered: true,
      });
    }
  }

  /**
   * Keep clients registered through DCR in `storage` too, so a restart or another instance on the same storage knows
   * them (#1478). Pre-registered clients stay in memory: they are seeded from `dcr.clients` at every start.
   */
  useStore(storage: StorageAdapter, options: DcrClientStoreOptions = {}): void {
    this.store = {
      adapter: storage,
      storage: new TypedStorage<StoredClient>(storage),
      ttlSeconds: options.ttlSeconds ?? Math.floor(REFRESH_TOKEN_TTL_MS / 1000),
      serverName: options.serverName,
      onError: options.onError,
    };
  }

  /**
   * The public keys of a pre-registered `private_key_jwt` client; undefined for one without any. `refresh` asks for
   * them again when an assertion names a key they lack.
   * @throws when they cannot be read from its `jwksUri`
   */
  async keysOf({ client_id, jwks, jwks_uri }: RegisteredClient, refresh: boolean): Promise<JSONWebKeySet | undefined> {
    if (jwks || !jwks_uri) return jwks;
    const keySet = this.keySets.get(client_id) ?? new ClientKeySet(jwks_uri);
    this.keySets.set(client_id, keySet);
    return keySet.keys(refresh);
  }

  /** The clients `dcr.clients` declares. */
  preRegisteredClients(): RegisteredClient[] {
    return [...this.clients.values()].filter((client) => client.preRegistered);
  }

  /** Look up a client by id (pre-registered, registered by this process, or already read by {@link load}). */
  get(clientId: string): RegisteredClient | undefined {
    return this.clients.get(clientId) ?? this.storedClients.get(clientId);
  }

  /**
   * {@link get}, reading the token storage when this process does not know the client: one registered before a
   * restart or on another instance. A store that cannot be read finds no client, and so does a stored client that
   * `/oauth/register` would not accept now: one of another shape or size, or with a redirect URI it refuses.
   */
  async load(clientId: string): Promise<RegisteredClient | undefined> {
    const known = this.get(clientId);
    if (known || !this.store) return known;
    const parsed = storedClientSchema.safeParse(await this.readOwnStored(clientId));
    if (!parsed.success || parsed.data.client_id !== clientId || !this.followsRegistrationRules(parsed.data)) {
      return undefined;
    }
    const client: RegisteredClient = { ...parsed.data, dev: true };
    if (this.storedClients.size >= this.dynamicClientCap()) {
      const oldest = this.storedClients.keys().next().value;
      if (oldest !== undefined) this.storedClients.delete(oldest);
    }
    this.storedClients.set(clientId, client);
    return client;
  }

  /** What the token storage keeps of `clientId`, unless another server registered it; null when it cannot be read. */
  private async readOwnStored(clientId: string): Promise<StoredClient | null> {
    const { storage, serverName, onError } = this.store!;
    try {
      const stored = await storage.get(storedClientKey(clientId));
      return stored && ownRecord<StoredClient>(stored, serverName, 'accepted');
    } catch (error) {
      onError?.('read', error);
      return null;
    }
  }

  /**
   * Keep a client this process registered in the token storage, for an hour until a token is issued to it. False,
   * and the client is dropped, when the storage already took as many registrations this hour as the cap allows. A
   * count that cannot be taken, or a write that fails, leaves it known to this process only, and counts it nowhere.
   */
  async persist(client: RegisteredClient): Promise<boolean> {
    if (!this.store || !isDynamicClient(client)) return true;
    let reservedHour: number | undefined;
    try {
      reservedHour = await this.reserveRegistration();
    } catch (error) {
      this.store.onError?.('write', error);
      return true;
    }
    if (reservedHour === undefined) {
      this.forget(client.client_id);
      return false;
    }
    const written = await this.write(client, Math.min(this.store.ttlSeconds, UNUSED_REGISTRATION_TTL_MS / 1000));
    if (!written) await this.releaseRegistration(reservedHour);
    return true;
  }

  /**
   * Count a registration in this hour of the token storage, and answer that hour; undefined, with the count taken
   * back, when this hour's and the last hour's reach the cap, so a refused registration counts against no later one.
   */
  private async reserveRegistration(): Promise<number | undefined> {
    const { adapter, serverName } = this.store!;
    const hour = Math.floor(Date.now() / UNUSED_REGISTRATION_TTL_MS);
    const counted = await adapter.incr(registrationCountKey(hour, serverName));
    let admitted = false;
    try {
      await adapter.expire(registrationCountKey(hour, serverName), (2 * UNUSED_REGISTRATION_TTL_MS) / 1000);
      const previous = Number(await adapter.get(registrationCountKey(hour - 1, serverName))) || 0;
      admitted = counted + previous <= this.dynamicClientCap();
    } finally {
      if (!admitted) await this.releaseRegistration(hour);
    }
    return admitted ? hour : undefined;
  }

  private async releaseRegistration(hour: number): Promise<void> {
    try {
      await this.store!.adapter.decr(registrationCountKey(hour, this.store!.serverName));
    } catch (error) {
      this.store!.onError?.('write', error);
    }
  }

  /** Write the client's row; whether it was written. */
  private async write(client: RegisteredClient, ttlSeconds: number): Promise<boolean> {
    try {
      const stored = namedRecord(toStoredClient(client), this.store!.serverName);
      await this.store!.storage.set(storedClientKey(client.client_id), stored, { ttlSeconds });
      return true;
    } catch (error) {
      this.store!.onError?.('write', error);
      return false;
    }
  }

  private forget(clientId: string): void {
    this.clients.delete(clientId);
    this.grantedClients.delete(clientId);
  }

  /**
   * After a token grant to a dynamically registered client, keep it in the token storage for another TTL. That holds
   * when this process no longer has it in memory too: a {@link load} for another client can drop it while the grant
   * runs, and its refresh token still gets a whole lifetime. A client that another server registered is left as it is.
   */
  async touch(clientId: string): Promise<void> {
    const registered = this.clients.get(clientId);
    if (registered && isDynamicClient(registered)) {
      this.clients.delete(clientId);
      this.clients.set(clientId, registered);
      this.grantedClients.add(clientId);
    }
    if (!this.store) return;
    const client = this.get(clientId);
    if (client ? !isDynamicClient(client) : !(await this.readOwnStored(clientId))) return;
    let extended: boolean;
    try {
      extended = await this.store.storage.expire(storedClientKey(clientId), this.store.ttlSeconds);
    } catch (error) {
      this.store.onError?.('write', error);
      return;
    }
    const known = this.get(clientId) ?? client;
    if (!extended && known) await this.write(known, this.store.ttlSeconds);
  }

  /**
   * Authenticate a client at the token endpoint (RFC 6749 §2.3 / §3.2.1).
   *
   * - `'unknown'`  — the client id is not registered (caller decides; today's
   *   public / CIMD clients are unregistered and treated as "no secret to
   *   verify").
   * - `'ok'`       — public client (`none`), or a confidential client whose
   *   presented secret matched (constant-time, every reading of it compared).
   * - `'invalid'`  — a confidential client with a missing or wrong secret. The
   *   caller MUST reject with `invalid_client`.
   *
   * SECURITY: previously the token endpoint verified only `client_id` equality,
   * so a DCR-minted `client_secret` was never checked and a "confidential"
   * client was effectively public. This restores confidential-client
   * authentication with a timing-safe comparison.
   */
  verifyClientSecret(
    clientId: string,
    presentedSecret: PresentedClientSecret | undefined,
    // The registration a caller already read with {@link load}: a load for another client can drop it from memory.
    client: RegisteredClient | undefined = this.get(clientId),
  ): 'unknown' | 'ok' | 'invalid' {
    if (!client) return 'unknown';
    const method = client.token_endpoint_auth_method;
    const isConfidential = method === 'client_secret_basic' || method === 'client_secret_post';
    if (!isConfidential) return 'ok';
    // A confidential client with no stored secret is a server misconfiguration;
    // fail closed rather than silently accept an empty secret.
    const expected = secretDigests(client);
    if (expected.length === 0) return 'invalid';
    const secrets = typeof presentedSecret === 'string' ? [presentedSecret] : (presentedSecret ?? []);
    // Compare fixed-length SHA-256 digests to avoid leaking length/content via timing, and all of them to not say which.
    const presented = secrets.filter((secret) => secret !== '').map((secret) => sha256(secret));
    const matching = presented.flatMap((digest) => expected.map((own) => isSameDigest(digest, own)));
    return matching.includes(true) ? 'ok' : 'invalid';
  }

  /** Whether a client id is known to the registry (see {@link get}). */
  has(clientId: string): boolean {
    return this.get(clientId) !== undefined;
  }

  /**
   * Add a dynamically-registered client (called by the register flow).
   *
   * @returns `true` if the client was registered, `false` if the dynamic-client
   * capacity is reached and no client makes way (see `maxDynamicClients`).
   *
   * `POST /oauth/register` may be open to anyone, so the clients it adds are
   * bounded. A client a token was issued to is dropped only where the token
   * storage keeps it, so a registered client (including a confidential one with
   * a `client_secret`) is never lost. The register flow surfaces `false` as a
   * `temporarily_unavailable` error. Pre-registered / declarative clients are
   * exempt and never count toward the cap.
   */
  register(client: RegisteredClient): boolean {
    // Re-registering an existing dynamic client id is an update, not growth.
    const isNew = !this.clients.has(client.client_id);
    if (isNew && this.countDynamicClients() >= this.dynamicClientCap() && !this.makeRoom()) {
      return false;
    }
    this.clients.set(client.client_id, client);
    return true;
  }

  /**
   * Drop one dynamic client to make room for another: the oldest no token was issued to for an hour, else, with a
   * token storage, the least recently used one, which {@link load} reads back from there.
   */
  private makeRoom(): boolean {
    const unusedBefore = Date.now() - UNUSED_REGISTRATION_TTL_MS;
    let leastRecentlyUsed: string | undefined;
    for (const [clientId, client] of this.clients) {
      if (!isDynamicClient(client)) continue;
      if (!this.grantedClients.has(clientId) && client.created_at * 1000 <= unusedBefore) {
        this.forget(clientId);
        return true;
      }
      leastRecentlyUsed ??= clientId;
    }
    if (!this.store || leastRecentlyUsed === undefined) return false;
    this.forget(leastRecentlyUsed);
    return true;
  }

  /** Configured dynamic-client cap, falling back to the default when invalid. */
  private dynamicClientCap(): number {
    const configured = this.config.maxDynamicClients;
    // A negative / NaN / non-integer cap would either disable the bound or throw
    // during comparison — fall back to the safe default instead.
    return Number.isSafeInteger(configured) && (configured as number) >= 0
      ? (configured as number)
      : DEFAULT_MAX_DYNAMIC_CLIENTS;
  }

  private countDynamicClients(): number {
    let n = 0;
    for (const c of this.clients.values()) if (isDynamicClient(c)) n++;
    return n;
  }

  /** Whether `/oauth/register` accepts `redirectUri`: one on the allowlist when one is configured, else a loopback one. */
  isRegistrableRedirectUri(redirectUri: string): boolean {
    return this.hasRedirectAllowlist() ? this.isRedirectUriAllowed(redirectUri) : isLoopbackRedirectUri(redirectUri);
  }

  /** Whether a stored client is one `/oauth/register` accepts now: the grant, response type and redirect URIs. */
  private followsRegistrationRules(
    client: Pick<RegisteredClient, 'grant_types' | 'response_types' | 'redirect_uris'>,
  ): boolean {
    return (
      client.grant_types.includes('authorization_code') &&
      client.response_types.includes('code') &&
      client.redirect_uris.every((uri) => this.isRegistrableRedirectUri(uri))
    );
  }

  /** Whether a redirect_uri allowlist is configured; an empty one permits no redirect_uri. */
  hasRedirectAllowlist(): boolean {
    return this.redirectGlobs !== undefined;
  }

  /**
   * Whether `redirectUri` is permitted by the configured allowlist. Always
   * `true` when no allowlist is configured (preserves default behavior).
   */
  isRedirectUriAllowed(redirectUri: string): boolean {
    return this.redirectGlobs?.some((glob) => globMatchRedirectUri(glob, redirectUri)) ?? true;
  }

  /** Whether a client-id allowlist is configured; an empty one permits no client id. */
  hasClientIdAllowlist(): boolean {
    return this.config.allowedClientIds !== undefined;
  }

  /**
   * Whether `clientId` is permitted by the configured client-id allowlist.
   * Always `true` when no allowlist is configured (preserves default behavior).
   */
  isClientIdAllowed(clientId: string): boolean {
    return this.config.allowedClientIds?.includes(clientId) ?? true;
  }

  /** Whether an initial access token is required for DCR registration. */
  requiresInitialAccessToken(): boolean {
    return typeof this.config.initialAccessToken === 'string' && this.config.initialAccessToken.length > 0;
  }

  /**
   * Constant-time check of a presented bearer token against the configured
   * initial access token. Returns `false` when none is configured (callers
   * should gate on {@link requiresInitialAccessToken} first).
   */
  verifyInitialAccessToken(presented: string | undefined): boolean {
    const expected = this.config.initialAccessToken;
    if (!expected) {
      return false;
    }
    if (typeof presented !== 'string' || presented.length === 0) {
      return false;
    }
    // Hash both sides to fixed-length (32-byte) digests before the constant-time
    // compare, so neither the comparison time nor `timingSafeEqual`'s
    // equal-length requirement leaks the token length.
    return timingSafeEqual(sha256(presented), sha256(expected));
  }
}
