import { authOptionsSchemaOfMode } from '@frontmcp/auth/schemas';
import { internalZ as z } from '@frontmcp/lazy-zod';

import { frontMcpLocalAppMetadataSchema } from './app.metadata';
import { frontMcpMetadataSchema, type FrontMcpConfigType } from './front-mcp.metadata';
import { parseShapes } from './parse-shapes';
import { ONCE, picked, setKeysParser, type Shape } from './set-keys.parse';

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

const configShapes = () => parseShapes.config as NonNullable<typeof parseShapes.config>;
let configKeys: readonly string[] | undefined;
const schemasBySetKeys = new Map<string, ReturnType<typeof buildSetKeysSchema>>();

function buildSetKeysSchema(keys: readonly string[], authMode: unknown) {
  const modeSchema = authOptionsSchemaOfMode(authMode);
  const withAuth = (shape: Shape): Shape =>
    modeSchema && 'auth' in shape ? { ...shape, auth: modeSchema.optional() } : shape;
  const { base, multiApp, splitByApp, transform } = configShapes();
  return z
    .union([
      z.object(withAuth(picked({ ...base, ...multiApp }, keys)) as typeof multiApp),
      z.object(withAuth(picked({ ...base, ...splitByApp }, keys)) as typeof splitByApp),
    ])
    .transform(transform as (value: unknown) => unknown);
}

function setKeysSchemaOf(input: object) {
  const values = input as Record<string, unknown>;
  configKeys ??= Object.keys({ ...configShapes().base, ...configShapes().multiApp });
  const keys = configKeys.filter((key) => ALWAYS_PARSED_CONFIG_KEYS.has(key) || values[key] !== undefined);
  const authMode = (values['auth'] as { mode?: unknown } | undefined)?.mode;
  const cacheKey = `${keys.join(',')}|${typeof authMode === 'string' ? authMode : ''}`;
  let schema = schemasBySetKeys.get(cacheKey);
  if (!schema) {
    schema = buildSetKeysSchema(keys, authMode);
    schemasBySetKeys.set(cacheKey, schema);
  }
  return schema;
}

/**
 * What `frontMcpMetadataSchema.safeParse(input)` returns. It builds the schemas of the options `input` sets, the keys
 * of {@link ALWAYS_PARSED_CONFIG_KEYS} and, for `auth`, its mode's schema alone (#948). A config it refuses is parsed
 * again with `frontMcpMetadataSchema`, so the error is that schema's.
 */
export function safeParseSetConfigKeys(input: unknown): ReturnType<typeof frontMcpMetadataSchema.safeParse> {
  if (typeof input !== 'object' || input === null) return frontMcpMetadataSchema.safeParse(input, ONCE);
  const parsed = setKeysSchemaOf(input).safeParse(input, ONCE);
  return parsed.success
    ? (parsed as ReturnType<typeof frontMcpMetadataSchema.safeParse>)
    : frontMcpMetadataSchema.safeParse(input, ONCE);
}

/** What `frontMcpMetadataSchema.parse(input)` returns, building only the schemas of the options `input` sets. */
export function parseSetConfigKeys(input: unknown): FrontMcpConfigType {
  const parsed = safeParseSetConfigKeys(input);
  if (!parsed.success) throw parsed.error;
  return parsed.data as FrontMcpConfigType;
}

/** The keys of an app's metadata that parse to a value or an error when the app leaves them out. */
export const ALWAYS_PARSED_APP_KEYS: ReadonlySet<string> = new Set([
  'name',
  'providers',
  'authProviders',
  'standalone',
]);

/** What `frontMcpLocalAppMetadataSchema.safeParse(input)` returns, building only the keys `input` sets. */
export const safeParseSetAppKeys = setKeysParser(
  () => parseShapes.app as NonNullable<typeof parseShapes.app>,
  ALWAYS_PARSED_APP_KEYS,
  () => frontMcpLocalAppMetadataSchema,
);
