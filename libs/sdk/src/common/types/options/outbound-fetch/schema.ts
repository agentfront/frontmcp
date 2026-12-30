// common/types/options/outbound-fetch/schema.ts
// Zod schema for outbound `this.fetch()` configuration

import { internalZ as z } from '@frontmcp/lazy-zod';
import { classifyIpAddress } from '@frontmcp/utils';

import type { RawZodShape } from '../../common.types';
import type { FetchEgressOptionsInterface, OutboundFetchOptionsInterface } from './interfaces';

const httpOriginSchema = z
  .string()
  .url()
  .refine((value) => /^https?:$/.test(new URL(value).protocol), { message: 'Origin must be an http(s) URL' })
  .transform((value) => new URL(value).origin);

/** Whether an entry is an IP address (IPv6 with or without brackets) or a CIDR range. */
export function isAddressRule(entry: string): boolean {
  const [address, prefix, ...others] = entry.replace(/^\[|\]$/g, '').split('/');
  const classified = classifyIpAddress(address);
  if (!classified || others.length > 0) return false;
  return prefix === undefined || (/^\d{1,3}$/.test(prefix) && Number(prefix) <= (classified.family === 4 ? 32 : 128));
}

/** Whether a text is a host name as the hostname of a URL spells it: no scheme, port, path or address. */
function isHostName(name: string): boolean {
  if (!/[a-z]/i.test(name) || /^\.|\*/.test(name)) return false;
  return URL.canParse(`http://${name}/`) && new URL(`http://${name}/`).hostname === name.toLowerCase();
}

const egressEntriesSchema = z
  .array(
    z
      .string()
      .trim()
      .refine((entry) => isAddressRule(entry) || isHostName(entry.replace(/^\*\./, '')), {
        error: ({ input }) =>
          `"${String(input)}" is not a host name, "*.<domain>", an IP address or a CIDR range. Write a host without scheme ` +
          'and port, and a range with a prefix length, such as "10.20.0.0/16".',
      }),
  )
  .optional()
  .default([]);

const fetchEgressOptionsSchema = z.object({
  allowPrivate: z.boolean().optional().default(false),
  allow: egressEntriesSchema,
  deny: egressEntriesSchema,
  strict: z.boolean().optional().default(false),
} satisfies RawZodShape<FetchEgressOptionsInterface>);

/**
 * Zod schema for OutboundFetchOptions.
 */
export const outboundFetchOptionsSchema = z.object({
  forwardCallerTokenTo: z.array(httpOriginSchema).optional().default([]),
  forwardCustomHeadersTo: z.array(httpOriginSchema).optional().default([]),
  autoInjectTracingHeaders: z.boolean().optional().default(true),
  requestTimeout: z.number().int().positive().optional().default(30000),
  egress: fetchEgressOptionsSchema.optional(),
} satisfies RawZodShape<OutboundFetchOptionsInterface>);

/**
 * Outbound fetch options type (with defaults applied).
 */
export type OutboundFetchOptions = z.infer<typeof outboundFetchOptionsSchema>;

/**
 * Outbound fetch options input type (for user configuration).
 */
export type OutboundFetchOptionsInput = z.input<typeof outboundFetchOptionsSchema>;
