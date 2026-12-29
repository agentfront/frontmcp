import { SessionMessageSender } from '@frontmcp/sdk';
import { workerBinding } from '@frontmcp/utils';

import type { DurableObjectNamespaceLike } from './session-host';

/** Header of a request with messages of a background run. The router takes it off the requests of clients. */
export const SESSION_MESSAGES_HEADER = 'x-frontmcp-session-messages';

function isObjectNamespace(value: unknown): value is DurableObjectNamespaceLike {
  const namespace = value as Partial<DurableObjectNamespaceLike> | undefined;
  return typeof namespace?.idFromName === 'function' && typeof namespace.get === 'function';
}

/** Takes what a background run tells the client of a session to the session's Durable Object, bound as `bindingName`. */
export function createEdgeSessionMessageSender(bindingName: string): SessionMessageSender {
  return new SessionMessageSender({
    async send(sessionId, messages) {
      const namespace = workerBinding(bindingName);
      if (!isObjectNamespace(namespace)) throw new Error(`the Worker has no Durable Object bound as "${bindingName}"`);
      const request = new Request('https://frontmcp-session/messages', {
        method: 'POST',
        headers: { [SESSION_MESSAGES_HEADER]: 'true' },
        body: messages,
      });
      const answer = await namespace.get(namespace.idFromName(sessionId)).fetch(request);
      if (!answer.ok) throw new Error(`the session's Durable Object answered HTTP ${answer.status}`);
    },
  });
}

/** What a Worker says at its start when sessions and runs are on and `notifications` is not; undefined otherwise. */
export function noticeWithoutNotifications(options: {
  sessions?: object;
  runs?: object;
  notifications?: object;
}): string | undefined {
  if (!options.sessions || !options.runs || options.notifications) return undefined;
  return (
    'The status, progress and log lines of background tasks are not passed on to the sessions that started them: their ' +
    'clients read a task with tasks/get. To pass them on, set deployments[].notifications (or notifications of ' +
    'createEdgeMcp()) to {}.'
  );
}
