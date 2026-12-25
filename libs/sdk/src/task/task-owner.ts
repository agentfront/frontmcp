import { isAnonymousSubject } from '@frontmcp/auth';

import { callerOf, issuerTenantSubjectKey } from '../common/utils/issuer-subject.utils';
import { STATELESS_SESSION_ID } from '../transport/transport.types';

/** Who owns a request's tasks: its session, else (stateless transport) the signed-in caller as under 2026-07-28; else nobody. */
export function taskOwnerOf(authInfo: { sessionId?: string; clientId?: string } | undefined): string | undefined {
  const sessionId = authInfo?.sessionId;
  if (sessionId && sessionId !== STATELESS_SESSION_ID) return sessionId;
  const caller = callerOf(authInfo);
  if (!caller || isAnonymousSubject(caller.sub)) return undefined;
  return `principal:${issuerTenantSubjectKey(caller.issuer, caller.tenant, caller.sub)}`;
}
