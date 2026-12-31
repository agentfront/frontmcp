/**
 * What proves that a person signed in here through an upstream provider: the ID token of that sign-in or the refresh
 * token, which the provider exchanges for an ID-JAG (SEP-990 §4). It comes from the record of that one sign-in.
 */
import { TokenNotAvailableError } from '../errors/auth-internal.errors';
import type { IdJagSubjectTokenType } from '../id-jag/id-jag.client';
import { decodeJwtPayloadSafe } from '../jwks/jwks.utils';
import { RENEWAL_LOCK_TTL_MS, withStoreLock, type StoreLock } from '../utils/store-lock';
import type { TokenRefreshCallback, TokenStore } from './orchestrated.authorization';

/** A token that proves a person's sign-in at an identity provider, and whom it names there. */
export interface ProviderSignInProof {
  token: string;
  type: IdJagSubjectTokenType;
  /** The person's subject at the identity provider, when it is known. */
  subject?: string;
  /** The person's tenant at an identity provider that has several. */
  tenant?: string;
}

/** Where the tokens of one sign-in at one provider are kept. */
export interface ProviderSignIn {
  authorizationId: string;
  providerId: string;
}

/** An ID token that ends sooner than this is renewed first. */
const ID_TOKEN_MARGIN_MS = 30_000;

/** Whom an ID token names, and until when. Its signature was checked at the sign-in. */
export function readIdToken(
  idToken: string,
): { issuer: string; subject: string; tenant?: string; expiresAt: number } | undefined {
  const { iss, sub, tenant, exp } = decodeJwtPayloadSafe(idToken) ?? {};
  if (typeof iss !== 'string' || typeof sub !== 'string' || !sub || typeof exp !== 'number') return undefined;
  if (tenant !== undefined && typeof tenant !== 'string') return undefined;
  return { issuer: iss, subject: sub, ...(tenant !== undefined && { tenant }), expiresAt: exp * 1000 };
}

/**
 * What proves the sign-in to `issuer` (compared as an exact string): its ID token, a renewed one once it is about to
 * expire, or the refresh token when the provider renews without an ID token. Undefined when the person has to sign in
 * again: nothing is kept for the sign-in, it was at another issuer, or it cannot be renewed any more. One renewal runs
 * at a time, also with those of `OrchestratedAuthorization`: a provider may take each refresh token only once.
 * @throws the error of `renew` when the provider gave no answer
 */
export async function providerSignInProof(
  store: TokenStore,
  signIn: ProviderSignIn,
  issuer: string,
  renew: TokenRefreshCallback | undefined,
): Promise<ProviderSignInProof | undefined> {
  const kept = await keptSignIn(store, signIn, issuer);
  if (!kept || kept.isLive || !renew) return kept?.isLive ? kept.proof : undefined;

  const renewedMeanwhile = async () => {
    const now = await keptSignIn(store, signIn, issuer);
    return now?.isLive ? now.proof : null;
  };
  const renewNow = async () => {
    const meanwhile = await renewedMeanwhile();
    if (meanwhile) return meanwhile;
    try {
      return await renewedProof(store, signIn, kept.proof, renew);
    } catch (error) {
      // Refused when another instance spent the refresh token first: it may have stored the new tokens by now
      const proof = await renewedMeanwhile();
      if (proof) return proof;
      if (error instanceof TokenNotAvailableError && !error.isTemporary) return undefined;
      throw error;
    }
  };
  return withRenewalLocks(store, signIn.authorizationId, [signIn.providerId], renewNow, renewedMeanwhile);
}

/** The ID token kept for the sign-in at `issuer`, and whether it still lives. */
async function keptSignIn(
  store: TokenStore,
  { authorizationId, providerId }: ProviderSignIn,
  issuer: string,
): Promise<{ proof: ProviderSignInProof; isLive: boolean } | undefined> {
  const token = await store.getIdToken?.(authorizationId, providerId);
  const named = token ? readIdToken(token) : undefined;
  if (!token || named?.issuer !== issuer) return undefined;
  const { subject, tenant } = named;
  return { proof: { token, type: 'id_token', subject, tenant }, isLive: isLive(named) };
}

