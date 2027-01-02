import { ListTooLongError } from '../../../errors';
import { listAllOwnPages, listAllPages } from '../list-all-pages.utils';

const ENTRY = { name: 'lookup' };

/** `pages` pages of `size` entries each, and how many were asked for. */
function paged(pages: number, size: number, cursor = (page: number) => `page-${page}`) {
  const fetchPage = jest.fn(async (_cursor: string | undefined) => {
    const page = fetchPage.mock.calls.length;
    return { items: Array.from({ length: size }, () => ENTRY), nextCursor: page < pages ? cursor(page) : undefined };
  });
  return fetchPage;
}

const listed = (fetchPage: ReturnType<typeof paged>, limits?: { maxEntries: number; maxBytes: number }) =>
  listAllPages('tools/list', fetchPage, undefined, limits);

describe('listAllPages', () => {
  it('keeps a list of exactly maxEntries, and stops at the page that exceeds it', async () => {
    await expect(listed(paged(3, 10), { maxEntries: 30, maxBytes: Infinity })).resolves.toHaveLength(30);

    const longer = paged(9, 10);
    await expect(listed(longer, { maxEntries: 29, maxBytes: Infinity })).rejects.toMatchObject({
      code: 'LIST_TOO_LONG',
      limit: 'maxEntries',
      max: 29,
    });
    expect(longer).toHaveBeenCalledTimes(3);
  });

  it('counts the bytes of the entries and of the cursors', async () => {
    const limits = { maxEntries: Infinity, maxBytes: 1_000 };
    await expect(listed(paged(3, 10), limits)).resolves.toHaveLength(30);
    await expect(listed(paged(9, 10), limits)).rejects.toThrow(ListTooLongError);
    await expect(
      listed(
        paged(3, 0, (page) => `${page}`.padEnd(600, 'c')),
        limits,
      ),
    ).rejects.toThrow(/1000 bytes/);
    await expect(
      listed(
        paged(3, 0, (page) => `${page}`.padEnd(200, '\u754c')),
        limits,
      ),
    ).rejects.toThrow(/1000 bytes/);
  });

  it('has limits by default, and none for the lists of the own server', async () => {
    await expect(listed(paged(2, 6_000))).rejects.toThrow(/10000 entries/);
    await expect(listAllOwnPages('tools/list', paged(2, 6_000))).resolves.toHaveLength(12_000);
  });

  it('names a repeated cursor, shortened', async () => {
    const stuck = async () => ({ items: [], nextCursor: 'c'.repeat(5_000) });
    await expect(listAllPages('tools/list', stuck)).rejects.toThrow(/^tools\/list returned the cursor "c{100}" twice$/);
  });
});
