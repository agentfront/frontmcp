import { inProcessAuthInfo, isAnonymousSubject, type InProcessCaller } from '@frontmcp/auth/schemas';

import { withHostIssuer } from '../auth/session-scope-identity';
import { type AuthorizationAuthInfo } from '../common';
import { hostSubjectOf } from '../common/utils/issuer-subject.utils';
import { type Scope } from '../scope/scope.instance';

/** The caller an in-process client names: a token, user claims, scopes and extra auth fields, each optional. */
export type DirectCaller = InProcessCaller;

/** The `AuthInfo` of an in-process request: the keys an HTTP request carries, and the session it runs in. */
export type DirectAuthInfo = AuthorizationAuthInfo & { sessionId: string };

/**
 * The `AuthInfo` an in-process request runs with (`create()`, `createDirect()`, `connect()`), as `inProcessAuthInfo`
 * builds it from the server's auth options: an anonymous caller when `caller` names no user. A user it names is one of
 * the scope's own, as over HTTP, unless it names them with the `iss` of another issuer.
 */
export function directAuthInfo(scope: Scope, caller: DirectCaller | undefined, sessionId: string): DirectAuthInfo {
  const named = caller && withHostIssuer(scope, caller);
  const info = inProcessAuthInfo(scope.auth?.options, named, sessionId);
  const user = info.user as AuthorizationAuthInfo['user'];
  const signInIssuer = (info.extra['signInIssuer'] as string | undefined) || scope.signInIssuer;
  const isNamed = [hostSubjectOf(info), user.sub].some((sub) => !isAnonymousSubject(sub));
  return {
    ...info,
    user,
    extra: {
      ...info.extra,
      ...(signInIssuer !== undefined && isNamed && { signInIssuer }),
      user: (info.extra.user as AuthorizationAuthInfo['user']) ?? user,
    },
    sessionId,
  };
}
