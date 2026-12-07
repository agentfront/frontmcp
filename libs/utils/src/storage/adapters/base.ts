/**
 * Base Storage Adapter
 *
 * Abstract base class for storage adapters.
 * Provides common validation and default implementations.
 */

import { StorageNotConnectedError, StorageNotSupportedError } from '../errors';
import type {
  CompareAndSetOptions,
  MessageHandler,
  SetEntry,
  SetMemberOptions,
  SetOptions,
  StorageAdapter,
  Unsubscribe,
} from '../types';
import { extendTtlByReading, validateOptionalTTL } from '../utils/ttl';

/**
 * Abstract base class for storage adapters.
 * Subclasses must implement the abstract methods.
 */
export abstract class BaseStorageAdapter implements StorageAdapter {
  /**
   * Backend name for error messages (e.g., 'memory', 'redis').
   */
  protected abstract readonly backendName: string;

  /**
   * Whether the adapter is currently connected.
   */
  protected connected = false;

  // ============================================
  // Connection Lifecycle
  // ============================================

  abstract connect(): Promise<void>;
  abstract disconnect(): Promise<void>;
  abstract ping(): Promise<boolean>;

  /**
   * Ensure adapter is connected before operations.
   * @throws StorageNotConnectedError if not connected
   */
  protected ensureConnected(): void {
    if (!this.connected) {
      throw new StorageNotConnectedError(this.backendName);
    }
  }

  // ============================================
  // Core Operations
  // ============================================

  abstract get(key: string): Promise<string | null>;

  /**
   * Set with validation.
   */
  async set(key: string, value: string, options?: SetOptions): Promise<void> {
    this.ensureConnected();
    this.validateSetOptions(options);
    return this.doSet(key, value, options);
  }

  /**
   * Internal set implementation. Override in subclass.
   */
  protected abstract doSet(key: string, value: string, options?: SetOptions): Promise<void>;

  abstract delete(key: string): Promise<boolean>;
  abstract exists(key: string): Promise<boolean>;

  // ============================================
  // Batch Operations (default implementations)
  // ============================================

  /**
   * Default mget: sequential gets.
   * Override for more efficient implementations.
   */
  async mget(keys: string[]): Promise<(string | null)[]> {
    this.ensureConnected();
    return Promise.all(keys.map((k) => this.get(k)));
  }

  /**
   * Default mset: sequential sets.
   * Override for atomic/pipelined implementations.
   */
  async mset(entries: SetEntry[]): Promise<void> {
    this.ensureConnected();
    for (const entry of entries) {
      this.validateSetOptions(entry.options);
    }
    await Promise.all(entries.map((e) => this.doSet(e.key, e.value, e.options)));
  }

  /**
   * Default mdelete: sequential deletes.
   * Override for more efficient implementations.
   */
  async mdelete(keys: string[]): Promise<number> {
    this.ensureConnected();
    const results = await Promise.all(keys.map((k) => this.delete(k)));
    return results.filter(Boolean).length;
  }

  // ============================================
  // TTL Operations
  // ============================================

  abstract expire(key: string, ttlSeconds: number): Promise<boolean>;
  abstract ttl(key: string): Promise<number | null>;

  // ============================================
  // Key Enumeration
  // ============================================

  abstract keys(pattern?: string): Promise<string[]>;

  /**
   * Default count: keys().length.
   * Override for more efficient implementations.
   */
  async count(pattern = '*'): Promise<number> {
    const matchedKeys = await this.keys(pattern);
    return matchedKeys.length;
  }

  // ============================================
  // Atomic Operations
  // ============================================

  abstract incr(key: string): Promise<number>;
  abstract decr(key: string): Promise<number>;
  abstract incrBy(key: string, amount: number): Promise<number>;

  /**
   * Default: not supported, since a read followed by a delete is not atomic.
   * Override in adapters whose backend can compare and delete in one step.
   */
  async deleteIfEquals(_key: string, _expectedValue: string): Promise<boolean> {
    throw new StorageNotSupportedError(
      'deleteIfEquals',
      this.backendName,
      'Use the memory, Redis, Upstash or SQLite adapter for an atomic compare-and-delete.',
    );
  }

  /** Default: a read of the TTL then `expire`, which never lowers the TTL it read; atomic backends override it. */
  async extendTtl(key: string, ttlSeconds: number): Promise<boolean> {
    return extendTtlByReading(this, key, ttlSeconds);
  }

  /** Default: not supported, for the same reason as {@link deleteIfEquals}. */
  async expireIfEquals(_key: string, _expectedValue: string, _ttlSeconds: number): Promise<boolean> {
    throw new StorageNotSupportedError(
      'expireIfEquals',
      this.backendName,
      'Use the memory, Redis, Upstash or SQLite adapter for an atomic compare-and-expire.',
    );
  }

  /** Default: not supported, for the same reason as {@link deleteIfEquals}. */
  async setIfEquals(
    _key: string,
    _expectedValue: string,
    _value: string,
    _options?: CompareAndSetOptions,
  ): Promise<boolean> {
    throw new StorageNotSupportedError(
      'setIfEquals',
      this.backendName,
      'Use the memory, Redis, Upstash or SQLite adapter for an atomic compare-and-set.',
    );
  }

  /** Default: not supported, since a read of the set followed by a write is not atomic. */
  async addToSet(_key: string, _members: string[], _options?: SetMemberOptions): Promise<void> {
    throw this.noSets('addToSet');
  }

  /** Default: not supported, for the same reason as {@link addToSet}. */
  async removeFromSet(_key: string, _members: string[]): Promise<void> {
    throw this.noSets('removeFromSet');
  }

  /** Default: not supported, as the backend keeps no sets. */
  async setMembers(_key: string): Promise<string[]> {
    throw this.noSets('setMembers');
  }

  private noSets(operation: string): StorageNotSupportedError {
    return new StorageNotSupportedError(
      operation,
      this.backendName,
      'Use the memory, Redis, Upstash or SQLite adapter for sets.',
    );
  }

  // ============================================
  // Pub/Sub (default: not supported)
  // ============================================

  /**
   * Default: pub/sub not supported.
   * Override in adapters that support it.
   */
  supportsPubSub(): boolean {
    return false;
  }

  /**
   * Default: throw not supported error.
   * Override in adapters that support pub/sub.
   */
  async publish(_channel: string, _message: string): Promise<number> {
    throw new StorageNotSupportedError('publish', this.backendName, this.getPubSubSuggestion());
  }

  /**
   * Default: throw not supported error.
   * Override in adapters that support pub/sub.
   */
  async subscribe(_channel: string, _handler: MessageHandler): Promise<Unsubscribe> {
    throw new StorageNotSupportedError('subscribe', this.backendName, this.getPubSubSuggestion());
  }

  /**
   * Get suggestion message for pub/sub not supported error.
   * Override in specific adapters.
   */
  protected getPubSubSuggestion(): string {
    return 'Use Redis or Upstash adapter for pub/sub support.';
  }

  // ============================================
  // Validation Helpers
  // ============================================

  /**
   * Validate set options.
   */
  protected validateSetOptions(options?: SetOptions): void {
    if (!options) return;

    // Validate TTL
    validateOptionalTTL(options.ttlSeconds);

    // Check mutually exclusive flags
    if (options.ifNotExists && options.ifExists) {
      throw new Error('ifNotExists and ifExists are mutually exclusive');
    }
  }
}
