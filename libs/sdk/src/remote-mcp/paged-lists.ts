import type { ProtocolClientModule } from '#protocol-client';

import { ListTotal, type ListLimits } from '../common/utils/list-all-pages.utils';

type SessionClient = InstanceType<ProtocolClientModule['Client']>;

/** What a page of each list holds its entries in. */
const ENTRIES_OF: ReadonlyMap<string, string> = new Map([
  ['tools/list', 'tools'],
  ['resources/list', 'resources'],
  ['resources/templates/list', 'resourceTemplates'],
  ['prompts/list', 'prompts'],
]);

/**
 * Has `client` refuse a list past `limits` as soon as the page that exceeds them has come. Called without a cursor, the
 * client follows all pages of a list itself, each request with the same options object: one object is one listing.
 */
export function limitLists(client: SessionClient, limits: ListLimits): void {
  const request = client.request.bind(client) as (...args: unknown[]) => Promise<unknown>;
  const totals = new WeakMap<object, ListTotal>();
  const counted = async (...args: unknown[]): Promise<unknown> => {
    const [{ method }, options] = [args[0] as { method: string }, args[args.length - 1]];
    const result = (await request(...args)) as Record<string, unknown>;
    const entries = ENTRIES_OF.get(method);
    if (entries === undefined) return result;
    const listing = args.length > 1 && typeof options === 'object' && options !== null ? options : {};
    const total = totals.get(listing) ?? new ListTotal(method, limits);
    totals.set(listing, total);
    total.add(result[entries] as unknown[] | undefined, result['nextCursor'] as string | undefined);
    return result;
  };
  client.request = counted as SessionClient['request'];
}
