import { randomUUID } from '@frontmcp/utils';

/** The id of a session this process opens itself, in process or over stdio, and nobody else serves. */
export function newInProcessSessionId(kind: 'direct' | 'in-memory' | 'stdio'): string {
  return `${kind}:${randomUUID()}`;
}

/** Whether {@link newInProcessSessionId} made the id. One the host names itself may be that of an HTTP session. */
export function isInProcessSessionId(sessionId: string): boolean {
  return /^(?:direct|in-memory|stdio):/.test(sessionId);
}
