import type { IdJagGrantEntry } from '../../assertion-grants/assertion-grants.types';
import { AnsweredEntries } from '../id-jag.answered';

const kept = (name: string, subjectPrefix: string, fields: Partial<IdJagGrantEntry> = {}) => ({
  entry: { profile: 'id-jag' as const, issuer: `https://${name}.example`, subjectPrefix, ...fields },
});

function entriesOf(...found: Array<ReturnType<typeof kept>>) {
  const entries = new AnsweredEntries<ReturnType<typeof kept>>(4);
  found.forEach((each) => entries.keep(each));
  /** The names of the entries that may be in the way of one with this prefix. */
  const near = (subjectPrefix: string, fields?: Partial<IdJagGrantEntry>) =>
    entries.near(kept('new', subjectPrefix, fields).entry).map(({ entry }) => new URL(entry.issuer).hostname[0]);
  return { entries, near };
}

describe('AnsweredEntries', () => {
  it('finds the entries whose prefix starts with that of another one, or the other way round', () => {
    const { near } = entriesOf(kept('c', 'crm:c:'), kept('a', 'crm:a:'), kept('z', 'zeta:'), kept('b', 'crm:b:'));
    expect(near('crm:')).toEqual(['a', 'b', 'c']);
    expect(near('crm:b:')).toEqual(expect.arrayContaining(['b']));
    expect(near('crm:b:team:')).toEqual(['b']);
    expect(near('zeta:x')).toEqual(['z']);
    expect(near('alpha:')).toEqual([]);
  });

  it('finds the entries that share a tenant, however the entry names it', () => {
    const { near } = entriesOf(
      kept('a', 'a:', { tenant: 'one' }),
      kept('b', 'b:', { audTenants: { org: 'two' } }),
      kept('c', 'c:', { tenants: ['one', 'three'] }),
    );
    expect(near('0', { tenant: 'one' })).toEqual(['a', 'c']);
    expect(near('0', { tenants: ['two', 'three'] })).toEqual(['b', 'c']);
    expect(near('0', { tenant: 'four' })).toEqual([]);
  });

  it('finds the entry with the same id, until it has another one or is gone', () => {
    const { entries, near } = entriesOf(
      kept('a', 'a:', { id: 'crm' }),
      kept('b', 'b:'),
      kept('c', 'c:', { id: 'erp' }),
    );
    expect(near('0', { id: 'crm' })).toEqual(['a']);
    expect(near('0', { id: 'other' })).toEqual([]);
    expect(near('0')).toEqual([]);

    entries.keep(kept('a', 'a:', { id: 'crm-2' }));
    entries.delete('https://c.example');
    expect(near('0', { id: 'crm' })).toEqual([]);
    expect(near('0', { id: 'crm-2' })).toEqual(['a']);
    expect(near('0', { id: 'erp' })).toEqual([]);
  });

  it('forgets a deleted, a replaced and the oldest entry everywhere', () => {
    const { entries, near } = entriesOf(kept('a', 'a:', { tenant: 'one' }), kept('b', 'b:'), kept('c', 'c:'));
    entries.keep(kept('a', 'other:', { tenant: 'two' }));
    expect(near('a:', { tenant: 'one' })).toEqual([]);
    expect(near('other:')).toEqual(expect.arrayContaining(['a']));

    entries.delete('https://a.example');
    entries.delete('https://unknown.example');
    expect(near('other:', { tenant: 'two' })).toEqual(['c']);

    for (const name of ['d', 'e', 'f']) entries.keep(kept(name, `${name}:`));
    expect(near('b:')).toEqual([]);
    expect([...entries.values()].map(({ entry }) => entry.subjectPrefix)).toEqual(['c:', 'd:', 'e:', 'f:']);
  });
});
