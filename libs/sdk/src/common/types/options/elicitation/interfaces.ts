// common/types/options/elicitation/interfaces.ts
// Explicit TypeScript interfaces for better IDE autocomplete
//
// These interfaces provide comprehensive JSDoc documentation and better
// IDE autocomplete experience than z.infer types. The schemas in schema.ts
// use these interfaces via RawZodShape constraint to ensure type sync.
//
// IMPORTANT: Keep these interfaces in sync with the Zod schemas.
// The typecheck.ts file will fail to compile if they get out of sync.

import type { StorageConfig } from '@frontmcp/utils';

import type { RedisOptionsInterface } from '../redis';

/** A `createStorage()` config on a backend with the atomic compare-and-set a question's answer needs. */
export type PersistentQuestionsStorage =
  | (StorageConfig & { type: 'memory' | 'redis' | 'sqlite' })
  | (Pick<StorageConfig, 'cloudflareD1' | 'cloudflareDurableObject'> & {
      type: 'cloudflare-d1' | 'cloudflare-durable-object';
    });

/**
 * `elicitation.persistent`: questions kept for the caller that asked (`this.elicit(..., { persist: { key } })`), which
 * a person answers later in the inbox (`/_frontmcp/inbox` with `http.auth.people`, or `frontmcp inbox`).
 */
export interface PersistentQuestionsOptionsInterface {
  /** How long a question waits for its answer, and an answer for the call that takes it, in ms. @default 86400000 */
  ttlMs?: number;

  /**
   * Where questions are kept. Unset: `elicitation.redis`, else the server's `redis`, else its `sqlite`, else a SQLite
   * file in `$FRONTMCP_HOME` (`~/.frontmcp/questions.sqlite`), so a question outlives the process that asked it. An edge
   * runtime has none of these stores: on Cloudflare Workers name `{ type: 'cloudflare-d1' }` (binding `FRONTMCP_DB`, or
   * `cloudflareD1.binding`) or `{ type: 'cloudflare-durable-object' }` (binding `FRONTMCP_STORE`, or
   * `cloudflareDurableObject.binding` and `.name`), else persistent questions fail startup. In production such a store
   * needs the secret `MCP_SESSION_SECRET` (or `MCP_ELICITATION_SECRET`).
   */
  storage?: PersistentQuestionsStorage;

  /**
   * Where `printQuestionInboxLink()` prints a sign-in link, whose reader can answer the caller's questions. `'terminal'`
   * prints it on stderr only while stderr is a terminal, so it never lands in a log, or in output an MCP client or an
   * agent captured from this server; `'stderr'` prints it there always; `'off'` never (send
   * `await LoopbackTokenAuth.issueCode({ subject })` codes to the person yourself). An edge runtime, whose stderr is a
   * log, never prints it. @default 'terminal'
   */
  inboxLinks?: InboxLinks;
}

/** `elicitation.persistent.inboxLinks`. */
export type InboxLinks = 'terminal' | 'stderr' | 'off';

// ============================================
// ELICITATION OPTIONS INTERFACE
// ============================================

/**
 * Elicitation configuration for @FrontMcp decorator.
 *
 * Elicitation allows tools and agents to request interactive user input
 * during execution. The MCP client presents a form to the user, and the
 * response is returned to the tool to continue processing.
 *
 * **When enabled:**
 * - Elicitation store is initialized (Redis or in-memory)
 * - Tool output schemas are extended to include elicitation fallback type
 * - Tools can use `this.elicit()` method to request user input
 * - `sendElicitationResult` system tool is registered for fallback support
 *
 * **When disabled (default):**
 * - No elicitation store overhead
 * - Tools calling `elicit()` throw `ElicitationDisabledError`
 * - Output schemas remain unchanged
 *
 * @example Enable with global redis
 * ```typescript
 * @FrontMcp({
 *   redis: { host: 'localhost' },
 *   elicitation: { enabled: true },
 * })
 * ```
 *
 * @example Enable with dedicated redis
 * ```typescript
 * @FrontMcp({
 *   redis: { host: 'main-redis' },
 *   elicitation: {
 *     enabled: true,
 *     redis: { host: 'elicit-redis', port: 6380 },
 *   },
 * })
 * ```
 *
 * @example Disabled (default)
 * ```typescript
 * @FrontMcp({
 *   // elicitation is disabled by default
 * })
 * ```
 */
export interface ElicitationOptionsInterface {
  /**
   * Enable elicitation support.
   *
   * When enabled, tools can request interactive user input via `this.elicit()`.
   * Requires Redis for distributed deployments; falls back to in-memory for
   * single-node development. On an edge runtime such as Cloudflare Workers no store
   * is needed: a question of MCP 2026-07-28 travels with the request, and one of an
   * older client lives in the Durable Object of its session.
   *
   * @default false
   */
  enabled?: boolean;

  /**
   * `false` keeps the elicitation state in memory although the server has a top-level `redis` or `sqlite`; it
   * takes no `redis` of its own. Persistent questions follow `persistent.storage`.
   */
  store?: false;

  /**
   * Redis configuration for elicitation store.
   *
   * Use this to specify a dedicated Redis instance for elicitation state,
   * separate from the global redis used for sessions/transport.
   *
   * If not specified, falls back to the top-level `redis` configuration
   * from the `@FrontMcp` decorator.
   *
   * @example Dedicated elicitation redis
   * ```typescript
   * elicitation: {
   *   enabled: true,
   *   redis: {
   *     host: 'elicitation-redis.example.com',
   *     port: 6379,
   *     keyPrefix: 'elicit:',
   *   },
   * }
   * ```
   */
  redis?: RedisOptionsInterface;

  /**
   * Keep questions that outlive the session: `true`, or the questions' settings.
   * Off by default; `this.elicit(..., { persist })` is refused while it is off.
   */
  persistent?: boolean | PersistentQuestionsOptionsInterface;
}
