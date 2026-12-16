import { internalZ as z } from '@frontmcp/lazy-zod';

import { jsonWebKeySetSchema } from '../../common/jwt.types';
import type { RawZodShape } from '../../common/zod-utils';
import { wagEntryProblems } from './wag.config';
import { WAG_SIGNING_ALGORITHMS } from './wag.constants';
import type { WagRegistryOptions, WagRegistryPolicy, WagRegistryScopesFor } from './wag.registry.types';
import type { WagGrantEntry, WagMatch, WagPolicy, WagRateLimit } from './wag.types';

const wagMatchSchema = z.object({
  claim: z.string(),
  value: z.string(),
} satisfies RawZodShape<WagMatch>);

/**
 * A request budget per window.
 * @experimental
 */
export const wagRateLimitSchema = z.object({
  maxRequests: z.number().int().positive(),
  windowMs: z.number().int().positive().optional(),
} satisfies RawZodShape<WagRateLimit>);

const wagPolicySchema = z.custom<WagPolicy>((value) => typeof value === 'function', {
  message: 'policy must be a function',
});

/**
 * One `profile: 'wag'` entry of `auth.assertionGrants.issuers`; its rules come from {@link wagEntryProblems}.
 * @experimental
 */
export const wagEntrySchema = z
  .object({
    profile: z.literal('wag'),
    id: z.string(),
    issuer: z.string(),
    jwks: jsonWebKeySetSchema.optional(),
    jwksUri: z.string().optional(),
    discovery: z.boolean().optional(),
    allowLoopback: z.boolean().optional(),
    algorithms: z.array(z.enum(WAG_SIGNING_ALGORITHMS)).optional(),
    match: wagMatchSchema.optional(),
    tenant: z.string().min(1).optional(),
    audTenants: z.record(z.string(), z.string()).optional(),
    scopes: z.array(z.string()).optional(),
    policy: wagPolicySchema.optional(),
    accessTokenTtlSeconds: z.number().optional(),
    maxAssertionLifetimeSeconds: z.number().optional(),
    resources: z.array(z.string()).min(1).optional(),
    apps: z.array(z.string().min(1)).optional(),
    rateLimit: wagRateLimitSchema.optional(),
    maxAgents: z.number().int().positive().optional(),
  } satisfies RawZodShape<Omit<WagGrantEntry, 'version'>>)
  .extend({
    subjectPrefix: z
      .never({ message: 'wag entries take no subjectPrefix: their subject is wag:<id>:<sub>' })
      .optional(),
  })
  .superRefine((entry, ctx) => {
    for (const problem of wagEntryProblems(entry)) {
      ctx.addIssue({ code: 'custom', message: `wag entry '${entry.id}': ${problem}` });
    }
  });

/**
 * The longest `registry.maxStalenessSeconds`: a disabled entry stops issued tokens within it.
 * @experimental
 */
export const WAG_REGISTRY_MAX_STALENESS_SECONDS = 300;

/**
 * `auth.assertionGrants.registry`; `admins` is checked against the server's authorities engine at startup.
 * @experimental
 */
export const wagRegistryOptionsSchema = z.object({
  maxStalenessSeconds: z.number().int().min(0).max(WAG_REGISTRY_MAX_STALENESS_SECONDS).optional(),
  admins: z.custom<WagRegistryOptions['admins']>(
    (value) => typeof value === 'string' || Array.isArray(value) || (typeof value === 'object' && value !== null),
    { message: 'auth.assertionGrants.registry.admins must be an authorities rule' },
  ),
  policy: z
    .custom<WagRegistryPolicy>((value) => typeof value === 'function', {
      message: 'registry.policy must be a function',
    })
    .optional(),
  scopesFor: z
    .custom<WagRegistryScopesFor>((value) => typeof value === 'function', {
      message: 'registry.scopesFor must be a function',
    })
    .optional(),
  previousSecrets: z.array(z.string().min(1)).optional(),
} satisfies RawZodShape<WagRegistryOptions>);
