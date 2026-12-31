import {
  chooseTokenRequestAuth,
  ID_JAG_GRANT_PROFILE,
  isTemporaryRefusal,
  JWT_BEARER_GRANT_TYPE,
  readIdToken,
  redeemIdJag,
  requestIdJag,
  TokenEndpointError,
  type ProviderSignInProof,
  type TokenEndpointClient,
  type TokenEndpointResponse,
  type TokenRequestClient,
} from '@frontmcp/auth';
import { isSecureIdJagUrl } from '@frontmcp/auth/schemas';
import { escapeControlCharacters, redactSecrets, SharedRun, shownAddress } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../common';
import type { RemoteClientCredentials, RemoteEnterpriseAuthConfig } from '../common/metadata/app.metadata';
import { callFailureText, RemoteAuthError } from '../errors/remote.errors';
import type { SignInProofs } from './provider-sign-in-proofs';
import { findIssuerMetadata, findResourceMetadata, METADATA_TIMEOUT_MS } from './remote-discovery';
import { remoteClientKey } from './remote-oauth';
import { withHeaders, type RemoteTokenSource } from './remote-request-headers';
import { signInEnded, signInExpired, type SignedInPerson } from './signed-in-person';

/** A token is renewed this long before it ends, or a quarter of its life when that is shorter. */
const EXPIRY_MARGIN_MS = 30_000;
/** How long a token without `expires_in` is taken to live. */
const DEFAULT_TOKEN_LIFE_MS = 60_000;
/** The most tokens one remote keeps, one per person and sign-in; the same count of failed sign-ins. */
const MAX_KEPT = 1_000;
/** How long a person whose sign-in at the remote failed waits for the next one: 1 s, 2 s, 4 s and so on, up to 60 s. */
const FIRST_WAIT_MS = 1_000;
const MAX_WAIT_MS = 60_000;
/** How old the last check of a sign-in may be while a long call goes on: it polls with a token that still lives. */
const SIGN_IN_CHECK_MS = 1_000;
/** How long the metadata of the remote and of its two authorization servers counts. */
const METADATA_LIFE_MS = 60 * 60_000;
/** Metadata this old is read again when a token endpoint it names does not work: the endpoint may have moved. */
const METADATA_RETRY_MS = 60_000;

/** The refusals only the person can clear, by signing in again. */
const NEEDS_NEW_SIGN_IN = [
  'login_required',
  'interaction_required',
  'consent_required',
  'insufficient_user_authentication',
];
const SIGN_IN_FAILED = 'the sign-in there failed';
const SIGN_IN_AGAIN = 'the sign-in there failed; sign in again to this server';

/** The two token endpoints of a sign-in at the remote, each found in the metadata of its configured issuer. */
interface TokenServers {
  identityProvider: TokenEndpointClient;
  authorizationServer: TokenEndpointClient;
  /** The remote's resource identifier. */
  resource: string;
}

interface RemoteToken {
  accessToken: string;
  freshUntil: number;
}

/** The sign-in of one person at the remote, and its token once it is issued. */
interface RemoteSignIn {
  run: SharedRun<RemoteToken>;
  token?: RemoteToken;
  /** When the person was last found signed in here. */
  checkedAt: number;
}

interface FailedSignIn {
  error: RemoteAuthError;
  count: number;
  retryAt: number;
}

/** Why a sign-in failed, for the log; the caller gets `answer`, or reads only that it failed. */
class SignInProblem extends Error {
  constructor(
    reason: string,
    readonly answer?: RemoteAuthError,
  ) {
    super(reason);
  }
}

/**
 * Access tokens for one remote with `remoteAuth: { mode: 'enterprise' }`: one per signed-in person, tenant and sign-in
 * (SEP-990). What proves the person's sign-in is exchanged for an ID-JAG at the identity provider, which is redeemed
 * once at the configured authorization server. A failure asks for a new ID-JAG, and never for another credential.
 */
export class RemoteEnterpriseTokenSource {
  private servers = new SharedRun<TokenServers>({ keepsResult: true });
  private serversAskedAt = Number.NEGATIVE_INFINITY;
  private readonly signIns = new Map<string, RemoteSignIn>();
  private readonly failures = new Map<string, FailedSignIn>();
  /** The client session of each person's last call. */
  private readonly clientSessions = new Map<string, string>();
  /** Client sessions that ended; work of theirs may still run. */
  private readonly endedClientSessions = new Set<string>();
  /** This server's client at each of the two servers. */
  private readonly clients: Record<'idp' | 'remote', TokenRequestClient>;
  private warnedOfProfiles = false;

