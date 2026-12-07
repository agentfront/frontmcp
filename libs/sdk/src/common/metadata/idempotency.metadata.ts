import { internalZ as z } from '@frontmcp/lazy-zod';

import { redisOptionsSchema, sqliteOptionsSchema, type RedisOptionsInput, type SqliteOptionsInput } from '../types';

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

/** `@FrontMcp({ idempotency })`: where the results of `idempotent` tools are kept, and for how long. */
export interface IdempotencyOptions {
  /**
   * Where results are kept: Redis, or a SQLite file the processes on one machine share. Without one, the top-level
   * `redis`, then the top-level `sqlite`, then memory (this process only). `false` keeps them in memory.
   */
  store?:
    | false
    | {
        redis?: RedisOptionsInput;
        sqlite?: SqliteOptionsInput & { path: string };
        keyPrefix?: string;
      };
  /** Seconds a result is replayed for a tool that sets no `ttl`. @default 86400 */
  ttl?: number;
}

const ttlSchema = z.number().int().positive();

export const toolIdempotencySchema = z.union([z.boolean(), z.object({ ttl: ttlSchema.optional() })]);

export const idempotencyOptionsSchema = z.object({
  store: z
    .union([
      z.literal(false),
      z
        .object({
          redis: redisOptionsSchema.optional(),
          sqlite: sqliteOptionsSchema.extend({ path: z.string().min(1) }).optional(),
          keyPrefix: z.string().optional(),
        })
        .refine((store) => !(store.redis && store.sqlite), {
          message: 'idempotency.store takes redis or sqlite, not both',
        }),
    ])
    .optional(),
  ttl: ttlSchema.optional(),
});

// The redis option's `client` is typed `RedisClientInput`, and tsc names it in this file's declarations by this
// re-export; without one it writes a path into the repository's utils build that a consumer cannot resolve (#1503).
export type { RedisClientInput } from '@frontmcp/utils';
