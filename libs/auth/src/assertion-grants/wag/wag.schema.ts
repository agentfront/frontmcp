import { internalZ as z } from '@frontmcp/lazy-zod';

import { jsonWebKeySetSchema } from '../../common/jwt.types';
import type { RawZodShape } from '../../common/zod-utils';
import { duplicateWagEntryId, wagEntryOverlap, wagEntryProblems, type WagOverlapCandidate } from './wag.config';
import { WAG_SIGNING_ALGORITHMS } from './wag.constants';
import type { WagEntryOptions, WagMatch, WagPolicy } from './wag.types';

const wagMatchSchema = z.object({
  claim: z.string(),
  value: z.string(),
} satisfies RawZodShape<WagMatch>);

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
  } satisfies RawZodShape<WagEntryOptions>)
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
 * Why assertion-grant entries cannot load together under the `wag` rules: a repeated `id`, or an overlap.
 * @experimental
 */
export function wagEntriesProblem(entries: readonly WagOverlapCandidate[]): string | undefined {
  return duplicateWagEntryId(entries) ?? wagEntryOverlap(entries);
}
