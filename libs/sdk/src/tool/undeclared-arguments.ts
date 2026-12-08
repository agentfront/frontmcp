// file: libs/sdk/src/tool/undeclared-arguments.ts
import { hasTransform } from '@frontmcp/lazy-zod';

/** A key path as its segments, `[]` standing for the items of an array, so a key named `a.b` stays one segment. */
export type ArgumentKeyPath = readonly string[];

/**
 * The argument key paths parsing dropped, sorted and unique. A value parsing replaced with one of another kind (a
 * transform to a string, say) dropped no key; below a field with a transform none are compared.
 */
export function findUndeclaredArguments(
  shape: Readonly<Record<string, unknown>>,
  sent: unknown,
  parsed: unknown,
): ArgumentKeyPath[] {
  const dropped = new Map<string, ArgumentKeyPath>();
  const walk = (source: unknown, target: unknown, path: ArgumentKeyPath): void => {
    if (source === target) return;
    if (Array.isArray(source)) {
      if (Array.isArray(target)) source.forEach((item, index) => walk(item, target[index], [...path, '[]']));
      return;
    }
    if (!isPlainRecord(source) || !isPlainRecord(target)) return;
    const targetRecord = target;
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined) continue;
      const keyPath = [...path, key];
      if (!Object.prototype.hasOwnProperty.call(targetRecord, key)) dropped.set(JSON.stringify(keyPath), keyPath);
      else if (path.length > 0 || !hasTransform(shape[key])) walk(value, targetRecord[key], keyPath);
    }
  };
  walk(sent, parsed, []);
  return [...dropped.values()].sort((left, right) => formatKeyPath(left).localeCompare(formatKeyPath(right)));
}

/**
 * Whether a JSON Schema declares `keyPath`: an object it allows at the parent path lists the key in `properties`, or
 * takes keys it does not list. A path the schema does not resolve to an object counts as declared.
 */
export function jsonSchemaDeclaresKeyPath(
  schema: Readonly<Record<string, unknown>>,
  keyPath: ArgumentKeyPath,
): boolean {
  const definitions = { ...asRecord(schema['definitions']), ...asRecord(schema['$defs']) };
  let level = jsonSchemaBranches(schema, definitions);
  for (const segment of keyPath.slice(0, -1)) {
    const next = level.flatMap((node) =>
      jsonSchemaBranches(segment === '[]' ? node['items'] : asRecord(node['properties'])[segment], definitions),
    );
    level = [...new Set(next)];
  }
  const key = keyPath[keyPath.length - 1];
  const objects = level.filter((node) => node['type'] === 'object' || node['properties'] !== undefined);
  return (
    objects.length === 0 ||
    objects.some(
      (node) =>
        Object.prototype.hasOwnProperty.call(asRecord(node['properties']), key) ||
        node['patternProperties'] !== undefined ||
        node['additionalProperties'] === true ||
        isPlainRecord(node['additionalProperties']),
    )
  );
}

type JsonSchemaNode = Record<string, unknown>;

/** What a JSON Schema node can be: itself, its local `$ref` target, and each member of its `anyOf` / `oneOf` / `allOf`. */
function jsonSchemaBranches(
  node: unknown,
  definitions: Record<string, unknown>,
  followed: ReadonlySet<string> = new Set(),
): JsonSchemaNode[] {
  if (!isPlainRecord(node)) return [];
  const ref = node['$ref'];
  const target =
    typeof ref === 'string' && !followed.has(ref) ? definitions[ref.slice(ref.lastIndexOf('/') + 1)] : undefined;
  const nextFollowed = typeof ref === 'string' ? new Set([...followed, ref]) : followed;
  const members = ['anyOf', 'oneOf', 'allOf'].flatMap((keyword) =>
    Array.isArray(node[keyword]) ? (node[keyword] as unknown[]) : [],
  );
  return [
    node,
    ...jsonSchemaBranches(target, definitions, nextFollowed),
    ...members.flatMap((member) => jsonSchemaBranches(member, definitions, nextFollowed)),
  ];
}

function asRecord(value: unknown): Record<string, unknown> {
  return isPlainRecord(value) ? value : {};
}

/** The keys declared below `parentPath`: those of every object the schema allows there, `[]` standing for array items. */
export function declaredKeysAt(shape: Readonly<Record<string, unknown>>, parentPath: ArgumentKeyPath): string[] {
  let level: SchemaDefinition[] = [{ type: 'object', shape }];
  for (const segment of parentPath) {
    const next = level.flatMap((definition) => {
      if (segment === '[]') return definition['type'] === 'array' ? definitionsOf(definition['element']) : [];
      const fields = definition['type'] === 'object' ? (definition['shape'] as Record<string, unknown>) : {};
      return Object.prototype.hasOwnProperty.call(fields, segment) ? definitionsOf(fields[segment]) : [];
    });
    // Each definition once: two options whose field holds the same schema would otherwise double it at each segment.
    level = [...new Set(next)];
  }
  const keys = level.flatMap((definition) =>
    definition['type'] === 'object' ? Object.keys(definition['shape'] as Record<string, unknown>) : [],
  );
  return [...new Set(keys)];
}

type SchemaDefinition = Record<string, unknown>;

const WRAPPER_TYPES = new Set(['optional', 'nullable', 'default', 'prefault', 'nonoptional', 'readonly', 'catch']);

/** What `schema` can be below its wrappers (optional, default, ...): each union option, both sides of an intersection. */
function definitionsOf(schema: unknown, seen = new Set<object>()): SchemaDefinition[] {
  const definition = (schema as { _zod?: { def?: SchemaDefinition } } | null | undefined)?._zod?.def;
  if (!definition || seen.has(definition)) return [];
  seen.add(definition);
  const type = definition['type'];
  if (typeof type === 'string' && WRAPPER_TYPES.has(type)) return definitionsOf(definition['innerType'], seen);
  if (type === 'lazy') {
    // The schema zod keeps for it, so each time it is expanded it gives the same definitions to deduplicate.
    const inner = (schema as { _zod: { innerType?: unknown } })._zod.innerType;
    return definitionsOf(inner ?? (definition['getter'] as () => unknown)(), seen);
  }
  if (type === 'union') return (definition['options'] as unknown[]).flatMap((option) => definitionsOf(option, seen));
  if (type === 'intersection') {
    return [definition['left'], definition['right']].flatMap((side) => definitionsOf(side, seen));
  }
  return [definition];
}

/** How long a key path a message shows whole; a longer one is cut to this many characters. */
export const MAX_SHOWN_KEY_LENGTH = 64;

/** `text` cut to {@link MAX_SHOWN_KEY_LENGTH} characters, copied so it keeps none of a longer key in memory. */
export function shortenedKeyPath(text: string): string {
  if (text.length <= MAX_SHOWN_KEY_LENGTH) return text;
  return `${text.slice(0, MAX_SHOWN_KEY_LENGTH).split('').join('')}…`;
}

/** A key path as people read it: `filter.owner`, `lines[].margin`. */
export function formatKeyPath(keyPath: ArgumentKeyPath): string {
  return keyPath.reduce(
    (text, segment) => (segment === '[]' ? `${text}[]` : text ? `${text}.${segment}` : segment),
    '',
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