  constructor(
    private readonly appId: string,
    private readonly remoteUrl: string,
    private readonly config: RemoteEnterpriseAuthConfig,
    private readonly deps: { logger: Pick<FrontMcpLogger, 'warn'>; signInProofs?: SignInProofs },
  ) {
    if (!isSecureIdJagUrl(remoteUrl)) {
      const address = shownAddress(remoteUrl, { path: true });
      throw new RemoteAuthError(
        appId,
        `remoteAuth enterprise needs an https URL (http only on a loopback host), not ${address}`,
      );
    }
    this.clients = {
      idp: this.clientOf(config.idp, 'remoteAuth.idp.clientKey'),
      remote: this.clientOf(config, 'remoteAuth.clientKey'),
    };
  }

  private clientOf(
    client: Pick<RemoteEnterpriseAuthConfig, 'clientId' | keyof RemoteClientCredentials>,
    keyPath: string,
  ): TokenRequestClient {
    const { clientId, clientSecret, clientKey, signClientAssertion, tokenEndpointAuthMethod } = client;
    const key = clientKey && remoteClientKey(this.appId, clientKey, keyPath);
    return { clientId, clientSecret, clientKey: key, signClientAssertion, tokenEndpointAuthMethod };
  }

  /** What sends the requests of one person's connection: each carries that person's token, whoever makes the call. */
  tokensOf(person: SignedInPerson): RemoteTokenSource {
    let latest: RemoteToken | undefined;
    return {
      send: async (input, init, extra, authInfo = person.authInfo, sent) => {
        const sendWith = (token: RemoteToken) => {
          latest = token;
          return fetch(input, withHeaders(init, { ...extra, authorization: `Bearer ${token.accessToken}` }, sent));
        };
        // A request that ends the session or a task, also after a sign-out, asks for no other token
        const isLast = init?.method === 'DELETE' || new Headers(init?.headers).get('mcp-method') === 'tasks/cancel';
        if (isLast && latest) return sendWith(latest);
        return this.send(person, authInfo.sessionId, sendWith);
      },
    };
  }

  /**
   * Whether the person is still signed in: this server keeps their sign-in, or a `subjectToken` callback has a proof.
   * @throws RemoteAuthError once they are not, or the callback cannot say; their token is dropped
   */
  async assertSignedIn(person: SignedInPerson): Promise<void> {
    const isSignedIn = await this.isSignedIn(person).catch((error: unknown) => {
      this.forget(person.key);
      throw this.failureOf(error, []);
    });
    const signIn = this.signIns.get(person.key);
    if (signIn) signIn.checkedAt = Date.now();
    if (isSignedIn) return;
    this.forget(person.key);
    throw signInEnded(this.appId);
  }

  private async isSignedIn(person: SignedInPerson): Promise<boolean> {
    const { idp, subjectToken } = this.config;
    if (subjectToken) return (await this.askForProof(subjectToken, person)) !== undefined;
    return (await this.deps.signInProofs?.stands(idp, person.token)) === true;
  }

  /**
   * Notes the client session a person makes a call in: its end drops their token. A call in a session that had ended
   * resumes it.
   */
  keepClientSession({ key, authInfo }: SignedInPerson): void {
    if (!authInfo.sessionId) return;
    this.endedClientSessions.delete(authInfo.sessionId);
    this.clientSessions.delete(key);
    makeRoom(this.clientSessions);
    this.clientSessions.set(key, authInfo.sessionId);
  }

  /**
   * Notes the client session of a request when the one of the person's last call has ended since.
   * @throws RemoteAuthError when that of the request has ended too: nothing would drop the token
   */
  private assertClientSession({ key }: SignedInPerson, clientSessionId: string | undefined): void {
    if (clientSessionId === undefined || this.clientSessions.has(key)) return;
    if (this.hasEnded(clientSessionId)) throw signInEnded(this.appId);
    makeRoom(this.clientSessions);
    this.clientSessions.set(key, clientSessionId);
  }

  /** Whether a client session has ended, and no call was made in it since. */
  hasEnded(clientSessionId: string | undefined): boolean {
    return clientSessionId !== undefined && this.endedClientSessions.has(clientSessionId);
  }

