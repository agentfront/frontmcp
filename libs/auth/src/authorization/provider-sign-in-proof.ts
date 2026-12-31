/**
 * What proves that a person signed in here through an upstream provider: the ID token of that sign-in or the refresh
 * token, which the provider exchanges for an ID-JAG (SEP-990 §4). It comes from the record of that one sign-in.
 */
import { TokenNotAvailableError } from '../errors/auth-internal.errors';
import type { IdJagSubjectTokenType } from '../id-jag/id-jag.client';
import { decodeJwtPayloadSafe } from '../jwks/jwks.utils';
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
 * What proves the sign-in to `issuer` (compared as an exact string): its ID token, a renewed one once it is about to expire, or the refresh token
 * when the provider renews without an ID token. Undefined when the person has to sign in again: nothing is kept for
 * the sign-in, it was at another issuer, or `renew` is undefined or fails.
 */
export async function providerSignInProof(
  store: TokenStore,
  signIn: ProviderSignIn,
  issuer: string,
  renew: TokenRefreshCallback | undefined,
): Promise<ProviderSignInProof | undefined> {
  const { authorizationId, providerId } = signIn;
  const idToken = await store.getIdToken?.(authorizationId, providerId);
  const named = idToken ? readIdToken(idToken) : undefined;
  if (!idToken || !named || named.issuer !== issuer) return undefined;
  const person = { subject: named.subject, tenant: named.tenant };
  if (isLive(named)) return { token: idToken, type: 'id_token', ...person };

  const refreshToken = await store.getRefreshToken(authorizationId, providerId);
  if (!refreshToken || !renew) return undefined;
  const renewed = await renewProviderTokens(store, renew, { ...signIn, refreshToken }).catch((error: unknown) => {
    if (error instanceof TokenNotAvailableError) return undefined;
    throw error;
  });
  if (!renewed) return undefined;
  const renewedToken = renewed.idToken && readIdToken(renewed.idToken);
  if (renewed.idToken && renewedToken && isLive(renewedToken)) {
    return { token: renewed.idToken, type: 'id_token', ...person };
  }
  return { token: renewed.refreshToken, type: 'refresh_token', ...person };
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
  if (!(await store.hasTokens(authorizationId, providerId))) {
    throw new TokenNotAvailableError(`The sign-in at provider "${providerId}" ended while it was renewed`);
  }
  const idToken = keptIdToken && (answer.idToken ?? keptIdToken);
  if (keptIdToken && idToken && !namesSamePerson(keptIdToken, idToken)) {
    throw new TokenNotAvailableError(`Provider "${providerId}" renewed the sign-in with the ID token of somebody else`);
  }
  const renewed = { ...answer, refreshToken: answer.refreshToken ?? refreshToken, idToken };
  await store.storeTokens(authorizationId, providerId, {
    accessToken: renewed.accessToken,
    refreshToken: renewed.refreshToken,
    expiresAt: renewed.expiresIn ? Date.now() + renewed.expiresIn * 1000 : undefined,
    issuer: renewed.issuer,
    ...(idToken && { idToken }),
  });
  return renewed;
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
