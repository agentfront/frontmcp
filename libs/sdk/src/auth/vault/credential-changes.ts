import type { CredentialChangeEvent, CredentialChangeListener } from '@frontmcp/auth';
import type { Token } from '@frontmcp/di';

import type { FrontMcpLogger } from '../../common/interfaces/logger.interface';

/**
 * The changes to callers' kept credentials on one server: `this.authProviders.set()`, `rotate()`, `revoke()` and
 * `revokeAll()`, and the vault's `deleteUser()`, each report one to every listener and wait for them. An event names
 * the providers and the caller, never a credential.
 */
export class CredentialChanges {
  private readonly listeners = new Set<CredentialChangeListener>();

  constructor(private readonly logger: FrontMcpLogger) {}

  /**
   * Listen to every change.
   *
   * @returns Stops listening
   */
  on(listener: CredentialChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Tell every listener of a change; a listener that fails is logged, and the others still run. */
  async emit(event: CredentialChangeEvent): Promise<void> {
    const outcomes = await Promise.allSettled([...this.listeners].map(async (listener) => listener(event)));
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        this.logger.warn(`A credential change listener failed on a "${event.type}" change: ${String(outcome.reason)}`);
      }
    }
  }
}

/** The server's {@link CredentialChanges}: `this.get(CREDENTIAL_CHANGES).on(listener)`. */
export const CREDENTIAL_CHANGES = Symbol.for('frontmcp:CREDENTIAL_CHANGES') as Token<CredentialChanges>;
