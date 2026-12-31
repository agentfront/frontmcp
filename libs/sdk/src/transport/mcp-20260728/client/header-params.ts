/**
 * Client-side `x-mcp-header` handling — protocol 2026-07-28, SEP-2243.
 *
 * A conforming client mirrors annotated arguments of tools and events into `Mcp-Param-{Name}` headers. It must also
 * POLICE the annotations: the spec requires clients to REJECT definitions whose `x-mcp-header` values break the rules,
 * and to exclude just those from the list rather than failing the whole list.
 */
/** RFC 9110 field-name token characters. */
const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const HEADER_TYPES: readonly unknown[] = ['string', 'integer', 'boolean'];

/** Keywords whose subschemas describe no argument of a fixed place, so no annotation may be in them. */
const BRANCHES = [
  'items',
  'prefixItems',
  'contains',
  'additionalProperties',
  'unevaluatedProperties',
  'unevaluatedItems',
  'propertyNames',
  'oneOf',
  'anyOf',
  'allOf',
  'not',
  'if',
  'then',
  'else',
];
/** The same, for keywords that hold subschemas by name. */
const NAMED_BRANCHES = ['$defs', 'definitions', 'patternProperties', 'dependentSchemas'];

export interface HeaderParamValidation {
  valid: boolean;
  reason?: string;
}

/** One `x-mcp-header` as its author wrote it. */
interface HeaderAnnotation {
  name: unknown;
  type: unknown;
  /** The way to the argument through `properties` alone; null when there is none. */
  path: string[] | null;
}

/**
 * Validate every `x-mcp-header` annotation in the input schema of a tool or an event type.
 *
 * Checks the constraints the spec places on annotation NAMES (non-empty, token syntax, no control characters,
 * case-insensitively unique), on the annotated TYPES (string, integer or boolean; `number` is excluded because it
 * cannot round-trip exactly), and on their PLACE: reached from the root through `properties` only.
 */
export function validateHeaderParams(inputSchema: unknown): HeaderParamValidation {
  const seen = new Set<string>();

  for (const { name, type, path } of annotationsOf(inputSchema)) {
    if (typeof name !== 'string') return { valid: false, reason: 'x-mcp-header must be a string' };
    if (name.length === 0) return { valid: false, reason: 'x-mcp-header must not be empty' };
    if (!TOKEN_RE.test(name)) {
      return { valid: false, reason: `x-mcp-header "${name}" is not a valid HTTP field-name token` };
    }
    if (!path) {
      return { valid: false, reason: `x-mcp-header "${name}" is not on an argument reached through "properties" only` };
    }
    // Uniqueness is case-INSENSITIVE: HTTP field names are, so `Region` and
    // `region` would collide into one header.
    const normalized = name.toLowerCase();
    if (seen.has(normalized)) {
      return { valid: false, reason: `x-mcp-header "${name}" is declared more than once` };
    }
    seen.add(normalized);

    if (type === 'number') {
      return { valid: false, reason: `x-mcp-header "${name}" annotates a number, which is not permitted` };
    }
    if (!HEADER_TYPES.includes(type)) {
      const declared =
        typeof type === 'string' ? `a non-primitive type "${type}"` : 'an argument without a single type';
      return { valid: false, reason: `x-mcp-header "${name}" annotates ${declared}` };
    }
  }

  return { valid: true };
}

/** Every `x-mcp-header` annotation of a schema, also those where the spec allows none. */
function annotationsOf(inputSchema: unknown): HeaderAnnotation[] {
  const found: HeaderAnnotation[] = [];
  collectAnnotations(inputSchema, [], found);
  return found;
}

function collectAnnotations(schema: unknown, path: string[] | null, found: HeaderAnnotation[]): void {
  if (!schema || typeof schema !== 'object') return;
  const keywords = schema as Record<string, unknown>;

  if (Object.hasOwn(keywords, 'x-mcp-header')) {
    found.push({ name: keywords['x-mcp-header'], type: keywords['type'], path: path?.length ? path : null });
  }
  for (const [key, property] of Object.entries(keywords['properties'] ?? {})) {
    collectAnnotations(property, path && [...path, key], found);
  }
  for (const keyword of BRANCHES) {
    const branch = keywords[keyword];
    for (const subschema of Array.isArray(branch) ? branch : [branch]) collectAnnotations(subschema, null, found);
  }
  for (const keyword of NAMED_BRANCHES) {
    for (const subschema of Object.values(keywords[keyword] ?? {})) collectAnnotations(subschema, null, found);
  }
}

/**
 * Build the `Mcp-Param-*` headers for the arguments of a tool call or an event request.
 *
 * A header is emitted only when the annotated argument is actually present —
 * the spec pairs "value provided" with "client MUST include the header" and
 * "value absent/null" with "client MUST omit it".
 */
export function buildParamHeaders(
  inputSchema: unknown,
  args: unknown,
  encode: (value: string) => string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const { name, path } of annotationsOf(inputSchema)) {
    if (typeof name !== 'string' || !name || !path) continue;
    const value = readValueAtPath(args, path);
    // The header carries the casing the author declared (`Mcp-Param-Region`, matching the spec's example)
    if (isHeaderValue(value)) headers[`Mcp-Param-${name}`] = encode(String(value));
  }
  return headers;
}

/** Whether a value fits in a header: a number only when it is an integer that survives a JSON round trip. */
function isHeaderValue(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'boolean' || Number.isSafeInteger(value);
}

function readValueAtPath(args: unknown, path: string[]): unknown {
  let cursor: unknown = args;
  for (const segment of path) {
    if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, segment)) return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}