  /** Drops the tokens of the people who used this client session last. */
  endClientSession(clientSessionId: string): void {
    makeRoom(this.endedClientSessions);
    this.endedClientSessions.add(clientSessionId);
    for (const [key, sessionId] of this.clientSessions) if (sessionId === clientSessionId) this.forget(key);
  }

  /** Drops a person's token, when their sign-in or their session ends. */
  forget(key: string): void {
    this.clientSessions.delete(key);
    this.signIns.delete(key);
    this.failures.delete(key);
  }

  /** Drops every token. */
  clear(): void {
    this.clientSessions.clear();
    this.endedClientSessions.clear();
    this.signIns.clear();
    this.failures.clear();
  }

  /** Sends a request with the person's token; one the remote refuses with 401 is sent once more with a new token. */
  private async send(
    person: SignedInPerson,
    clientSessionId: string | undefined,
    sendWith: (token: RemoteToken) => Promise<Response>,
  ): Promise<Response> {
    const first = await this.tokenFor(person, clientSessionId);
    const response = await sendWith(first);
    if (response.status !== 401) return this.accepted(person, first, response);

    this.drop(person, first);
    await response.body?.cancel().catch(() => undefined);
    const second = await this.tokenFor(person, clientSessionId);
    const repeated = await sendWith(second);
    if (repeated.status !== 401) return this.accepted(person, second, repeated);
    this.drop(person, second);
    this.keepFailure(person, new RemoteAuthError(this.appId, 'the remote server refused the credentials (HTTP 401)'));
    return repeated;
  }

  private accepted(person: SignedInPerson, token: RemoteToken, response: Response): Response {
    if (this.signIns.get(person.key)?.token === token) this.failures.delete(person.key);
    return response;
  }

  private drop({ key }: SignedInPerson, token: RemoteToken): void {
    if (this.signIns.get(key)?.token === token) this.signIns.delete(key);
  }

  /** The person's token for a request of this client session, which may end while the person is signed in. */
  private async tokenFor(person: SignedInPerson, clientSessionId: string | undefined): Promise<RemoteToken> {
    this.assertClientSession(person, clientSessionId);
    const token = await this.tokenOf(person);
    this.assertClientSession(person, clientSessionId);
    return token;
  }

  /** The person's token while it is fresh, else a new one, which their calls that ask for it meanwhile share. */
  private async tokenOf(person: SignedInPerson): Promise<RemoteToken> {
    if (person.endsAt <= Date.now()) {
      this.forget(person.key);
      throw signInExpired(this.appId);
    }
    const known = this.signIns.get(person.key);
    if (known) {
      if (known.token && Date.now() - known.checkedAt >= SIGN_IN_CHECK_MS) await this.assertSignedIn(person);
      const token = known.token ?? (await this.signIn(person, known));
      if (token.freshUntil > Date.now()) return token;
      if (this.signIns.get(person.key) === known) this.signIns.delete(person.key);
      return this.tokenOf(person);
    }
    const failure = this.failures.get(person.key);
    if (failure && failure.retryAt > Date.now()) throw failure.error;
    const signIn: RemoteSignIn = { run: new SharedRun({ inRequest: true }), checkedAt: Date.now() };
    this.keepSignIn(person.key, signIn);
    return this.signIn(person, signIn);
  }

  private signIn(person: SignedInPerson, signIn: RemoteSignIn): Promise<RemoteToken> {
    return signIn.run.join(async () => {
      const secrets: string[] = [];
      try {
        signIn.token = await this.requestToken(person, secrets);
        return signIn.token;
      } catch (error) {
        const isCurrent = this.signIns.get(person.key) === signIn;
        if (isCurrent) this.signIns.delete(person.key);
        if (mayHaveMoved(error)) this.dropServersOlderThan(METADATA_RETRY_MS);
        const failure = this.failureOf(error, secrets);
        if (isCurrent) this.keepFailure(person, failure);
        throw failure;
      }
    });
  }

  /** One sign-in at the remote. `secrets` gets what it sends, which nothing it logs may repeat. */
  private async requestToken(person: SignedInPerson, secrets: string[]): Promise<RemoteToken> {
    const { identityProvider, authorizationServer, resource } = await this.tokenServers();
    const proof = await this.proofOf(person);
    secrets.push(proof.token);
    const { access_token: assertion } = await requestIdJag({
      ...identityProvider,
      subjectToken: proof.token,
      subjectTokenType: proof.type,
      audience: this.config.issuer,
      resource,
      scope: this.config.scope,
      redeemingClientId: this.config.clientId,
      subject: this.config.idp.pairwiseSubjects ? undefined : proof.subject,
      tenant: proof.tenant,
    });
    secrets.push(assertion);
    // The ID-JAG says the scopes that were granted
    const answer = await redeemIdJag({ ...authorizationServer, assertion, resource });
    secrets.push(answer.access_token);
    const isSignedIn = await this.isSignedIn(person);
    const isOver = person.endsAt <= Date.now();
    if (!isSignedIn || isOver) {
      const refusal = isOver ? signInExpired(this.appId) : signInEnded(this.appId);
      throw new SignInProblem('the sign-in here ended meanwhile, so its token is dropped', refusal);
    }
    return this.tokenFrom(answer, person);
  }

