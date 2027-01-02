import { internalZ as z } from '@frontmcp/lazy-zod';

import { type RedisOptionsInput, type SqliteOptionsInput } from '../types';
import {
  DEFAULT_IDEMPOTENCY_MAX_KEYS_IN_MEMORY,
  DEFAULT_IDEMPOTENCY_MAX_RESULT_BYTES,
  HIGHEST_IDEMPOTENCY_MAX_RESULT_BYTES,
  IDEMPOTENCY_KEY_BYTES,
} from './idempotency-limits';
import { sharedStoreOrMemorySchema, type CloudflareStoreOptions } from './shared-store.metadata';

/** The `tools/call` request `_meta` key a client sends its idempotency key in. */
export const IDEMPOTENCY_KEY_META = 'frontmcp/idempotency-key';

/** The result `_meta` key that marks an answer replayed for a repeated idempotency key. */
export const IDEMPOTENCY_REPLAY_META = 'frontmcp/idempotency';

/** The longest idempotency key accepted, in characters. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

/** How long a completed call's result is replayed, in seconds, when neither the tool nor the server sets `ttl`. */
export const DEFAULT_IDEMPOTENCY_TTL_SECONDS = 86_400;

/**
 * A tool's `idempotent` option. `true` replays a call's result for `DEFAULT_IDEMPOTENCY_TTL_SECONDS`; `{ ttl }` sets
 * how long, in seconds.
 */
export type ToolIdempotency = boolean | { ttl?: number };

/** `@FrontMcp({ idempotency })`: where the results of `idempotent` tools are kept, how many, and for how long. */
export interface IdempotencyOptions {
  /**
   * Where results are kept: Redis, a SQLite file the processes on one machine share, or on Cloudflare Workers a D1
   * database or a Durable Object (`{ type: 'cloudflare-d1' }`, `{ type: 'cloudflare-durable-object' }`). Without one,
   * the top-level `redis`, then the top-level `sqlite`, then memory (this process only). `false` keeps them in memory.
   * A key it does not know stops the server's start. A server with no other store its instances share keeps the DPoP
   * proofs and the signed requests it accepted here too, so each counts once; that needs no `idempotent` tool.
   */
  store?:
    | false
    | (CloudflareStoreOptions & {
        redis?: RedisOptionsInput;
        sqlite?: SqliteOptionsInput & { path: string };
        keyPrefix?: string;
      });
  /** Seconds a result is replayed for a tool that sets no `ttl`. @default 86400 */
  ttl?: number;
  /**
   * How many keys are remembered in all: half of them for callers that signed in, half for those that did not. One more
   * forgets the oldest key that finished more than ten minutes ago, before its `ttl` ends: a call with that key runs
   * again. Without such a key the new call is refused with `IDEMPOTENCY_LIMIT_REACHED`, and the tool does not run.
   * @default 500000, or 20000 in memory
   */
  maxKeys?: number;
  /**
   * What the ledger takes in all, in bytes, with the keys and what it notes of them: 3072 for each of `maxKeys`, which
   * holds a result of up to 1024 bytes too, and the rest for longer results, half for callers that signed in and half
   * for those that did not. The rest is at least eight times `maxResultBytes`. Past it, the oldest results go that are
   * kept for more than ten minutes; without one, the new result is not kept. The keys stay, and a repeat is answered
   * `IDEMPOTENCY_RESULT_NOT_KEPT`.
   * @default 4294967296, or 134217728 in memory, and at least the keys and eight times `maxResultBytes`
   */
  maxBytes?: number;
  /**
   * How many keys are remembered for one caller that signed in, for all tools together: a user, or an application
   * whatever its token. One more does what it does for `maxKeys`, among the caller's own. Anonymous callers share their
   * half of `maxKeys` instead. @default 10000, or 2000 in memory
   */
  maxKeysPerCaller?: number;
  /**
   * How many bytes of results longer than 1024 are kept for one caller that signed in, in steps of 4096: at least 65536.
   * Past it, the caller's oldest results go, however recent. Their keys stay, and a repeat is answered
   * `IDEMPOTENCY_RESULT_NOT_KEPT` instead of running the tool again.
   * @default 33554432, or 8388608 in memory, and at least four times `maxResultBytes`
   */
  maxBytesPerCaller?: number;
  /**
   * The largest result kept, in bytes: at most 536870912, and a quarter of `maxBytesPerCaller` when that is set. The key
   * of a larger one is remembered without it: the first caller gets the result, and a repeat
   * `IDEMPOTENCY_RESULT_NOT_KEPT`. @default 1048576
   */
  maxResultBytes?: number;
  /**
   * Accept that each instance of a `distributed` deployment remembers on its own the signed requests, DPoP proofs and
   * uploads it took, so one sent to two instances can take effect twice. Without this option such a server does not
   * start when it takes any of them and has no store its instances share.
   * @default false
   */
  allowPerInstanceReplay?: boolean;
}

const ttlSchema = z.number().int().positive();

export const toolIdempotencySchema = z.union([z.boolean(), z.object({ ttl: ttlSchema.optional() })]);

export const idempotencyOptionsSchema = z
  .object({
    store: sharedStoreOrMemorySchema('idempotency.store', 'results').optional(),
    ttl: ttlSchema.optional(),
    maxKeys: z.number().int().min(2).optional(),
    maxBytes: z.number().int().positive().optional(),
    maxKeysPerCaller: z.number().int().positive().optional(),
    maxBytesPerCaller: z.number().int().min(65_536).optional(),
    maxResultBytes: z.number().int().positive().max(HIGHEST_IDEMPOTENCY_MAX_RESULT_BYTES).optional(),
    allowPerInstanceReplay: z.boolean().optional(),
  })
  .refine(
    ({ maxBytesPerCaller, maxResultBytes = DEFAULT_IDEMPOTENCY_MAX_RESULT_BYTES }) =>
      maxBytesPerCaller === undefined || maxResultBytes * 4 <= maxBytesPerCaller,
    { message: 'idempotency.maxResultBytes (default 1048576) must be at most a quarter of maxBytesPerCaller' },
  )
  .refine(
    ({ maxBytes, maxKeys, maxResultBytes = DEFAULT_IDEMPOTENCY_MAX_RESULT_BYTES }) => {
      if (maxBytes === undefined) return true;
      const fewestKeyBytes = Math.min(maxBytes / 2, DEFAULT_IDEMPOTENCY_MAX_KEYS_IN_MEMORY * IDEMPOTENCY_KEY_BYTES);
      const keyBytes = maxKeys === undefined ? fewestKeyBytes : maxKeys * IDEMPOTENCY_KEY_BYTES;
      return maxBytes >= keyBytes + maxResultBytes * 8;
    },
    {
      message:
        'idempotency.maxBytes must hold 3072 bytes for each of maxKeys (without it, for 20000 keys or half of ' +
        'maxBytes, whichever is less) and eight times maxResultBytes (default 1048576)',
    },
  );

// The redis option's `client` is typed `RedisClientInput`, and tsc names it in this file's declarations by this
// re-export; without one it writes a path into the repository's utils build that a consumer cannot resolve (#1503).
export type { RedisClientInput } from '@frontmcp/utils';
