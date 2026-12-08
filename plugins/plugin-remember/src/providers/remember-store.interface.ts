/**
 * Interface for Remember storage providers.
 * All providers must implement this interface.
 */
export interface RememberStoreInterface {
  /**
   * Store a value with optional TTL.
   * @param key - Storage key
   * @param value - Value to store (will be JSON serialized)
   * @param ttlSeconds - Optional time-to-live in seconds
   */
  setValue(key: string, value: unknown, ttlSeconds?: number): Promise<void>;

  /**
   * Retrieve a value by key.
   * @param key - Storage key
   * @param defaultValue - Value to return if key doesn't exist
   * @returns The stored value or defaultValue
   */
  getValue<T = unknown>(key: string, defaultValue?: T): Promise<T | undefined>;

  /**
   * Store a value only if the key is absent.
   *
   * Optional. A store whose backend has no conditional write simply omits it, and callers that
   * need the guarantee fall back to read-then-write and say what that costs. Implement it
   * wherever the backend has a native primitive (Redis `SET ... NX`, Upstash `{ nx: true }`).
   *
   * @param key - Storage key
   * @param value - Value to store (will be JSON serialized)
   * @param ttlSeconds - Optional time-to-live in seconds
   * @returns true when this caller created the key, false when it already existed
   */
  setIfAbsent?(key: string, value: unknown, ttlSeconds?: number): Promise<boolean>;

  /**
   * Delete a value by key.
   * @param key - Storage key to delete
   */
  delete(key: string): Promise<void>;

  /**
   * Delete a key only while it still holds `expected`, the value `getValue` returned for it.
   *
   * Optional, like `setIfAbsent`: a store whose backend cannot compare and delete in one step omits it, and callers
   * fall back to `delete`, so a write landing between their read and the delete can be lost. The memory, Redis and
   * Upstash stores have it; the generic store has it while its storage does (not Cloudflare KV, filesystem or browser
   * stores). The retention sweep and the rollback of a refused write use it.
   *
   * @returns true when this call deleted the key
   */
  deleteIfEquals?(key: string, expected: unknown): Promise<boolean>;

  /**
   * Set a key to `value` only while it still holds `expected`, the value `getValue` returned for it.
   *
   * Optional, like `deleteIfEquals`: a store whose backend cannot compare and replace in one step omits it, and callers
   * fall back to reading and then writing, so a write landing between the two can be overwritten.
   *
   * @returns true when this call replaced the value
   */
  replaceIfEquals?(key: string, expected: unknown, value: unknown, ttlSeconds?: number): Promise<boolean>;

  /**
   * Check if a key exists.
   * @param key - Storage key to check
   * @returns true if key exists
   */
  exists(key: string): Promise<boolean>;

  /**
   * List keys matching a pattern.
   * @param pattern - Glob-style pattern (e.g., "user:*")
   * @returns Array of matching keys
   */
  keys(pattern?: string): Promise<string[]>;

  /**
   * Gracefully close the storage connection.
   */
  close(): Promise<void>;
}
