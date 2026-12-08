import { isProviderToolName, mapProviderToolNames, PROVIDER_TOOL_NAME_MAX_LENGTH } from './provider-tool-names';

describe('mapProviderToolNames', () => {
  it('keeps the names a provider accepts', () => {
    const names = mapProviderToolNames(['get_status', 'send-mail']);

    expect(names.toProvider('get_status')).toBe('get_status');
    expect(names.toMcp('send-mail')).toBe('send-mail');
  });

  it('replaces the characters a provider refuses, and maps them back', () => {
    const names = mapProviderToolNames(['status-tools.get_status', 'admin.tools.list']);

    expect(names.toProvider('status-tools.get_status')).toBe('status-tools_get_status');
    expect(names.toProvider('admin.tools.list')).toBe('admin_tools_list');
    expect(names.toMcp('status-tools_get_status')).toBe('status-tools.get_status');
    expect(names.toMcp('admin_tools_list')).toBe('admin.tools.list');
  });

  it('keeps two names apart when they clean to one, whatever their order', () => {
    for (const order of [
      ['a.b', 'a_b', 'a:b'],
      ['a:b', 'a_b', 'a.b'],
    ]) {
      const names = mapProviderToolNames(order);
      const provider = order.map((name) => names.toProvider(name));

      expect(names.toProvider('a_b')).toBe('a_b');
      expect(new Set(provider).size).toBe(3);
      for (const name of order) expect(names.toMcp(names.toProvider(name))).toBe(name);
      for (const name of provider) expect(isProviderToolName(name)).toBe(true);
    }
  });

  it('cuts a name over 64 characters and ends it in a hash, so two long names stay apart', () => {
    const prefix = `${'billing-and-invoicing'.repeat(4)}.`;
    const first = `${prefix}create_invoice`;
    const second = `${prefix}delete_invoice`;
    const names = mapProviderToolNames([first, second]);

    const [one, two] = [names.toProvider(first), names.toProvider(second)];
    expect(one).not.toBe(two);
    expect(one.length).toBeLessThanOrEqual(PROVIDER_TOOL_NAME_MAX_LENGTH);
    expect(two.length).toBeLessThanOrEqual(PROVIDER_TOOL_NAME_MAX_LENGTH);
    expect(one).toMatch(/^billing-and-invoicing.*_[0-9a-f]{6}$/);
    expect(isProviderToolName(one) && isProviderToolName(two)).toBe(true);
    expect(names.toMcp(one)).toBe(first);
    expect(names.toMcp(two)).toBe(second);
  });

  it('maps the same set the same way every time', () => {
    const set = ['x.y', 'x_y', `${'z'.repeat(70)}`];

    expect(set.map(mapProviderToolNames(set).toProvider)).toEqual(
      set.map(mapProviderToolNames([...set].reverse()).toProvider),
    );
  });

  it('keeps the provider names of an earlier map, and gives a new name that takes one another name', () => {
    const first = mapProviderToolNames(['a.b']);
    const next = mapProviderToolNames(['a_b', 'c.d'], first);

    expect(next.toMcp('a_b')).toBe('a.b');
    expect(next.toProvider('a_b')).not.toBe('a_b');
    expect(next.toProvider('a_b')).toMatch(/^a_b_[a-z0-9]+$/);
    expect(next.toMcp(next.toProvider('a_b'))).toBe('a_b');
    expect(next.toProvider('c.d')).toBe('c_d');
  });

  it('returns a name outside the set as it is', () => {
    const names = mapProviderToolNames(['a.b']);

    expect(names.toProvider('other.tool')).toBe('other.tool');
    expect(names.toMcp('unknown')).toBe('unknown');
  });
});
