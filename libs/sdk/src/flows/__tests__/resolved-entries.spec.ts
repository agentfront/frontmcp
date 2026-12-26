import { ResolvedEntries } from '../resolved-entries';

describe('ResolvedEntries', () => {
  const entry = { name: 'list_orders' };
  const other = { name: 'get_order' };
  const lookUp = jest.fn(() => other);

  beforeEach(() => lookUp.mockClear());

  it('hands the entry kept for a run to each stage of that run', () => {
    const resolved = new ResolvedEntries<typeof entry>();
    const rawInput = {};
    resolved.remember(rawInput, 'list_orders', entry);

    expect(resolved.find(rawInput, 'list_orders', lookUp)).toBe(entry);
    expect(resolved.find(rawInput, 'list_orders', lookUp)).toBe(entry);
    expect(lookUp).not.toHaveBeenCalled();
  });

  it('looks up what another run, or another key of the run, asks for', () => {
    const resolved = new ResolvedEntries<typeof entry>();
    const rawInput = {};
    resolved.remember(rawInput, 'list_orders', entry);

    expect(resolved.find({}, 'list_orders', lookUp)).toBe(other);
    expect(resolved.find(rawInput, 'get_order', lookUp)).toBe(other);
    expect(resolved.find(rawInput, 'list_orders', lookUp)).toBe(entry);
  });

  it('keeps that a key resolved to none, also where it resolved to an entry before', () => {
    const resolved = new ResolvedEntries<typeof entry>();
    const rawInput = {};
    resolved.remember(rawInput, 'list_orders', entry);
    resolved.remember(rawInput, 'list_orders', undefined);

    expect(resolved.find(rawInput, 'list_orders', lookUp)).toBeUndefined();
    expect(lookUp).not.toHaveBeenCalled();
  });

  it('keeps nothing for a raw input that is not an object', () => {
    const resolved = new ResolvedEntries<typeof entry>();
    resolved.remember('list_orders', 'list_orders', entry);
    resolved.remember(null, 'list_orders', entry);

    expect(resolved.find('list_orders', 'list_orders', lookUp)).toBe(other);
    expect(resolved.find(null, 'list_orders', lookUp)).toBe(other);
  });
});
