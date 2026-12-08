import type { ToolEntry } from '../../entries/tool.entry';
import {
  describeToolAliasConflicts,
  describeToolNameCollisions,
  lookupTool,
  type ToolAliasCandidate,
} from '../tool-lookup.utils';

function tool(owner: string, name: string, metadata: Record<string, unknown> = {}): ToolAliasCandidate {
  return { name, fullName: `${owner}.${name}`, owner: { id: owner }, metadata: { name, ...metadata } as never };
}

describe('describeToolAliasConflicts', () => {
  const named = tool('ops', 'billing.charge');
  const aliased = tool('billing', 'charge', { aliases: ['billing.charge'] });

  it.each([
    ['the named tool first', [named, aliased]],
    ['the aliased tool first', [aliased, named]],
  ])('reports an alias that is its own full name and another tool name, %s', (_order, tools) => {
    expect(describeToolAliasConflicts(tools)).toEqual([
      'alias "billing.charge" of tool "charge" is the name of tool "billing.charge"',
    ]);
  });

  it("accepts an alias that is the tool's own full name", () => {
    expect(describeToolAliasConflicts([aliased, tool('ops', 'refund')])).toEqual([]);
  });
});

describe('describeToolNameCollisions', () => {
  it('reports a tool named like another tool full name', () => {
    expect(describeToolNameCollisions([tool('billing', 'refund'), tool('legacy', 'billing.refund')])).toEqual([
      'the name of tool "billing.refund" of "legacy" is the full name of tool "refund" of "billing"',
    ]);
  });

  it('reports two tools of different owners under one full name', () => {
    expect(describeToolNameCollisions([tool('a.b', 'c'), tool('a', 'b.c')])).toEqual([
      '"a.b.c" is the full name of both tool "c" of "a.b" and tool "b.c" of "a"',
    ]);
  });

  it('reports two overlapping tools of a full-name group whose first tool overlaps neither', () => {
    expect(
      describeToolNameCollisions([
        tool('a', 'b.c.d', { availableWhen: { surface: ['mcp'] } }),
        tool('a.b', 'c.d', { availableWhen: { surface: ['agent'] } }),
        tool('a.b.c', 'd', { availableWhen: { surface: ['agent'] } }),
      ]),
    ).toEqual(['"a.b.c.d" is the full name of both tool "c.d" of "a.b" and tool "d" of "a.b.c"']);
  });

  it('accepts tools available on different platforms, or offered on different surfaces', () => {
    const elsewhere = process.platform === 'win32' ? 'linux' : 'win32';
    expect(
      describeToolNameCollisions([
        tool('billing', 'refund'),
        tool('legacy', 'billing.refund', { availableWhen: { platform: [elsewhere] } }),
      ]),
    ).toEqual([]);
    expect(
      describeToolNameCollisions([
        tool('billing', 'refund', { availableWhen: { surface: ['mcp'] } }),
        tool('legacy', 'billing.refund', { availableWhen: { surface: ['agent'] } }),
      ]),
    ).toEqual([]);
  });

  it('reports a shared name whose full name is longer than 128 characters, and keeps a unique one', () => {
    const name = 'n'.repeat(128);
    expect(describeToolNameCollisions([tool('solo', name)])).toEqual([]);
    expect(describeToolNameCollisions([tool('a', name), tool('b', name)])).toEqual([
      expect.stringContaining('130 characters long; MCP allows at most 128'),
      expect.stringContaining('130 characters long; MCP allows at most 128'),
    ]);
  });

  it('accepts a long shared name when the other tool is not listed', () => {
    const name = 'n'.repeat(128);
    expect(describeToolNameCollisions([tool('a', name), tool('b', name, { visibility: 'hidden' })])).toEqual([]);
  });
});

describe('lookupTool', () => {
  function entry(owner: string, name: string): ToolEntry {
    return { ...tool(owner, name), metadata: { name } } as unknown as ToolEntry;
  }

  it('finds the exact name before its hyphen or underscore spelling, whatever the order', () => {
    const hyphen = entry('desk', 'get-order');
    const underscore = entry('desk', 'get_order');
    const scope = { tools: { getTools: () => [underscore, hyphen] } } as never;

    expect(lookupTool(scope, 'get-order')).toBe(hyphen);
    expect(lookupTool(scope, 'desk.get-order')).toBe(hyphen);
    expect(lookupTool(scope, 'get_order')).toBe(underscore);
  });

  it('falls back to the other spelling when no tool has the exact name', () => {
    const underscore = entry('desk', 'get_order');
    const scope = { tools: { getTools: () => [underscore] } } as never;

    expect(lookupTool(scope, 'get-order')).toBe(underscore);
  });
});
