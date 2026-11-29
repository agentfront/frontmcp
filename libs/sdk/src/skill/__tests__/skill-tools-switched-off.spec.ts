import { toolsSwitchedOff } from '../skill-filter.helper';

function scopeWith(tools: { name: string; enabled?: boolean }[]) {
  return {
    tools: { getTools: () => tools.map(({ name, enabled }) => ({ name, metadata: { enabled } })) },
  };
}

describe('toolsSwitchedOff', () => {
  it('names the tools a static switch turns off, sorted', () => {
    const scope = scopeWith([
      { name: 'search' },
      { name: 'report', enabled: false },
      { name: 'archive', enabled: false },
    ]);

    expect(toolsSwitchedOff(scope)).toEqual(['archive', 'report']);
  });

  it('judges a name two tools share by its first tool, as a call does', () => {
    const offFirst = scopeWith([{ name: 'report', enabled: false }, { name: 'report' }]);
    const onFirst = scopeWith([{ name: 'report' }, { name: 'report', enabled: false }]);

    expect(toolsSwitchedOff(offFirst)).toEqual(['report']);
    expect(toolsSwitchedOff(onFirst)).toEqual([]);
  });
});
