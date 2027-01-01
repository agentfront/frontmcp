import { internalZ as z } from '@frontmcp/lazy-zod';

import { type RedisOptionsInput, type SqliteOptionsInput } from '../types';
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

/** `@FrontMcp({ idempotency })`: where the results of `idempotent` tools are kept, and for how long. */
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
   * Accept that each instance of a `distributed` deployment remembers on its own the signed requests, DPoP proofs and
   * uploads it took, so one sent to two instances can take effect twice. Without this option such a server does not
   * start when it takes any of them and has no store its instances share.
   * @default false
   */
  allowPerInstanceReplay?: boolean;
}

const ttlSchema = z.number().int().positive();

export const toolIdempotencySchema = z.union([z.boolean(), z.object({ ttl: ttlSchema.optional() })]);

export const idempotencyOptionsSchema = z.object({
  store: sharedStoreOrMemorySchema('idempotency.store', 'results').optional(),
  ttl: ttlSchema.optional(),
  allowPerInstanceReplay: z.boolean().optional(),
});

// The redis option's `client` is typed `RedisClientInput`, and tsc names it in this file's declarations by this
// re-export; without one it writes a path into the repository's utils build that a consumer cannot resolve (#1503).
export type { RedisClientInput } from '@frontmcp/utils';
