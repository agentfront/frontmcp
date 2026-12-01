import { z } from '@frontmcp/lazy-zod';

import { frontMcpMetadataSchema, type FrontMcpConfigInput, type FrontMcpConfigType } from '../common';

/** The keys a config that leaves them out still parses to a value or an error: required, or with a default. */
export const ALWAYS_PARSED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'info',
  'apps',
  'providers',
  'tools',
  'resources',
  'skills',
  'plugins',
  'adapters',
  'serve',
  'transport',
  'splitByApp',
]);

/**
 * What `frontMcpMetadataSchema.parse(input)` returns, from the schemas of the keys `input` sets and of
 * {@link ALWAYS_PARSED_CONFIG_KEYS} alone: a server created in process builds no schema for an option it leaves out.
 */
export function parseSetConfigKeys(input: FrontMcpConfigInput): FrontMcpConfigType {
  const setValues = input as Record<string, unknown>;
  const [multiAppSchema, splitByAppSchema] = frontMcpMetadataSchema.in.options;
  const parsedKeys = Object.fromEntries(
    Object.keys(multiAppSchema.shape)
      .filter((key) => ALWAYS_PARSED_CONFIG_KEYS.has(key) || setValues[key] !== undefined)
      .map((key) => [key, true]),
  ) as Partial<Record<keyof typeof multiAppSchema.shape, true>>;
  const setKeysSchema = z
    .union([multiAppSchema.pick(parsedKeys), splitByAppSchema.pick(parsedKeys)])
    .pipe(frontMcpMetadataSchema.out);
  return setKeysSchema.parse(input) as FrontMcpConfigType;
}
