import { isAnonymousSubject } from '@frontmcp/auth';

import { callerOf, issuerTenantSubjectKey } from '../common/utils/issuer-subject.utils';
import { SESSION_ID_VALID_PATTERN } from '../context/frontmcp-context';
import { STATELESS_SESSION_ID } from '../transport/transport.types';

/** What the owner key of a signed-in caller without a session starts with. */
const PRINCIPAL_OWNER = 'principal:';

/** The owner of a signed-in caller's tasks, which names the server under `future.storesPerServer`. */
export function principalTaskOwner(principal: string, serverPart: string | undefined): string {
  return serverPart ? `${PRINCIPAL_OWNER}${serverPart}:${principal}` : `${PRINCIPAL_OWNER}${principal}`;
}

/** Who owns a request's tasks: its session, else (stateless transport) the signed-in caller as under 2026-07-28; else nobody. */
export function taskOwnerOf(
  authInfo: { sessionId?: string; clientId?: string } | undefined,
  serverPart?: string,
): string | undefined {
  const sessionId = authInfo?.sessionId;
  if (sessionId && sessionId !== STATELESS_SESSION_ID) return sessionId;
  const caller = callerOf(authInfo);
  if (!caller || isAnonymousSubject(caller.sub)) return undefined;
  return principalTaskOwner(issuerTenantSubjectKey(caller.issuer, caller.tenant, caller.sub), serverPart);
}

/** The session id of a run. A task's run may have its owner key there, which is none when no session id could look like it. */
export function sessionIdOfRun(sessionId: string | undefined): string | undefined {
  if (!sessionId || SESSION_ID_VALID_PATTERN.test(sessionId)) return sessionId;
  return sessionId.startsWith(PRINCIPAL_OWNER) ? undefined : sessionId;
}
