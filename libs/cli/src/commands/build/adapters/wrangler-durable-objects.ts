// file: libs/cli/src/commands/build/adapters/wrangler-durable-objects.ts
// Add the Durable Object bindings and migration a Worker entry exports, leaving
// every section the user wrote in wrangler.toml as it is.

import { countUnclosedBrackets, isComment, isSectionHeader, parseTomlStringArray } from './wrangler-toml';

/** What a header has besides its bare keys and dots: keys in quotes, and spaces that mean nothing. */
const QUOTED_KEY_OR_SPACES = /"([^"]*)"|'([^']*)'|\s+/g;
const BARE_KEY = /^[A-Za-z0-9_-]+$/;

const LINE_TERMINATORS = ['\n', '\r', '\u2028', '\u2029'];

/**
 * A `key = value` line in any table (dotted and quoted keys too): the key and the raw value.
 * The value starts at its first non-space character, so the spaces before it and the value never overlap.
 */
export const TABLE_ASSIGNMENT = /^\s*([A-Za-z0-9_.\-"']+)\s*=\s*((?:\S.*)?)$/;

/** `text` without its `#` comment: what `text.replace(/#.*$/, '')` gives, read once. */
export function withoutComment(text: string): string {
  // `.` stops at a line terminator, so the comment is the first `#` after the last one
  const lastBreak = Math.max(...LINE_TERMINATORS.map((terminator) => text.lastIndexOf(terminator)));
  const hash = text.indexOf('#', lastBreak + 1);
  return hash === -1 ? text : text.slice(0, hash);
}

/** `text` without its trailing line breaks: what `text.replace(/(\r?\n)+$/, '')` gives, read once. */
export function withoutTrailingLineBreaks(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === '\n') {
    end--;
    if (end > 0 && text[end - 1] === '\r') end--;
  }
  return text.slice(0, end);
}

/** A Durable Object class the entry exports, and the binding it is reached through. */
export interface DurableObjectClassBinding {
  binding: string;
  className: string;
}

/** wrangler.toml declares the binding in a way the build can't extend or that conflicts with it. */
export class WranglerBindingError extends Error {
  constructor(problem: string, wanted: DurableObjectClassBinding[]) {
    const declarations = wanted
      .map(({ binding, className }) => `[[durable_objects.bindings]] name = "${binding}", class_name = "${className}"`)
      .join('; ');
    super(
      `[--target cloudflare] cannot write the Durable Object binding into wrangler.toml: ${problem} ` +
        `Declare it yourself (${declarations}, with a [[migrations]] entry listing the class in new_sqlite_classes), ` +
        'or change deployments[].sessions in frontmcp.config.',
    );
    this.name = 'WranglerBindingError';
  }
}

export interface TomlTable {
  /** Header without brackets and needless quotes, e.g. `durable_objects.bindings`. */
  name: string;
  arrayOfTables: boolean;
  values: Map<string, string>;
}

function headerOf(line: string): { name: string; arrayOfTables: boolean } {
  const header = withoutComment(line.trim()).trim();
  const arrayOfTables = header.startsWith('[[');
  const name = header
    .replace(/^\[\[?/, '')
    .replace(/\]\]?$/, '')
    .replace(QUOTED_KEY_OR_SPACES, (found: string, inDouble?: string, inSingle?: string) => {
      const key = inDouble ?? inSingle;
      if (key === undefined) return '';
      // `["limits"]` names the same table as `[limits]`, and `["lim its"]` another one
      return BARE_KEY.test(key) ? key : found;
    });
  return { name, arrayOfTables };
}

/** Top-level keys of the preamble and every table, with their raw values (multi-line arrays joined). */
export function readTables(content: string): {
  preambleKeys: string[];
  preamble: TomlTable['values'];
  tables: TomlTable[];
} {
  const preamble: TomlTable['values'] = new Map();
  const tables: TomlTable[] = [];
  let current = preamble;
  let openKey: string | undefined;
  let openBrackets = 0;

  for (const line of content.split(/\r?\n/)) {
    if (openBrackets > 0) {
      openBrackets += countUnclosedBrackets(line);
      if (openKey) current.set(openKey, `${current.get(openKey)}\n${line}`);
      continue;
    }
    if (isSectionHeader(line)) {
      current = new Map();
      tables.push({ ...headerOf(line), values: current });
      continue;
    }
    if (isComment(line)) continue;
    const assignment = line.match(TABLE_ASSIGNMENT);
    if (!assignment) continue;
    const key = assignment[1].replace(/["']/g, '');
    current.set(key, assignment[2]);
    openKey = key;
    openBrackets = countUnclosedBrackets(assignment[2]);
  }
  return { preambleKeys: [...preamble.keys()], preamble, tables };
}

export function stringValue(raw: string | undefined): string | undefined {
  return raw === undefined ? undefined : parseTomlStringArray(raw)[0];
}

function nextMigrationTag(tags: Set<string>, migrationCount: number): string {
  let version = migrationCount + 1;
  while (tags.has(`v${version}`)) version++;
  return `v${version}`;
}

/**
 * Add a `[[durable_objects.bindings]]` table for each class whose binding is missing, and one
 * `[[migrations]]` entry for the classes no migration creates yet. Content that already declares
 * them comes back unchanged, so a rebuild changes nothing.
 *
 * @throws WranglerBindingError when the file declares the binding for another class, or declares
 *   Durable Objects or migrations in a form other than arrays of tables.
 */
export function addDurableObjectBindings(content: string, wanted: DurableObjectClassBinding[]): string {
  if (wanted.length === 0) return content;
  const { preambleKeys, tables } = readTables(content);

  const inlineDeclaration = preambleKeys.find((key) => key.startsWith('durable_objects') || key === 'migrations');
  if (inlineDeclaration) {
    throw new WranglerBindingError(`it declares \`${inlineDeclaration}\` as an inline value.`, wanted);
  }
  if (tables.some((table) => table.name === 'durable_objects' && !table.arrayOfTables)) {
    throw new WranglerBindingError('it declares a [durable_objects] table.', wanted);
  }

  const bindings = tables.filter((table) => table.arrayOfTables && table.name === 'durable_objects.bindings');
  const migrations = tables.filter((table) => table.arrayOfTables && table.name === 'migrations');
  const migratedClasses = new Set(
    migrations.flatMap((migration) => [
      ...parseTomlStringArray(migration.values.get('new_classes') ?? ''),
      ...parseTomlStringArray(migration.values.get('new_sqlite_classes') ?? ''),
    ]),
  );

  const missingBindings: DurableObjectClassBinding[] = [];
  for (const entry of wanted) {
    const declared = bindings.find((table) => stringValue(table.values.get('name')) === entry.binding);
    if (!declared) {
      missingBindings.push(entry);
      continue;
    }
    const declaredClass = stringValue(declared.values.get('class_name'));
    const scriptName = stringValue(declared.values.get('script_name'));
    if (declaredClass !== entry.className || scriptName !== undefined) {
      throw new WranglerBindingError(
        `binding "${entry.binding}" is already declared for class "${declaredClass}"` +
          `${scriptName !== undefined ? ` of script "${scriptName}"` : ''}, not this Worker's "${entry.className}".`,
        wanted,
      );
    }
  }
  const unmigratedClasses = wanted.map(({ className }) => className).filter((name) => !migratedClasses.has(name));

  const lineEnding = content.includes('\r\n') ? '\r\n' : '\n';
  const blocks = missingBindings.map(({ binding, className }) =>
    ['[[durable_objects.bindings]]', `name = "${binding}"`, `class_name = "${className}"`].join(lineEnding),
  );
  if (unmigratedClasses.length > 0) {
    const tags = new Set(migrations.map((migration) => stringValue(migration.values.get('tag')) ?? ''));
    blocks.push(
      [
        '[[migrations]]',
        `tag = "${nextMigrationTag(tags, migrations.length)}"`,
        `new_sqlite_classes = [${unmigratedClasses.map((name) => `"${name}"`).join(', ')}]`,
      ].join(lineEnding),
    );
  }
  if (blocks.length === 0) return content;

  const body = withoutTrailingLineBreaks(content);
  const separator = body ? `${lineEnding}${lineEnding}` : '';
  return `${body}${separator}${blocks.join(`${lineEnding}${lineEnding}`)}${lineEnding}`;
}
