/**
 * Encrypted Elicitation Store
 *
 * Wraps an underlying ElicitationStore with session-based encryption.
 * All data is encrypted using session-derived keys before storage.
 *
 * Security Model:
 * - Pending records: encrypted with record.sessionId
 * - Fallback records: keyed by {sessionId}:{elicitId}, encrypted with sessionId
 * - Resolved results: keyed by {sessionId}:{elicitId}, encrypted with sessionId
 * - Pub/sub messages: encrypted with sessionId before publish
 *
 * What is read has to be encrypted, and a record has to be the one of the question that is asked for: its ids are part of
 * what is encrypted. Anything else reads as missing, and a message as not sent. A record lives for minutes.
 *
 * @module elicitation/store/encrypted-elicitation.store
 */

import type { FrontMcpLogger } from '../../common';
import { ElicitationEncryptionError } from '../../errors';
import type {
  ElicitResult,
  FallbackExecutionResult,
  FallbackResultCallback,
  PendingElicitFallback,
  ResolvedElicitResult,
} from '../elicitation.types';
import {
  decryptElicitationData,
  encryptElicitationData,
  isEncryptedBlob,
  type ElicitationEncryptedBlob,
} from './elicitation-encryption';
import type {
  ElicitationStore,
  ElicitResultCallback,
  ElicitUnsubscribe,
  PendingElicitRecord,
} from './elicitation.store';

/**
 * Options for creating an encrypted elicitation store.
 */
export interface EncryptedElicitationStoreOptions {
  /**
   * Server secret for key derivation.
   * Falls back to env vars if not provided.
   */
  secret?: string;

  /**
   * Logger instance for store operations.
   */
  logger?: FrontMcpLogger;
}

/** What is encrypted of a published message: what it says, and which question it is for. */
interface ElicitationMessage<T> {
  kind: 'answer' | 'fallback';
  elicitId: string;
  questionId?: string;
  result: T;
}

/**
 * Encrypted wrapper around an ElicitationStore.
 *
 * Provides transparent encryption/decryption of all stored data using
 * session-derived keys. This ensures that:
 * 1. Data at rest is encrypted
 * 2. Only requests with the correct sessionId can decrypt
 * 3. Different sessions cannot access each other's data
 */
export class EncryptedElicitationStore implements ElicitationStore {
  private readonly store: ElicitationStore;
  private readonly secret?: string;
  private readonly logger?: FrontMcpLogger;

  constructor(store: ElicitationStore, options: EncryptedElicitationStoreOptions = {}) {
    this.store = store;
    this.secret = options.secret;
    this.logger = options.logger;
  }

  // ============================================
  // Pending Elicitation Methods
  // ============================================

