import type {
  CredentialChangeEvent,
  CredentialChangeListener,
  CredentialUseEvent,
  CredentialUseListener,
} from '@frontmcp/auth';

import type { FrontMcpLogger } from '../../common/interfaces/logger.interface';

/**
 * The changes to callers' kept credentials on one server, and the uses of them. `this.authProviders.set()`,
 * `rotate()`, `revoke()` and `revokeAll()`, and the vault's `deleteUser()`, each report a change to every listener and
 * wait for them. A credential a factory, the source or a refresh gives, one that fails, and each connect page outcome
 * are reported as uses, without waiting. An event names the providers and the caller, never a credential.
 */
export class CredentialChanges {
  private readonly listeners = new Set<CredentialChangeListener>();
  private readonly useListeners = new Set<CredentialUseListener>();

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

  /**
   * Listen to every use: `acquired`, `source-hit`, `refreshed`, `factory-error`, `connect-used`, `connect-refused`.
   *
   * @returns Stops listening
   */
  onUse(listener: CredentialUseListener): () => void {
    this.useListeners.add(listener);
    return () => {
      this.useListeners.delete(listener);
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

  /** Tell every use listener of a use, without waiting; a listener that fails is logged, and the others still run. */
  emitUse(event: CredentialUseEvent): void {
    const failed = (reason: unknown) =>
      this.logger.warn(`A credential use listener failed on a "${event.type}" use: ${String(reason)}`);
    for (const listener of this.useListeners) {
      try {
        const pending: unknown = listener(event);
        if (pending instanceof Promise) pending.catch(failed);
      } catch (error) {
        failed(error);
      }
    }
  }
}

export { CREDENTIAL_CHANGES } from './credential-changes.token';
