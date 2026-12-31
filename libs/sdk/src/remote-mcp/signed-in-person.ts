import { isAnonymousSubject, isAssertionGrantToken, isAuthPrincipal, isReservedPersonSubject } from '@frontmcp/auth';
import type { AuthInfo } from '@frontmcp/protocol';
import { sha256Hex } from '@frontmcp/utils';

import { claimsNameCaller } from '../common/utils/issuer-subject.utils';
import { principalKeyOf } from '../elicitation/questions/question-subject';
import { RemoteAuthError } from '../errors/remote.errors';

/** A person who signed in to this server, by the token of one sign-in. */
export interface SignedInPerson {
  /** Names the person (issuer and subject), their tenant and this one sign-in; it holds a hash, never the token. */
  key: string;
  token: string;
  /** When the sign-in's token ends, in epoch milliseconds. */
  endsAt: number;
  authInfo: AuthInfo;
}

/**
 * The person who makes a call, from what this server verified of them.
 * @throws RemoteAuthError for everybody else: nobody, an anonymous caller, a machine, a workload, a person another
 *   server signed in (ID-JAG), a user a host names beside the token, and a sign-in that has ended
 */
export function signedInPersonOf(appId: string, authInfo: Partial<AuthInfo> | undefined): SignedInPerson {
  const refuse = (reason: string) => new RemoteAuthError(appId, `only a signed-in person can use it, and ${reason}`);
  const principal = authInfo?.extra?.['principal'];
  if (!authInfo?.token || !isAuthPrincipal(principal)) throw refuse('this call has no signed-in person');
  const claims = (authInfo as { user?: Record<string, unknown> }).user ?? {};
  const subject = claims['sub'];
  const isPerson = principal.kind === 'person' && typeof subject === 'string' && !isAnonymousSubject(subject);
  if (!isPerson || isReservedPersonSubject(subject) || !claimsNameCaller(authInfo)) {
    throw refuse('this caller is not one');
  }
  if (isAssertionGrantToken(claims)) throw refuse('this caller signed in at another server');
  const endsAt = typeof authInfo.expiresAt === 'number' ? authInfo.expiresAt * 1000 : NaN;
  if (!(endsAt > Date.now())) throw refuse('this sign-in has ended; sign in again');
  return {
    key: sha256Hex(JSON.stringify([principalKeyOf(authInfo), authInfo.token])),
    token: authInfo.token,
    endsAt,
    authInfo: authInfo as AuthInfo,
  };
}