  private tokenFrom(answer: TokenEndpointResponse, person: SignedInPerson): RemoteToken {
    if (String(answer.token_type).toLowerCase() !== 'bearer') {
      throw new SignInProblem('the authorization server answered with a token_type other than Bearer');
    }
    const seconds = answer.expires_in;
    const isLife = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0;
    const lifeMs = isLife ? seconds * 1000 : DEFAULT_TOKEN_LIFE_MS;
    const freshUntil = Date.now() + lifeMs - Math.min(EXPIRY_MARGIN_MS, lifeMs / 4);
    return { accessToken: answer.access_token, freshUntil: Math.min(freshUntil, person.endsAt) };
  }

  /** What proves the person's sign-in at the identity provider, and whom it names there. */
  private async proofOf(person: SignedInPerson): Promise<ProviderSignInProof> {
    const { idp, subjectToken } = this.config;
    const proof = subjectToken
      ? await this.askForProof(subjectToken, person)
      : await this.deps.signInProofs?.proofOf(idp, person.token);
    if (!proof) {
      throw new SignInProblem(
        'nothing proves the sign-in at the identity provider any more',
        new RemoteAuthError(this.appId, SIGN_IN_AGAIN, { signIn: 'refused' }),
      );
    }
    if (proof.subject === undefined && !idp.pairwiseSubjects) {
      throw new SignInProblem('remoteAuth.subjectToken returned no subject, so the ID-JAG could name anybody');
    }
    return proof;
  }

  private async askForProof(
    subjectToken: NonNullable<RemoteEnterpriseAuthConfig['subjectToken']>,
    { authInfo }: SignedInPerson,
  ): Promise<ProviderSignInProof | undefined> {
    const answer = await subjectToken(authInfo);
    if (answer === undefined) return undefined;
    const { token, type, subject, tenant } = answer;
    if (typeof token !== 'string' || !token || (subject !== undefined && typeof subject !== 'string')) {
      throw new SignInProblem('remoteAuth.subjectToken returned no usable token');
    }
    if (type !== 'id_token') return { token, type, subject, tenant };
    const named = readIdToken(token);
    if (!named || named.issuer !== this.config.idp.issuer) {
      throw new SignInProblem(
        'remoteAuth.subjectToken returned an ID token of another issuer than remoteAuth.idp.issuer',
      );
    }
    if (subject !== undefined && subject !== named.subject) {
      throw new SignInProblem('remoteAuth.subjectToken returned an ID token of somebody else than its subject');
    }
    return { token, type, subject: named.subject, tenant: named.tenant };
  }

  /** What the metadata says now, or said within the hour. */
  private tokenServers(): Promise<TokenServers> {
    this.dropServersOlderThan(METADATA_LIFE_MS);
    return this.servers.join(() => this.findServers());
  }

  private dropServersOlderThan(ageMs: number): void {
    if (Date.now() - this.serversAskedAt < ageMs) return;
    this.servers = new SharedRun({ keepsResult: true });
    this.serversAskedAt = Date.now();
  }

  private async findServers(): Promise<TokenServers> {
    const endsAt = Date.now() + METADATA_TIMEOUT_MS;
    const { idp, issuer } = this.config;
    const [idpMetadata, remote, metadata] = await Promise.all([
      findIssuerMetadata(idp.issuer, endsAt),
      findResourceMetadata(this.appId, new URL(this.remoteUrl), endsAt),
      findIssuerMetadata(issuer, endsAt),
    ]);
    const named = remote.resourceMetadata['authorization_servers'];
    if (!Array.isArray(named) || !named.includes(issuer)) {
      throw new SignInProblem(`the remote's metadata does not name the authorization server ${issuer}`);
    }
    this.assertRedeemsIdJags(metadata);
    return {
      identityProvider: endpointOf(idp.issuer, idpMetadata, this.clients.idp),
      authorizationServer: endpointOf(issuer, metadata, this.clients.remote),
      resource: remote.resource,
    };
  }

