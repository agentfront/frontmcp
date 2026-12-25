import { isAnonymousSubject } from '@frontmcp/auth';

import { callerOf, issuerTenantSubjectKey } from '../common/utils/issuer-subject.utils';
import { isRequestSessionId } from '../transport/transport.types';

/** Who owns a request's tasks: its session, else (stateless transport, fetch handler) the signed-in caller as under 2026-07-28; else nobody. */
export function taskOwnerOf(authInfo: { sessionId?: string; clientId?: string } | undefined): string | undefined {
  const sessionId = authInfo?.sessionId;
  if (sessionId && !isRequestSessionId(sessionId)) return sessionId;
  const caller = callerOf(authInfo);
  if (!caller || isAnonymousSubject(caller.sub)) return undefined;
  return `principal:${issuerTenantSubjectKey(caller.issuer, caller.tenant, caller.sub)}`;
}
