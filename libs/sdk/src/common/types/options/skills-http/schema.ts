// common/types/options/skills-http/schema.ts
// Zod schema for skills HTTP configuration

import { internalZ as z } from '@frontmcp/lazy-zod';
import {
  isRedisClientInput,
  redisClientProblem,
  UNSUPPORTED_REDIS_CLIENT_MESSAGE,
  vercelKvRemovedMessage,
  type RedisClientInput,
} from '@frontmcp/utils';

import type { SkillDecider, SkillDecisionOptions } from '../../../../skill/decision/skill-decision.types';
import type { ExternalSkillProviderBase } from '../../../../skill/providers/external-skill.provider';
import type { RawZodShape } from '../../common.types';
import type { SkillsConfigAuthMode, SkillsConfigOptions as SkillsConfigOptionsInterface } from './interfaces';

/**
 * Authentication mode schema for skills HTTP endpoints.
 */
export const skillsConfigAuthModeSchema = z.enum(['inherit', 'public', 'api-key', 'bearer']);

/**
 * Endpoint configuration schema (simplified - no auth, just enabled and path).
 */
export const skillsConfigEndpointConfigSchema = z.object({
  enabled: z.boolean().optional().default(true),
  path: z.string().optional(),
});

/**
 * Union type for endpoint configuration (config object or boolean).
 */
const skillsConfigEndpointInputSchema = z.union([skillsConfigEndpointConfigSchema, z.boolean()]);

/**
 * JWT validation configuration schema.
 */
export const skillsConfigJwtOptionsSchema = z.object({
  issuer: z.string().min(1),
  audience: z.string().optional(),
  jwksUrl: z.string().url().optional(),
});

/**
 * Cache configuration schema.
 *
 * Supports 'redis' (uses ioredis under the hood) and 'upstash' (`@upstash/redis` over REST) providers.
 */
export const skillsConfigCacheOptionsSchema = z.object({
  enabled: z.boolean().optional().default(false),
  redis: z
    .object({
      provider: z.enum(['redis', 'upstash'], {
        error: (issue) =>
          issue.input === 'vercel-kv' || issue.input === '@vercel/kv'
            ? vercelKvRemovedMessage(`skillsConfig.cache.redis.provider '${issue.input}'`, "provider: 'upstash'")
            : undefined,
      }),
      host: z.string().optional(),
      port: z.number().int().positive().optional(),
      password: z.string().optional(),
      db: z.number().int().nonnegative().optional(),
      tls: z.boolean().optional(),
      /** `true`: the host is a Redis Cluster endpoint; or `{ nodes, options }`. */
      cluster: z
        .union([
          z.boolean(),
          z.object({
            nodes: z
              .array(z.union([z.string().min(1), z.object({ host: z.string().min(1), port: z.number().optional() })]))
              .optional(),
            options: z.record(z.string(), z.unknown()).optional(),
          }),
        ])
        .optional(),
      /** A Redis client you made (ioredis, node-redis, or a FrontMcpRedisClient); never closed by FrontMCP. */
      client: z
        .custom<RedisClientInput>((value) => value === undefined || isRedisClientInput(value), {
          error: (issue) => redisClientProblem(issue.input) ?? UNSUPPORTED_REDIS_CLIENT_MESSAGE,
        })
        .optional(),
      url: z.string().optional(),
      token: z.string().optional(),
    })
    .optional(),
  ttlMs: z.number().int().positive().optional().default(60000),
  keyPrefix: z.string().optional(),
});

/**
 * Audit options schema. Signer/store/metrics are typed as `unknown` because their
 * concrete types live in `@frontmcp/skill-bundles` — keeping the SDK free
 * of the upward dependency. Validation here just confirms shape; the helper
 * that consumes the config does the structural duck-type check.
 *
 * `subjectMode`, `subjectHashSecret` and `headAnchorIntervalMs` are surfaced here so the
 * normalizer preserves them when forwarding the audit block to the helper.
 */
