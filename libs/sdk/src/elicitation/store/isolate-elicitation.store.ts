import { ElicitationNotSupportedError } from '../../errors/elicitation.error';
import { isRequestSessionId } from '../../transport/transport.types';
import { type PendingElicitFallback } from '../elicitation.types';
import { StorageElicitationStore } from './storage-elicitation.store';

/** Elicitation in the memory of one isolate: only a session, whose Durable Object gets the answers too, can use it. */
export class IsolateElicitationStore extends StorageElicitationStore {
  override async setPendingFallback(record: PendingElicitFallback): Promise<void> {
    if (isRequestSessionId(record.sessionId)) {
      throw new ElicitationNotSupportedError(
        'This client does not support elicitation, and this server has no store that keeps the question for its answer ' +
          '(sendElicitationResult), which may reach another isolate: keep sessions in a Durable Object (`sessions` of ' +
          'the deployment in frontmcp.config), or set elicitation.redis, or elicitation.persistent.storage with type ' +
          "'cloudflare-d1' or 'cloudflare-durable-object'",
      );
    }
    await super.setPendingFallback(record);
  }
}