  private assertRedeemsIdJags(metadata: Record<string, unknown> | undefined): void {
    const { issuer } = this.config;
    const profiles = metadata?.['authorization_grant_profiles_supported'];
    const grantTypes = metadata?.['grant_types_supported'];
    const listsProfiles = Array.isArray(profiles) && profiles.length > 0;
    if (listsProfiles && !profiles.includes(ID_JAG_GRANT_PROFILE)) {
      throw new SignInProblem(
        `the authorization server ${issuer} does not list the grant profile ${ID_JAG_GRANT_PROFILE}`,
      );
    }
    if (Array.isArray(grantTypes) && !grantTypes.includes(JWT_BEARER_GRANT_TYPE)) {
      throw new SignInProblem(`the authorization server ${issuer} does not list the jwt-bearer grant type`);
    }
    if (!metadata || listsProfiles || this.warnedOfProfiles) return;
    this.warnedOfProfiles = true;
    this.deps.logger.warn(
      `Remote app "${this.appId}": the authorization server ${issuer} lists no grant profiles; ID-JAGs are sent anyway`,
    );
  }

  /** Logs why a sign-in failed, and gives what the caller learns of it. */
  private failureOf(error: unknown, secrets: string[]): RemoteAuthError {
    const { idp, clientSecret } = this.config;
    const known = [...secrets, idp.clientSecret, clientSecret].filter((secret) => secret !== undefined);
    const why = redactSecrets(callFailureText(error as Error) ?? String(error), known) as string;
    this.deps.logger.warn(
      `Remote app "${this.appId}": a person's sign-in failed: ${escapeControlCharacters(why).slice(0, 500)}`,
    );
    if (error instanceof SignInProblem) return error.answer ?? new RemoteAuthError(this.appId, SIGN_IN_FAILED);
    const code = error instanceof TokenEndpointError && /^[a-z_]{1,64}$/.test(error.error) ? error.error : undefined;
    const text = code && NEEDS_NEW_SIGN_IN.includes(code) ? SIGN_IN_AGAIN : SIGN_IN_FAILED;
    const isRefused =
      error instanceof TokenEndpointError && !mayHaveMoved(error) && !isTemporaryRefusal(error.status, code);
    return new RemoteAuthError(this.appId, text, { error: code, ...(isRefused && { signIn: 'refused' }) });
  }

  private keepSignIn(key: string, signIn: RemoteSignIn): void {
    const now = Date.now();
    for (const [other, { token }] of this.signIns) if (token && token.freshUntil <= now) this.signIns.delete(other);
    makeRoom(this.signIns);
    this.signIns.set(key, signIn);
  }

  private keepFailure({ key }: SignedInPerson, error: RemoteAuthError): void {
    const count = (this.failures.get(key)?.count ?? 0) + 1;
    const wait = Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** Math.min(count - 1, 16));
    this.failures.delete(key);
    makeRoom(this.failures);
    this.failures.set(key, { error, count, retryAt: Date.now() + wait });
  }
}

/** Whether a token endpoint gave no answer, or none an authorization server gives: it is not there any more. */
function mayHaveMoved(error: unknown): boolean {
  if (error instanceof SignInProblem) return false;
  return !(error instanceof TokenEndpointError) || error.status === 404 || error.status === 410;
}

/** The token endpoint the metadata of `issuer` publishes, and how the client authenticates there. */
function endpointOf(
  issuer: string,
  metadata: Record<string, unknown> | undefined,
  client: TokenRequestClient,
): TokenEndpointClient {
  const tokenEndpoint = metadata?.['token_endpoint'];
  if (!metadata || typeof tokenEndpoint !== 'string') {
    throw new SignInProblem(`no metadata names the issuer ${issuer} exactly and publishes a token endpoint`);
  }
  const { method, signingAlgorithms } = chooseTokenRequestAuth(client, metadata);
  return {
    ...client,
    tokenEndpoint,
    issuer,
    tokenEndpointAuthMethod: method === 'none' ? undefined : method,
    signingAlgorithms,
  };
}

/** Removes the entry added longest ago once `kept` is full. */
function makeRoom(kept: Map<string, unknown> | Set<string>): void {
  if (kept.size < MAX_KEPT) return;
  const oldest = kept.keys().next().value;
  if (oldest !== undefined) kept.delete(oldest);
}