/** The proof a renewal gives for the person the kept one names; undefined when there is no refresh token. */
async function renewedProof(
  store: TokenStore,
  signIn: ProviderSignIn,
  { subject, tenant }: ProviderSignInProof,
  renew: TokenRefreshCallback,
): Promise<ProviderSignInProof | undefined> {
  const refreshToken = await store.getRefreshToken(signIn.authorizationId, signIn.providerId);
  if (!refreshToken) return undefined;
  const renewed = await renewProviderTokens(store, renew, { ...signIn, refreshToken });
  const named = renewed.idToken ? readIdToken(renewed.idToken) : undefined;
  if (renewed.idToken && named && isLive(named)) return { token: renewed.idToken, type: 'id_token', subject, tenant };
  return { token: renewed.refreshToken, type: 'refresh_token', subject, tenant };
}

/**
 * Run `work` on the tokens of one sign-in while nobody else renews those of `providerIds`, on any instance that shares
 * the store. All locks are taken or none, so two callers never wait for each other. `meanwhile` may answer instead after
 * each wait.
 */
export function withRenewalLocks<R>(
  store: TokenStore,
  authorizationId: string,
  providerIds: readonly string[],
  work: () => Promise<R>,
  meanwhile?: () => Promise<R | null>,
): Promise<R> {
  const take = async (): Promise<StoreLock | null> => {
    const locks: StoreLock[] = [];
    const release = async () => {
      await Promise.all(locks.map((lock) => lock.release()));
    };
    try {
      for (const providerId of providerIds) {
        const lock = await store.lockRenewal?.(authorizationId, providerId);
        if (lock === null) {
          await release();
          return null;
        }
        if (lock) locks.push(lock);
      }
    } catch (error) {
      await release();
      throw error;
    }
    return { release };
  };
  return withStoreLock(take, RENEWAL_LOCK_TTL_MS, work, meanwhile);
}

/**
 * Renew a provider's tokens with their refresh token, and keep the new ones. A provider that does not rotate refresh
 * tokens leaves the current one valid. A kept ID token is replaced only by one of the same person (OpenID Connect
 * Core §12.2).
 * @throws TokenNotAvailableError when the provider answers with the ID token of somebody else, or the sign-in ended
 *   while the provider was asked; nothing is kept then
 */
export async function renewProviderTokens(
  store: TokenStore,
  renew: TokenRefreshCallback,
  { authorizationId, providerId, refreshToken }: ProviderSignIn & { refreshToken: string },
): Promise<Awaited<ReturnType<TokenRefreshCallback>> & { refreshToken: string }> {
  const keptIdToken = (await store.getIdToken?.(authorizationId, providerId)) ?? undefined;
  const answer = await renew(providerId, refreshToken);
  const idToken = keptIdToken && (answer.idToken ?? keptIdToken);
  if (keptIdToken && idToken && !namesSamePerson(keptIdToken, idToken)) {
    throw new TokenNotAvailableError(`Provider "${providerId}" renewed the sign-in with the ID token of somebody else`);
  }
  const renewed = { ...answer, refreshToken: answer.refreshToken ?? refreshToken, idToken };
  const tokens = {
    accessToken: renewed.accessToken,
    refreshToken: renewed.refreshToken,
    expiresAt: renewed.expiresIn ? Date.now() + renewed.expiresIn * 1000 : undefined,
    issuer: renewed.issuer,
    ...(idToken && { idToken }),
  };
  if (!(await replaceTokens(store, { authorizationId, providerId }, tokens))) {
    throw new TokenNotAvailableError(`The sign-in at provider "${providerId}" ended while it was renewed`);
  }
  return renewed;
}

async function replaceTokens(
  store: TokenStore,
  { authorizationId, providerId }: ProviderSignIn,
  tokens: Parameters<TokenStore['storeTokens']>[2],
): Promise<boolean> {
  if (store.replaceTokens) return store.replaceTokens(authorizationId, providerId, tokens);
  if (!(await store.hasTokens(authorizationId, providerId))) return false;
  await store.storeTokens(authorizationId, providerId, tokens);
  return true;
}

function isLive({ expiresAt }: { expiresAt: number }): boolean {
  return expiresAt - ID_TOKEN_MARGIN_MS > Date.now();
}

function namesSamePerson(kept: string, renewed: string): boolean {
  if (kept === renewed) return true;
  const [before, after] = [readIdToken(kept), readIdToken(renewed)];
  return (
    before !== undefined &&
    before.issuer === after?.issuer &&
    before.subject === after.subject &&
    before.tenant === after.tenant
  );
}
