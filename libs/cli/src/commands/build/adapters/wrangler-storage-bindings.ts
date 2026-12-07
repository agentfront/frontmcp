// Add the KV namespace and D1 database bindings of deployments[].storage to wrangler.toml, leaving every section the
// user wrote as it is.

import { readTables, stringValue, withoutTrailingLineBreaks } from './wrangler-durable-objects';

/** A KV namespace or D1 database binding the build writes. */
export interface StorageBinding {
  /** The array of tables it goes in: `kv_namespaces` or `d1_databases`. */
  section: 'kv_namespaces' | 'd1_databases';
  binding: string;
  /** The other keys of its table, in order; undefined values are left out. */
  fields: Array<[string, string | undefined]>;
}

/** wrangler.toml declares a storage binding in a form the build can't extend. */
export class WranglerStorageBindingError extends Error {
  constructor(section: string, binding: string) {
    super(
      `[--target cloudflare] cannot write the ${section} binding "${binding}" into wrangler.toml: it declares ` +
        `\`${section}\` as an inline value. Declare it yourself as [[${section}]] binding = "${binding}", or change ` +
        'deployments[].storage in frontmcp.config.',
    );
    this.name = 'WranglerStorageBindingError';
  }
}

/**
 * Add a table for each binding the file doesn't declare yet. A file that declares them all comes back unchanged, so
 * a rebuild changes nothing; a binding the user declared with other values is kept as the user wrote it.
 *
 * @throws WranglerStorageBindingError when the file declares the section as an inline array.
 */
export function addStorageBindings(content: string, wanted: StorageBinding[]): string {
  if (wanted.length === 0) return content;
  const { preambleKeys, tables } = readTables(content);
  const lineEnding = content.includes('\r\n') ? '\r\n' : '\n';
  const blocks: string[] = [];
  for (const entry of wanted) {
    if (preambleKeys.includes(entry.section)) throw new WranglerStorageBindingError(entry.section, entry.binding);
    const declared = tables.some(
      (table) =>
        table.arrayOfTables &&
        table.name === entry.section &&
        stringValue(table.values.get('binding')) === entry.binding,
    );
    if (declared) continue;
    const fields = entry.fields
      .filter((field): field is [string, string] => field[1] !== undefined)
      .map(([key, value]) => `${key} = ${JSON.stringify(value)}`);
    blocks.push([`[[${entry.section}]]`, `binding = "${entry.binding}"`, ...fields].join(lineEnding));
  }
  if (blocks.length === 0) return content;
  const body = withoutTrailingLineBreaks(content);
  const separator = body ? `${lineEnding}${lineEnding}` : '';
  return `${body}${separator}${blocks.join(`${lineEnding}${lineEnding}`)}${lineEnding}`;
}
