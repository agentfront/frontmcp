/**
 * Managed edge mode — an auto-updating, skilled-OpenAPI-backed edge server.
 *
 * Points the edge runtime at a SaaS endpoint that serves a signed
 * **skilled-openapi** bundle (OpenAPI specs compiled into MCP skills + tools).
 * The bundle is pulled on the first request and refreshed from a Cron Trigger
 * (and by pushes, with `enableWebhook`), so the server's capabilities update
 * **without redeploying** —
 * backed by the existing `@frontmcp/plugin-skilled-openapi` SaaS-pull source
 * (which handles signature verification, replay/SSRF guards, and last-good
 * cache fallback).
 */
import type { EdgeBundleCacheFactory, EdgeBundleCacheStore } from './kv-cache';
import type { EdgePushReplayStoreFactory } from './push-replay';

/**
 * `managed.confirm`: the `confirm` option of `@frontmcp/plugin-skilled-openapi`, declared here because the plugin is an
 * optional peer, so this package's types resolve without it. The two types stay assignable to each other.
 */
export interface ManagedEdgeConfirmOptions {
  /** HTTP methods whose actions ask the user first, such as `['DELETE']`. */
  methods?: Array<'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD'>;
  /** Tags whose actions ask the user first: a tag of the action's operation, or of a skill that lists it. */
  tags?: string[];
  /** The ids (operationIds) of actions that ask the user first. */
  operations?: string[];
  /** For a client that can't show the question: `'refuse'` the action (the default), or `'allow'` it without asking. */
  whenUnsupported?: 'refuse' | 'allow';
}

export interface ManagedEdgeOptions {
  /**
   * Loads `@frontmcp/plugin-skilled-openapi`, an optional peer of this package: pass
   * `() => import('@frontmcp/plugin-skilled-openapi')`. Called on the first request or Cron run, and only a managed
   * Worker's bundle holds the plugin.
   */
  loadPlugin: () => Promise<unknown>;
  /** SaaS pull endpoint serving the signed bundle (HTTPS). */
  endpoint: string;
  /** Pinned JWT the SaaS issued for this server. */
  authToken: string;
  /** RFC 8707 resource indicator the JWT must encode (verified on pull/push). */
  expectedAudience: string;
  /** JWKS URL for verifying SaaS-issued tokens (HTTPS). */
  jwksUrl: string;
  /** Expected `iss` (issuer) claim. */
  expectedIssuer: string;
  /**
   * Auto-update polling interval in ms (the boot pull is always immediate).
   * Default 300000 (5 min) — the plugin re-pulls and hot-swaps on change.
   *
   * NOTE: IGNORED on the edge. `createEdgeMcp` disables the internal poll loop
   * (Workers have no background execution between requests); a Cron Trigger
   * drives {@link EdgeMcp.scheduled} → refresh instead. Set your refresh cadence
   * via `[triggers] crons` in `wrangler.toml`, not this field.
   */
  pollIntervalMs?: number;
  /** Also take bundles the bundle server pushes, at `POST /__skilled_openapi/push`; see the README for the request. */
  enableWebhook?: boolean;
  /**
   * Refuse a push token without a `body_sha256` claim (the base64url SHA-256 of the exact body), which binds it to
   * the bundle it came with. Default false: such a token is accepted, and a warning is logged once per isolate.
   */
  requirePushBodyDigest?: boolean;
  /**
   * Where the push replay guard records the push tokens' `jti`s, for every isolate and replica of the Worker. Default
   * `{ binding: 'FRONTMCP_PUSH_REPLAY' }`: the Durable Object class `mcp.PushReplayDurableObject`, bound under that
   * name. A function of `env` can return another store (on Deno or Bun). With no store, pushes are refused.
   */
  pushReplay?: { binding?: string } | EdgePushReplayStoreFactory;
  /** Apply a pulled or pushed bundle older than the one being served. Default false: bundles only move forward. */
  allowRollback?: boolean;
  /** Require a signed bundle. Default true. */
  requireSignature?: boolean;
  /**
   * The public keys bundles are signed with (`{ keyId, alg, publicKeyPem }`). Needed unless `requireSignature` is
   * false: the `jwksUrl` keys verify only the pull token, so without these every bundle is refused.
   */
  trustedKeys?: unknown[];
  /** Dev mode — bypass signature checks + relax defaults (loud warning). Never in production. */
  dev?: boolean;
  /** Static credential map seeded into the executor's resolver (dev / single-tenant). */
  credentials?: Record<string, string>;
  /** Outbound HTTP / SSRF options for the executor. */
  outbound?: Record<string, unknown>;
  /**
   * Actions that ask the user before their request, as the plugin's `confirm` option: `{ methods?, tags?, operations?,
   * whenUnsupported? }`. The question is an MCP elicitation: without `elicitation: { enabled: true }`, which a
   * Cloudflare Worker can't start with, such an action is refused, or runs unasked with `whenUnsupported: 'allow'`.
   */
  confirm?: ManagedEdgeConfirmOptions;
  /**
   * Cache dir for the last-good bundle (boot fallback when a fresh pull fails).
   * Filesystem-only — a no-op on a Worker (there is no filesystem); use {@link
   * ManagedEdgeOptions.cache} there instead.
   */
  bundleCacheDir?: string;
  /**
   * Pluggable last-good bundle cache, replacing the on-disk cache entirely.
   *
   * On Cloudflare Workers a KV binding lives on the per-request `env`, not in
   * module scope, so prefer the `env`-resolving factory form — e.g.
   * `cache: kvBundleCacheFromEnv('BUNDLE_CACHE')` (or a custom
   * `(env) => createKvBundleCache(env.MY_KV)`). A plain store is also accepted
   * for runtimes where the cache is available at construction time.
   */
  cache?: EdgeBundleCacheStore | EdgeBundleCacheFactory;
}

/**
 * Map {@link ManagedEdgeOptions} → the options object that
 * `@frontmcp/plugin-skilled-openapi`'s `init(...)` accepts (a `saas` bundle
 * source + plugin flags). Pure + dependency-free so it's unit-testable without
 * loading the plugin.
 */
export function buildManagedOpenApiPluginOptions(managed: ManagedEdgeOptions): Record<string, unknown> {
  const source: Record<string, unknown> = {
    type: 'saas',
    endpoint: managed.endpoint,
    authToken: managed.authToken,
    expectedAudience: managed.expectedAudience,
    jwksUrl: managed.jwksUrl,
    expectedIssuer: managed.expectedIssuer,
  };
  if (managed.pollIntervalMs !== undefined) source['pollIntervalMs'] = managed.pollIntervalMs;
  if (managed.enableWebhook !== undefined) source['enableWebhook'] = managed.enableWebhook;
  if (managed.requirePushBodyDigest !== undefined) source['requirePushBodyDigest'] = managed.requirePushBodyDigest;
  if (managed.allowRollback !== undefined) source['allowRollback'] = managed.allowRollback;

  const options: Record<string, unknown> = { source };
  if (managed.requireSignature !== undefined) options['requireSignature'] = managed.requireSignature;
  if (managed.trustedKeys !== undefined) options['trustedKeys'] = managed.trustedKeys;
  if (managed.dev !== undefined) options['dev'] = managed.dev;
  if (managed.credentials !== undefined) options['credentials'] = managed.credentials;
  if (managed.outbound !== undefined) options['outbound'] = managed.outbound;
  if (managed.confirm !== undefined) options['confirm'] = managed.confirm;
  if (managed.bundleCacheDir !== undefined) options['bundleCacheDir'] = managed.bundleCacheDir;
  return options;
}