const SUBJECT_HASH_SECRET_MIN_BYTES = 32;

export const skillsConfigAuditOptionsSchema = z.object({
  enabled: z.boolean().optional().default(false),
  signer: z.unknown().optional(),
  store: z.unknown().optional(),
  metrics: z.unknown().optional(),
  subjectMode: z.enum(['plain', 'hash', 'omit']).optional(),
  subjectHashSecret: z
    .union([
      z.string().min(SUBJECT_HASH_SECRET_MIN_BYTES),
      z.custom<Uint8Array>((secret) => secret instanceof Uint8Array && secret.length >= SUBJECT_HASH_SECRET_MIN_BYTES, {
        message: `subjectHashSecret must be at least ${SUBJECT_HASH_SECRET_MIN_BYTES} bytes`,
      }),
    ])
    .optional(),
  headAnchorIntervalMs: z.number().int().positive().optional(),
});

/** The provider methods the skill registry calls. */
const EXTERNAL_SKILL_PROVIDER_METHODS = [
  'initialize',
  'isReadOnly',
  'search',
  'load',
  'list',
  'count',
  'syncSkills',
] as const;

/** Duck-typed, since `instanceof` fails across copies of the SDK. */
function isExternalSkillProvider(value: unknown): value is ExternalSkillProviderBase {
  if (typeof value !== 'object' || value === null) return false;
  const provider = value as Partial<Record<(typeof EXTERNAL_SKILL_PROVIDER_METHODS)[number], unknown>>;
  return EXTERNAL_SKILL_PROVIDER_METHODS.every((method) => typeof provider[method] === 'function');
}

/** `skillsConfig.decision`: rank skill search results with a decision model (#1062). */
const skillsConfigDecisionOptionsSchema = z.object({
  decider: z.custom<SkillDecider>((value) => typeof value === 'function', {
    message: 'decision.decider must be a function, such as decisionsApiDecider({ apiKey })',
  }),
  maxCandidates: z.number().int().min(1).max(254).optional(),
  minProbability: z.number().min(0).max(1).optional(),
  timeoutMs: z.number().int().positive().optional(),
  cache: z
    .union([
      z.literal(false),
      z.object({ ttlMs: z.number().int().positive().optional(), maxEntries: z.number().int().positive().optional() }),
    ])
    .optional(),
}) satisfies z.ZodType<SkillDecisionOptions>;

/**
 * Skills HTTP options Zod schema.
 * Auth is configured at the top level and applies to all HTTP endpoints.
 */
export const skillsConfigOptionsSchema = z.object({
  enabled: z.boolean().optional().default(false),
  prefix: z.string().optional(),
  auth: skillsConfigAuthModeSchema.optional().default('inherit'),
  apiKeys: z.array(z.string().min(1)).optional(),
  jwt: skillsConfigJwtOptionsSchema.optional(),
  llmTxt: skillsConfigEndpointInputSchema.optional().default(true),
  llmFullTxt: skillsConfigEndpointInputSchema.optional().default(true),
  api: skillsConfigEndpointInputSchema.optional().default(true),
  mcpResources: z.boolean().optional().default(true),
  tool: z.boolean().optional().default(false),
  resourceAnnotations: z.enum(['full', 'no-priority', 'off']).optional().default('no-priority'),
  sep2640InInstructions: z.boolean().optional().default(false),
  cache: skillsConfigCacheOptionsSchema.optional(),
  audit: skillsConfigAuditOptionsSchema.optional(),
  injectInstructions: z.enum(['off', 'compact', 'append', 'prepend', 'replace']).optional().default('compact'),
  scoring: z.enum(['cosine', 'bm25']).optional(),
  decision: skillsConfigDecisionOptionsSchema.optional(),
  embeddings: z
    .object({
      modelName: z.string().min(1).optional(),
      cacheDir: z.string().min(1).optional(),
      useHNSW: z.boolean().optional(),
    })
    .optional(),
  failOnInvalidSkills: z.boolean().optional(),
  externalProvider: z
    .custom<ExternalSkillProviderBase>(isExternalSkillProvider, {
      message: `externalProvider must be an ExternalSkillProviderBase (${EXTERNAL_SKILL_PROVIDER_METHODS.join(', ')} functions)`,
    })
    .optional(),
} satisfies RawZodShape<SkillsConfigOptionsInterface>);

