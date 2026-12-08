/**
 * The file arguments of a call (MCP files extension, experimental): where the input schema marks them, whether they go
 * out of band, the root keywords that hide them, and what a log or a recording must not keep of them.
 */
import { FILE_INPUT_KEYWORD, FILES_EXTENSION_ID, type FileInputDescriptor } from '@frontmcp/protocol';

import { hasFileArguments, isObject, requiresDigest, type JsonObject } from './file-schema';

/** Root keywords that keep a client from finding a tool's file arguments. */
const ROOT_KEYWORDS_THAT_HIDE_FILES = ['allOf', 'anyOf', 'oneOf', 'patternProperties'];

/** Why a tool's input schema can't carry its file arguments: an error that refuses it, or warnings. */
export function fileArgumentProblemsOf(schema: unknown): { error?: string; warnings: string[] } {
  if (!isObject(schema) || !hasFileArguments(schema)) return { warnings: [] };
  if (FILE_INPUT_KEYWORD in schema) {
    return { error: `${FILE_INPUT_KEYWORD} marks the root of the input schema; mark a property instead`, warnings: [] };
  }
  const warnings = ROOT_KEYWORDS_THAT_HIDE_FILES.filter((keyword) => keyword in schema).map(
    (keyword) => `the input schema root has "${keyword}", which can keep clients from sending its files`,
  );
  return { warnings };
}

/** One file argument of a call: its value and the descriptor of the schema that marks it. */
export interface FileArgument {
  value: unknown;
  descriptor: FileInputDescriptor;
  requiresDigest: boolean;
  /** Where it is in the arguments, for messages: `file`, `files[1]`. */
  path: string;
}

const MAX_SCHEMA_DEPTH = 32;

/** The file arguments a call passes, found where the tool's input schema marks them. */
export function collectFileArguments(schema: unknown, args: unknown): FileArgument[] {
  const found: FileArgument[] = [];
  if (isObject(schema)) walk(schema, schema, args, '', found, 0);
  return found;
}

function resolveRef(root: JsonObject, node: JsonObject): JsonObject {
  const ref = node['$ref'];
  if (typeof ref !== 'string') return node;
  const match = /^#\/(\$defs|definitions)\/([^/]+)$/.exec(ref);
  const defs = match ? root[match[1]] : undefined;
  const target = match && isObject(defs) ? defs[match[2]] : undefined;
  return isObject(target) ? target : node;
}

function walk(root: JsonObject, raw: JsonObject, value: unknown, path: string, found: FileArgument[], depth: number) {
  if (depth > MAX_SCHEMA_DEPTH || value === undefined || value === null) return;
  const schema = resolveRef(root, raw);
  const descriptor = schema[FILE_INPUT_KEYWORD];
  if (descriptor !== undefined && isObject(value)) {
    found.push({
      value,
      descriptor: isObject(descriptor) ? (descriptor as FileInputDescriptor) : {},
      requiresDigest: requiresDigest(schema),
      path: path || '(root)',
    });
    return;
  }
  for (const keyword of ['anyOf', 'oneOf'] as const) {
    const branches = schema[keyword];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      if (!isObject(branch)) continue;
      const before = found.length;
      walk(root, branch, value, path, found, depth + 1);
      if (found.length > before) return;
    }
  }
  if (Array.isArray(value) && isObject(schema['items'])) {
    value.forEach((item, index) =>
      walk(root, schema['items'] as JsonObject, item, `${path}[${index}]`, found, depth + 1),
    );
    return;
  }
  const properties = schema['properties'];
  if (isObject(value) && isObject(properties)) {
    for (const [key, property] of Object.entries(properties)) {
      if (isObject(property) && Object.hasOwn(value, key)) {
        walk(root, property, value[key], path ? `${path}.${key}` : key, found, depth + 1);
      }
    }
  }
}

/** Whether a call passes a file whose bytes go out of band: a size above 0 and no inline `data`. */
export function passesOutOfBandFiles(schema: unknown, args: unknown): boolean {
  return collectFileArguments(schema, args).some(({ value }) => {
    const { size, data } = value as { size?: unknown; data?: unknown };
    return typeof size === 'number' && size > 0 && data === undefined;
  });
}

const REDACTED = '[REDACTED]';

/**
 * A copy of a call's arguments or result for a log or a recording: the inline `data` of every `FileInput` and the
 * targets under `_meta['io.modelcontextprotocol/files']` are redacted, as the extension requires.
 */
export function withFileTransfersRedacted(value: unknown, depth = 0): unknown {
  if (depth > MAX_SCHEMA_DEPTH * 2) return value;
  if (Array.isArray(value)) return value.map((item) => withFileTransfersRedacted(item, depth + 1));
  if (!isObject(value)) return value;
  const isFileInput = typeof value['id'] === 'string' && typeof value['mimeType'] === 'string' && 'data' in value;
  const copy: JsonObject = {};
  for (const [key, member] of Object.entries(value)) {
    copy[key] =
      key === FILES_EXTENSION_ID || (isFileInput && key === 'data')
        ? REDACTED
        : withFileTransfersRedacted(member, depth + 1);
  }
  return copy;
}
