import { isAnonymousSubject, tenantOf } from '@frontmcp/auth';

import { issuerTenantSubjectKey, resolveIssuer } from '../common/utils/issuer-subject.utils';
import { isRequestSessionId } from '../transport/transport.types';

/** Who owns a request's tasks: its session, else (stateless transport, fetch handler) the signed-in caller as under 2026-07-28; else nobody. */
export function taskOwnerOf(authInfo: { sessionId?: string; clientId?: string } | undefined): string | undefined {
  const sessionId = authInfo?.sessionId;
  if (sessionId && !isRequestSessionId(sessionId)) return sessionId;
  const subject = authInfo?.clientId;
  if (!subject || isAnonymousSubject(subject)) return undefined;
  const caller = authInfo as Partial<Record<string, unknown>>;
  return `principal:${issuerTenantSubjectKey(resolveIssuer(caller), tenantOf(caller), subject)}`;
}