/**
 * Skills HTTP options type (with defaults applied).
 */
export type SkillsConfigOptions = z.infer<typeof skillsConfigOptionsSchema>;

/**
 * Skills HTTP options input type (for user configuration).
 * Uses explicit interface for better IDE autocomplete.
 */
export type SkillsConfigOptionsInput = SkillsConfigOptionsInterface;

/**
 * Skills HTTP endpoint config type (with defaults applied).
 */
export type SkillsConfigEndpointConfig = z.infer<typeof skillsConfigEndpointConfigSchema>;

/**
 * Skills HTTP endpoint config input type.
 */
export type SkillsConfigEndpointConfigInput = z.input<typeof skillsConfigEndpointConfigSchema>;

/**
 * Normalized endpoint configuration with auth from parent.
 * This is the result of normalizing an endpoint config with the parent's auth settings.
 */
export interface NormalizedEndpointConfig {
  enabled: boolean;
  path: string;
  auth: SkillsConfigAuthMode;
  apiKeys?: string[];
}

/**
 * Normalize endpoint configuration.
 * Converts boolean or config object to normalized config object.
 * Auth settings come from the parent skillsConfig, not per-endpoint.
 */
export function normalizeEndpointConfig(
  config: boolean | SkillsConfigEndpointConfig | undefined,
  defaultPath: string,
  parentAuth: SkillsConfigAuthMode,
  parentApiKeys?: string[],
): NormalizedEndpointConfig {
  if (config === undefined || config === true) {
    return {
      enabled: true,
      path: defaultPath,
      auth: parentAuth,
      apiKeys: parentApiKeys,
    };
  }
  if (config === false) {
    return {
      enabled: false,
      path: defaultPath,
      auth: parentAuth,
      apiKeys: parentApiKeys,
    };
  }
  return {
    enabled: config.enabled !== false,
    path: config.path ?? defaultPath,
    auth: parentAuth,
    apiKeys: parentApiKeys,
  };
}

/**
 * Normalize skills HTTP options.
 * Applies defaults and normalizes all endpoint configurations.
 * Auth is applied from the top level to all endpoints.
 */
export function normalizeSkillsConfigOptions(options: SkillsConfigOptionsInput | undefined): SkillsConfigOptions & {
  normalizedLlmTxt: NormalizedEndpointConfig;
  normalizedLlmFullTxt: NormalizedEndpointConfig;
  normalizedApi: NormalizedEndpointConfig;
} {
  const parsed = skillsConfigOptionsSchema.parse(options ?? {});
  const auth = parsed.auth ?? 'inherit';
  const apiKeys = parsed.apiKeys;

  // Normalize prefix: ensure leading slash, remove trailing slash
  let prefix = parsed.prefix ?? '';
  if (prefix) {
    if (!prefix.startsWith('/')) {
      prefix = '/' + prefix;
    }
    if (prefix.endsWith('/')) {
      prefix = prefix.slice(0, -1);
    }
  }

  return {
    ...parsed,
    normalizedLlmTxt: normalizeEndpointConfig(parsed.llmTxt, `${prefix}/llm.txt`, auth, apiKeys),
    normalizedLlmFullTxt: normalizeEndpointConfig(parsed.llmFullTxt, `${prefix}/llm_full.txt`, auth, apiKeys),
    normalizedApi: normalizeEndpointConfig(parsed.api, `${prefix}/skills`, auth, apiKeys),
  };
}
