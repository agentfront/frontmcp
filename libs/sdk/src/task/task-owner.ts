import { isAnonymousSubject } from '@frontmcp/auth';

import { callerOf, issuerTenantSubjectKey } from '../common/utils/issuer-subject.utils';
import { serverKeyPart } from '../common/utils/server-keys.utils';
import { isRequestSessionId } from '../transport/transport.types';

/** What the owner key of a caller without a session starts with. */
const PRINCIPAL_OWNER = 'principal:';

/** The owner of a signed-in caller's tasks. It names the server, so a server that shares the store has other owners. */
export function principalTaskOwner(serverName: string, principal: string): string {
  return `${PRINCIPAL_OWNER}${serverKeyPart(serverName)}:${principal}`;
}

/** Who owns a request's tasks: its session, else (stateless transport, fetch handler) the signed-in caller as under 2026-07-28; else nobody. */
export function taskOwnerOf(
  authInfo: { sessionId?: string; clientId?: string } | undefined,
  serverName: string,
): string | undefined {
  const sessionId = authInfo?.sessionId;
  if (sessionId && !isRequestSessionId(sessionId)) return sessionId;
  const caller = callerOf(authInfo);
  if (!caller || isAnonymousSubject(caller.sub)) return undefined;
  return principalTaskOwner(serverName, issuerTenantSubjectKey(caller.issuer, caller.tenant, caller.sub));
}

/** The session of a task's owner; undefined for a signed-in caller without one, whose key is no session id. */
export function sessionOfTaskOwner(owner: string): string | undefined {
  return owner.startsWith(PRINCIPAL_OWNER) ? undefined : owner;
}
