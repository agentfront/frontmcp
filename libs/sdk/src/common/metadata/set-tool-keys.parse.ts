import { parseShapes } from './parse-shapes';
import { setKeysParser } from './set-keys.parse';
import { frontMcpToolMetadataSchema } from './tool.metadata';

/** The keys of a tool's metadata that parse to a value or an error when the tool leaves them out. */
export const ALWAYS_PARSED_TOOL_KEYS: ReadonlySet<string> = new Set(['name', 'inputSchema', 'hideFromDiscovery']);

const safeParseSetToolKeys = setKeysParser(
  () => parseShapes.tool as NonNullable<typeof parseShapes.tool>,
  ALWAYS_PARSED_TOOL_KEYS,
  () => frontMcpToolMetadataSchema,
);

/** What `frontMcpToolMetadataSchema.parse(input)` returns, building only the keys `input` sets. */
export function parseSetToolKeys(input: unknown): ReturnType<typeof frontMcpToolMetadataSchema.parse> {
  const parsed = safeParseSetToolKeys(input);
  if (!parsed.success) throw parsed.error;
  return parsed.data as ReturnType<typeof frontMcpToolMetadataSchema.parse>;
}
