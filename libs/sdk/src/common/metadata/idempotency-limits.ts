/** How many idempotency keys are remembered in all, when `idempotency.maxKeys` is not set: in memory, else in a store. */
export const DEFAULT_IDEMPOTENCY_MAX_KEYS_IN_MEMORY = 20_000;
export const DEFAULT_IDEMPOTENCY_MAX_KEYS = 500_000;

/** What the ledger takes in all, in bytes, when `idempotency.maxBytes` is not set: 128 MiB in memory, else 4 GiB. */
export const DEFAULT_IDEMPOTENCY_MAX_BYTES_IN_MEMORY = 128 * 1024 * 1024;
export const DEFAULT_IDEMPOTENCY_MAX_BYTES = 4 * 1024 * 1024 * 1024;

/** What one key takes of `idempotency.maxBytes`, with a result of up to 1024 bytes and all that the ledger notes of it. */
export const IDEMPOTENCY_KEY_BYTES = 3 * 1024;

/** How many keys are remembered for one caller, when `idempotency.maxKeysPerCaller` is not set: in memory, else in a store. */
export const DEFAULT_IDEMPOTENCY_MAX_KEYS_PER_CALLER_IN_MEMORY = 2_000;
export const DEFAULT_IDEMPOTENCY_MAX_KEYS_PER_CALLER = 10_000;

/** How many bytes of results are kept for one caller, when `maxBytesPerCaller` is not set: 8 MiB in memory, else 32 MiB. */
export const DEFAULT_IDEMPOTENCY_MAX_BYTES_PER_CALLER_IN_MEMORY = 8 * 1024 * 1024;
export const DEFAULT_IDEMPOTENCY_MAX_BYTES_PER_CALLER = 32 * 1024 * 1024;

/** The largest result kept for a replay, in bytes, when `idempotency.maxResultBytes` is not set: 1 MiB. */
export const DEFAULT_IDEMPOTENCY_MAX_RESULT_BYTES = 1024 * 1024;

/** The highest `idempotency.maxResultBytes`: 512 MiB, about the longest string Node.js holds. */
export const HIGHEST_IDEMPOTENCY_MAX_RESULT_BYTES = 512 * 1024 * 1024;
