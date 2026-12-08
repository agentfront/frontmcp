/**
 * The JSON Schema side of file arguments (MCP files extension, `io.modelcontextprotocol/files`, experimental): the exact
 * `FileInput` shape a client recognizes, and the walk that finds the file arguments of a call.
 */
import { FILE_INPUT_KEYWORD, type FileInputDescriptor } from '@frontmcp/protocol';

/** Options of a file argument: its `x-mcp-file` descriptor, and whether the client must send a SHA-256 digest. */
export interface FileInputOptions extends FileInputDescriptor {
  /** `'required'` lists `digest` as required, so FrontMCP verifies every file against it. */
  digest?: 'required' | 'optional';
  /** The argument's description, shown to the user and the model. */
  description?: string;
}

export const MAX_FILE_ID_LENGTH = 128;

export function descriptorOf(options: FileInputOptions): FileInputDescriptor {
  const descriptor: FileInputDescriptor = {};
  if (options.accept !== undefined) descriptor.accept = [...options.accept];
  if (options.maxSize !== undefined) descriptor.maxSize = options.maxSize;
  return descriptor;
}

export function assertFileInputOptions(options: FileInputOptions): void {
  const { maxSize, accept } = options;
  if (maxSize !== undefined && (!Number.isSafeInteger(maxSize) || maxSize < 0)) {
    throw new TypeError(`fileInput: maxSize must be a non-negative integer, got ${String(maxSize)}`);
  }
  if (accept?.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
    throw new TypeError('fileInput: accept takes media types or dot-prefixed extensions');
  }
}

/** The exact JSON Schema of a file argument, for a tool that declares `inputJsonSchema` or a Standard Schema. */
export function fileInputJsonSchema(options: FileInputOptions = {}): Record<string, unknown> {
  assertFileInputOptions(options);
  return canonicalFileSchema(descriptorOf(options), options.digest === 'required', options.description);
}

function canonicalFileSchema(
  descriptor: unknown,
  requiresDigest: boolean,
  description?: unknown,
): Record<string, unknown> {
  return {
    type: 'object',
    ...(typeof description === 'string' && { description }),
    [FILE_INPUT_KEYWORD]: descriptor,
    properties: {
      id: { type: 'string', minLength: 1, maxLength: MAX_FILE_ID_LENGTH },
      name: { type: 'string' },
      mimeType: { type: 'string' },
      size: { type: 'integer', minimum: 0 },
      digest: {
        type: 'object',
        properties: { algorithm: { const: 'sha-256' }, value: { type: 'string' } },
        required: ['algorithm', 'value'],
      },
      data: { type: 'string' },
    },
    required: requiresDigest ? ['id', 'mimeType', 'size', 'digest'] : ['id', 'mimeType', 'size'],
  };
}

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function requiresDigest(schema: JsonObject): boolean {
  return Array.isArray(schema['required']) && schema['required'].includes('digest');
}

/** Whether a JSON Schema marks a file argument anywhere. */
export function hasFileArguments(schema: unknown): boolean {
  if (Array.isArray(schema)) return schema.some(hasFileArguments);
  if (!isObject(schema)) return false;
  if (FILE_INPUT_KEYWORD in schema) return true;
  return Object.values(schema).some(hasFileArguments);
}

/**
 * The schema with every `x-mcp-file` object replaced by the exact `FileInput` shape the extension lists, so a client
 * recognizes it: a converter's extra keywords (a safe-integer `maximum`, `additionalProperties`) are dropped.
 */
export function withCanonicalFileSchemas<T>(schema: T): T {
  if (!hasFileArguments(schema)) return schema;
  return rewrite(schema) as T;
}

function rewrite(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(rewrite);
  if (!isObject(node)) return node;
  if (FILE_INPUT_KEYWORD in node) {
    return canonicalFileSchema(node[FILE_INPUT_KEYWORD], requiresDigest(node), node['description']);
  }
  const copy: JsonObject = {};
  for (const [key, value] of Object.entries(node)) copy[key] = rewrite(value);
  return copy;
}
