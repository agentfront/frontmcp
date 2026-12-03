// file: libs/cli/src/commands/build/adapters/wrangler-durable-objects.ts
// Add the Durable Object bindings and migration a Worker entry exports, leaving
// every section the user wrote in wrangler.toml as it is.

import { countUnclosedBrackets, isComment, isSectionHeader, parseTomlStringArray } from './wrangler-toml';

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

interface TomlTable {
  /** Header without brackets, e.g. `durable_objects.bindings`. */
  name: string;
  arrayOfTables: boolean;
  values: Map<string, string>;
}

function headerOf(line: string): { name: string; arrayOfTables: boolean } {
  const header = line.trim().replace(/#.*$/, '').trim();
  const arrayOfTables = header.startsWith('[[');
  const name = header.replace(/^\[\[?/, '').replace(/\]\]?$/, '').replace(/\s+/g, '');
  return { name, arrayOfTables };
}

/** Top-level keys of the preamble and every table, with their raw values (multi-line arrays joined). */
function readTables(content: string): { preambleKeys: string[]; tables: TomlTable[] } {
  const preambleKeys: string[] = [];
  const tables: TomlTable[] = [];
  let current: TomlTable | undefined;
  let openKey: string | undefined;
  let openBrackets = 0;

  for (const line of content.split(/\r?\n/)) {
    if (openBrackets > 0) {
      openBrackets += countUnclosedBrackets(line);
      if (current && openKey) current.values.set(openKey, `${current.values.get(openKey)}\n${line}`);
      continue;
    }
    if (isSectionHeader(line)) {
      current = { ...headerOf(line), values: new Map() };
      tables.push(current);
      continue;
    }
    if (isComment(line)) continue;
    const assignment = line.match(/^\s*([A-Za-z0-9_.\-"']+)\s*=\s*(.*)$/);
    if (!assignment) continue;
    const key = assignment[1].replace(/["']/g, '');
    if (current) current.values.set(key, assignment[2]);
    else preambleKeys.push(key);
    openKey = key;
    openBrackets = countUnclosedBrackets(assignment[2]);
  }
  return { preambleKeys, tables };
}

function stringValue(raw: string | undefined): string | undefined {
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

  const body = content.replace(/(\r?\n)+$/, '');
  const separator = body ? `${lineEnding}${lineEnding}` : '';
  return `${body}${separator}${blocks.join(`${lineEnding}${lineEnding}`)}${lineEnding}`;
}