  /**
   * Store a pending elicitation with encryption.
   * The record is encrypted using its own sessionId.
   */
  async setPending(record: PendingElicitRecord): Promise<void> {
    const { sessionId } = record;

    try {
      // Encrypt the record using its sessionId
      const encrypted = await encryptElicitationData(record, sessionId, this.secret);

      // Store only minimal metadata + encrypted blob (sensitive fields are inside the blob)
      await this.store.setPending({
        // Only store fields needed for storage key and TTL
        sessionId: record.sessionId,
        elicitId: record.elicitId,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        // (Tells it from another question under the same elicitId)
        questionId: record.questionId,
        // All other fields (message, mode, requestedSchema, etc.) are encrypted inside the blob
        __encrypted: encrypted,
      } as unknown as PendingElicitRecord);

      this.logger?.debug('[EncryptedElicitationStore] Stored encrypted pending record', {
        sessionId: sessionId.slice(0, 8) + '...',
        elicitId: record.elicitId,
      });
    } catch (error) {
      this.logger?.error('[EncryptedElicitationStore] Failed to encrypt pending record', {
        sessionId: sessionId.slice(0, 8) + '...',
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * Get a pending elicitation of a session: the given one, or else the session's latest.
   * Null when it is not encrypted, does not decrypt, or is that of another question.
   */
  async getPending(sessionId: string, elicitId?: string): Promise<PendingElicitRecord | null> {
    const stored = await this.store.getPending(sessionId, elicitId);
    if (!stored) {
      return null;
    }

    return this.decryptPendingRecord(stored, sessionId, elicitId ?? stored.elicitId);
  }

  /**
   * Delete a pending elicitation of a session: the given one, or else the session's latest.
   */
  async deletePending(sessionId: string, elicitId?: string, questionId?: string): Promise<void> {
    await this.store.deletePending(sessionId, elicitId, questionId);
  }

  // ============================================
  // Pub/Sub Methods
  // ============================================

  /**
   * Subscribe to elicitation results with decryption.
   */
  async subscribeResult<T = unknown>(
    elicitId: string,
    callback: ElicitResultCallback<T>,
    sessionId?: string,
    questionId?: string,
  ): Promise<ElicitUnsubscribe> {
    const open: ElicitResultCallback<unknown> = async (rawResult) => {
      // Without the session it cannot be decrypted here
      if (!sessionId) return this.callSubscriber(callback, rawResult as ElicitResult<T>, elicitId);
      const question = { elicitId, questionId };
      const message = await this.openMessage<ElicitResult<T>>(rawResult, 'answer', sessionId, question);
      if (message) this.callSubscriber(callback, message.result, elicitId);
    };

    return this.store.subscribeResult(elicitId, open, sessionId, questionId);
  }

  /**
   * Publish an elicitation result with encryption.
   */
  async publishResult<T = unknown>(
    elicitId: string,
    sessionId: string,
    result: ElicitResult<T>,
    questionId?: string,
  ): Promise<void> {
    try {
      // Encrypt the result
      const message: ElicitationMessage<ElicitResult<T>> = { kind: 'answer', elicitId, questionId, result };
      const encrypted = await encryptElicitationData(message, sessionId, this.secret);

      // Publish the encrypted blob
      await this.store.publishResult(elicitId, sessionId, encrypted as unknown as ElicitResult<T>, questionId);

      this.logger?.debug('[EncryptedElicitationStore] Published encrypted result', {
        elicitId,
        sessionId: sessionId.slice(0, 8) + '...',
      });
    } catch (error) {
      this.logger?.error('[EncryptedElicitationStore] Failed to encrypt pub/sub result', {
        elicitId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  // ============================================
  // Fallback Elicitation Methods
  // ============================================

  /**
   * Store a pending elicitation fallback context with encryption.
   */
  async setPendingFallback(record: PendingElicitFallback): Promise<void> {
    const { sessionId, elicitId } = record;

    try {
      // Encrypt the record
      const encrypted = await encryptElicitationData(record, sessionId, this.secret);

      // Store only minimal metadata + encrypted blob (sensitive fields are inside the blob)
      await this.store.setPendingFallback({
        // Only store fields needed for storage key and TTL
        sessionId: record.sessionId,
        elicitId: record.elicitId,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        // All other fields (toolName, toolInput, elicitMessage, elicitSchema) are encrypted inside the blob
        __encrypted: encrypted,
      } as unknown as PendingElicitFallback);

      this.logger?.debug('[EncryptedElicitationStore] Stored encrypted pending fallback', {
        elicitId,
        sessionId: sessionId.slice(0, 8) + '...',
      });
    } catch (error) {
      this.logger?.error('[EncryptedElicitationStore] Failed to encrypt pending fallback', {
        elicitId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * Get a pending elicitation fallback by elicit ID.
   * Requires sessionId for decryption.
   */
  async getPendingFallback(elicitId: string, sessionId?: string): Promise<PendingElicitFallback | null> {
    const stored = await this.store.getPendingFallback(elicitId);
    if (!stored) {
      return null;
    }

    return this.decryptFallbackRecord(stored, elicitId, sessionId);
  }

  /**
   * Delete a pending elicitation fallback by elicit ID.
   */
  async deletePendingFallback(elicitId: string): Promise<boolean> {
    return this.store.deletePendingFallback(elicitId);
  }

  // ============================================
  // Resolved Result Methods
  // ============================================

  /**
   * Store a resolved elicit result with encryption.
   */
  async setResolvedResult(elicitId: string, result: ElicitResult<unknown>, sessionId?: string): Promise<void> {
    if (!sessionId) {
      throw new ElicitationEncryptionError(
        `Cannot store encrypted resolved result without sessionId (elicitId: ${elicitId})`,
      );
    }

    try {
      // Create the resolved result record
      const record: ResolvedElicitResult = {
        elicitId,
        result,
        resolvedAt: Date.now(),
      };

      // Encrypt the record
      const encrypted = await encryptElicitationData(record, sessionId, this.secret);

      // Store the encrypted blob as the result
      await this.store.setResolvedResult(
        elicitId,
        {
          __encrypted: encrypted,
        } as unknown as ElicitResult<unknown>,
        sessionId,
      );

      this.logger?.debug('[EncryptedElicitationStore] Stored encrypted resolved result', {
        elicitId,
        sessionId: sessionId.slice(0, 8) + '...',
      });
    } catch (error) {
      // Re-throw ElicitationEncryptionError as-is (already includes context)
      if (error instanceof ElicitationEncryptionError) {
        throw error;
      }
      const originalError = error instanceof Error ? error : undefined;
      throw new ElicitationEncryptionError(`Failed to encrypt resolved result (elicitId: ${elicitId})`, originalError);
    }
  }

  /**
   * Get a resolved elicit result by elicit ID.
   * Requires sessionId for decryption.
   */
  async getResolvedResult(elicitId: string, sessionId?: string): Promise<ResolvedElicitResult | null> {
    const stored = await this.store.getResolvedResult(elicitId);
    if (!stored) {
      return null;
    }

    return this.decryptResolvedRecord(stored, elicitId, sessionId);
  }

  /**
   * Delete a resolved elicit result by elicit ID.
   */
  async deleteResolvedResult(elicitId: string): Promise<void> {
    await this.store.deleteResolvedResult(elicitId);
  }

  // ============================================
  // Waiting Fallback Pub/Sub Methods
  // ============================================

  /**
   * Subscribe to fallback execution results with decryption.
   */
  async subscribeFallbackResult(
    elicitId: string,
    callback: FallbackResultCallback,
    sessionId?: string,
  ): Promise<ElicitUnsubscribe> {
    const open: FallbackResultCallback = async (rawResult) => {
      // Without the session it cannot be decrypted here
      if (!sessionId) return this.callSubscriber(callback, rawResult, elicitId);
      const message = await this.openMessage<FallbackExecutionResult>(rawResult, 'fallback', sessionId, { elicitId });
      if (message) this.callSubscriber(callback, message.result, elicitId);
    };

    return this.store.subscribeFallbackResult(elicitId, open, sessionId);
  }

  /**
   * Publish a fallback execution result with encryption.
   */
  async publishFallbackResult(elicitId: string, sessionId: string, result: FallbackExecutionResult): Promise<void> {
    try {
      // Encrypt the result
      const message: ElicitationMessage<FallbackExecutionResult> = { kind: 'fallback', elicitId, result };
      const encrypted = await encryptElicitationData(message, sessionId, this.secret);

      // Publish the encrypted blob
      await this.store.publishFallbackResult(elicitId, sessionId, encrypted as unknown as FallbackExecutionResult);

      this.logger?.debug('[EncryptedElicitationStore] Published encrypted fallback result', {
        elicitId,
        sessionId: sessionId.slice(0, 8) + '...',
      });
    } catch (error) {
      this.logger?.error('[EncryptedElicitationStore] Failed to encrypt fallback result', {
        elicitId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  // ============================================
  // Lifecycle Methods
  // ============================================

  async destroy(): Promise<void> {
    await this.store.destroy?.();
  }

  // ============================================
  // Internal Decryption Helpers
  // ============================================

  /** Calls a subscriber and logs what it throws: the wrapped store does not wait for the call, so nobody else sees it. */
  private callSubscriber<T>(callback: (result: T) => void, result: T, elicitId: string): void {
    try {
      callback(result);
    } catch (error) {
      this.logger?.error('[EncryptedElicitationStore] A subscriber failed', {
        elicitId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * The message when it is encrypted for the session, and is the one meant: of this kind, and for this question. Anything
   * else is refused, as if it had not been sent.
   */
  private async openMessage<T>(
    raw: unknown,
    kind: ElicitationMessage<T>['kind'],
    sessionId: string,
    { elicitId, questionId }: { elicitId: string; questionId?: string },
  ): Promise<ElicitationMessage<T> | undefined> {
    const refuse = (why: string): undefined => {
      this.logger?.warn(`[EncryptedElicitationStore] Refused a message: ${why}`, { elicitId, kind });
    };
    if (!isEncryptedBlob(raw)) return refuse('it is not encrypted');
    let message: ElicitationMessage<T> | null;
    try {
      message = await decryptElicitationData<ElicitationMessage<T>>(raw, sessionId, this.secret);
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    }
    if (!message) return refuse('it does not decrypt');
    const answersAnother =
      questionId !== undefined && message.questionId !== undefined && message.questionId !== questionId;
    if (message.kind !== kind || message.elicitId !== elicitId || answersAnother) {
      return refuse('it is for another question');
    }
    return message;
  }

  /**
   * Decrypt a pending record.
   */
  private async decryptPendingRecord(
    stored: PendingElicitRecord,
    sessionId: string,
    elicitId: string,
  ): Promise<PendingElicitRecord | null> {
    // Check if the record has an encrypted blob
    const encryptedBlob = (stored as unknown as { __encrypted?: ElicitationEncryptedBlob }).__encrypted;

    if (!encryptedBlob || !isEncryptedBlob(encryptedBlob)) {
      this.logger?.warn('[EncryptedElicitationStore] Refused a pending record that is not encrypted', {
        sessionId: sessionId.slice(0, 8) + '...',
        elicitId: stored.elicitId,
      });
      return null;
    }

    try {
      const decrypted = await decryptElicitationData<PendingElicitRecord>(encryptedBlob, sessionId, this.secret);
      if (decrypted && decrypted.elicitId === elicitId && decrypted.questionId === stored.questionId) {
        this.logger?.debug('[EncryptedElicitationStore] Decrypted pending record', {
          sessionId: sessionId.slice(0, 8) + '...',
          elicitId: decrypted.elicitId,
        });
        return decrypted;
      }
      this.logger?.warn('[EncryptedElicitationStore] Failed to decrypt pending record', {
        sessionId: sessionId.slice(0, 8) + '...',
      });
      return null;
    } catch (error) {
      this.logger?.warn('[EncryptedElicitationStore] Decryption error for pending record', {
        sessionId: sessionId.slice(0, 8) + '...',
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Decrypt a fallback record.
   */
  private async decryptFallbackRecord(
    stored: PendingElicitFallback,
    elicitId: string,
    sessionId?: string,
  ): Promise<PendingElicitFallback | null> {
    // Check if the record has an encrypted blob
    const encryptedBlob = (stored as unknown as { __encrypted?: ElicitationEncryptedBlob }).__encrypted;

    if (!encryptedBlob || !isEncryptedBlob(encryptedBlob)) {
      this.logger?.warn('[EncryptedElicitationStore] Refused a fallback record that is not encrypted', {
        elicitId: stored.elicitId,
      });
      return null;
    }

    // Need sessionId to decrypt - try to get from stored record if not provided
    if (!sessionId) {
      sessionId = stored.sessionId;
    }

    if (!sessionId) {
      this.logger?.warn('[EncryptedElicitationStore] Cannot decrypt fallback: no sessionId', {
        elicitId: stored.elicitId,
      });
      return null;
    }

    try {
      const decrypted = await decryptElicitationData<PendingElicitFallback>(encryptedBlob, sessionId, this.secret);
      if (decrypted?.elicitId === elicitId) {
        this.logger?.debug('[EncryptedElicitationStore] Decrypted fallback record', {
          elicitId: decrypted.elicitId,
        });
        return decrypted;
      }
      this.logger?.warn('[EncryptedElicitationStore] Failed to decrypt fallback record', {
        elicitId: stored.elicitId,
      });
      return null;
    } catch (error) {
      this.logger?.warn('[EncryptedElicitationStore] Decryption error for fallback record', {
        elicitId: stored.elicitId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Decrypt a resolved record.
   */
  private async decryptResolvedRecord(
    stored: ResolvedElicitResult,
    elicitId: string,
    sessionId?: string,
  ): Promise<ResolvedElicitResult | null> {
    // The SQLite store returns the encrypted value as the record itself, the others as its `result`
    const isHolder = typeof stored === 'object' && '__encrypted' in stored;
    const holder: object | undefined = isHolder ? stored : stored.result;
    const encryptedBlob = (holder as { __encrypted?: ElicitationEncryptedBlob } | undefined)?.__encrypted;

    if (!encryptedBlob || !isEncryptedBlob(encryptedBlob)) {
      this.logger?.warn('[EncryptedElicitationStore] Refused a resolved result that is not encrypted', {
        elicitId,
      });
      return null;
    }

    if (!sessionId) {
      this.logger?.warn('[EncryptedElicitationStore] Cannot decrypt resolved result: no sessionId', {
        elicitId,
      });
      return null;
    }

    try {
      const decrypted = await decryptElicitationData<ResolvedElicitResult>(encryptedBlob, sessionId, this.secret);
      if (decrypted?.elicitId === elicitId) {
        this.logger?.debug('[EncryptedElicitationStore] Decrypted resolved result', {
          elicitId: decrypted.elicitId,
        });
        return decrypted;
      }
      this.logger?.warn('[EncryptedElicitationStore] Failed to decrypt resolved result', {
        elicitId,
      });
      return null;
    } catch (error) {
      this.logger?.warn('[EncryptedElicitationStore] Decryption error for resolved result', {
        elicitId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
}
