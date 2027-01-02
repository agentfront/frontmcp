/**
 * Follow MCP list pagination (`cursor` / `nextCursor`) to the end.
 *
 * A FrontMCP server pages `tools/list`, `resources/list`,
 * `resources/templates/list` and `prompts/list` (40 items per page by default),
 * so a client that reads only the first response silently misses the rest.
 */
import { InternalMcpError, ListTooLongError } from '../../errors/mcp.error';

/** Most pages one listing follows before giving up on a server that never stops paging. */
export const MAX_LIST_PAGES = 1000;

/** What one listing keeps, over all its pages. */
export interface ListLimits {
  maxEntries: number;
  /** The bytes of the entries as JSON, and of the cursors. */
  maxBytes: number;
}

/** What one list of another server keeps, unless it is given other limits. */
export const DEFAULT_LIST_LIMITS: Readonly<ListLimits> = { maxEntries: 10_000, maxBytes: 16 * 1024 * 1024 };

const textEncoder = new TextEncoder();

/** Counts what one listing holds so far, and throws a {@link ListTooLongError} once that is more than `limits`. */
export class ListTotal {
  private entries = 0;
  private bytes = 0;

  constructor(
    private readonly method: string,
    private readonly limits: ListLimits,
  ) {}

  add(items: readonly unknown[] = [], cursor = ''): void {
    const { maxEntries, maxBytes } = this.limits;
    this.entries += items.length;
    if (this.entries > maxEntries) throw new ListTooLongError(this.method, 'maxEntries', maxEntries);
    if (maxBytes === Infinity) return;
    this.bytes += textEncoder.encode(JSON.stringify(items)).byteLength + textEncoder.encode(cursor).byteLength;
    if (this.bytes > maxBytes) throw new ListTooLongError(this.method, 'maxBytes', maxBytes);
  }
}

/** How much of a cursor an error names. */
const SHOWN_CURSOR_CHARACTERS = 100;

/**
 * Fetch pages until one comes back without a `nextCursor`, concatenating their items.
 *
 * Throws when the server hands back a cursor it already returned (its
 * pagination does not advance) or pages past {@link MAX_LIST_PAGES}, and a
 * {@link ListTooLongError} once its pages hold more than `limits`.
 *
 * @param method - The list method, for error messages (e.g. `'tools/list'`)
 * @param fetchPage - Fetches one page; `cursor` is `undefined` for the first
 * @param fail - Builds the error thrown for a stalled listing (default {@link InternalMcpError})
 * @param limits - What the listing keeps (default {@link DEFAULT_LIST_LIMITS})
 */
export async function listAllPages<TItem>(
  method: string,
  fetchPage: (cursor: string | undefined) => Promise<{ items: TItem[] | undefined; nextCursor?: string }>,
  fail: (message: string) => Error = (message) => new InternalMcpError(message, 'LIST_PAGINATION_STALLED'),
  limits: ListLimits = DEFAULT_LIST_LIMITS,
): Promise<TItem[]> {
  const items: TItem[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  const total = new ListTotal(method, limits);

  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const result = await fetchPage(cursor);
    const next = result.nextCursor;
    total.add(result.items, next);
    for (const item of result.items ?? []) items.push(item);

    if (!next) return items;
    if (seenCursors.has(next)) {
      throw fail(`${method} returned the cursor "${next.slice(0, SHOWN_CURSOR_CHARACTERS)}" twice`);
    }
    seenCursors.add(next);
    cursor = next;
  }

  throw fail(`${method} did not finish within ${MAX_LIST_PAGES} pages`);
}

/** {@link listAllPages} for the server in this process, whose lists are as long as its developer made them. */
export function listAllOwnPages<TItem>(
  method: string,
  fetchPage: (cursor: string | undefined) => Promise<{ items: TItem[] | undefined; nextCursor?: string }>,
): Promise<TItem[]> {
  return listAllPages(method, fetchPage, undefined, { maxEntries: Infinity, maxBytes: Infinity });
}
