/**
 * A loaded skill's tools, for an anonymous caller, keep only those `publicAccess.tools` lists, by the same rule as
 * `tools/list`: a bare name more than one app's tool has lists none of them, a full name lists its tool.
 */
import { skillToolsListedFor } from '../skill-filter.helper';

const tool = (app: string, name: string) => ({ name, fullName: `${app}.${name}`, metadata: {} });

function scopeWith(publicAccess: { tools: string[] | 'all' }) {
  const tools = [tool('desk', 'search'), tool('billing', 'search'), tool('desk', 'close_ticket')];
  return {
    tools: { getTools: () => tools },
    auth: { options: { publicAccess } },
    authoritiesEngine: undefined,
    authoritiesContextBuilder: undefined,
    logger: { warn: jest.fn() },
  } as unknown as Parameters<typeof skillToolsListedFor>[0];
}

const loaded = () => ({
  availableTools: ['search', 'close_ticket'],
  missingTools: [] as string[],
  isComplete: true,
  skill: { name: 'triage' },
});

const ANONYMOUS = {};
const SIGNED_IN = { user: { sub: 'user-1' } };

describe('skillToolsListedFor and publicAccess', () => {
  it('reports a tool of a bare name two apps share as missing, and keeps one only one app has', async () => {
    const result = await skillToolsListedFor(scopeWith({ tools: ['search', 'close_ticket'] }), loaded(), ANONYMOUS);

    expect(result.availableTools).toEqual(['close_ticket']);
    expect(result.missingTools).toEqual(['search']);
    expect(result.isComplete).toBe(false);
  });

  it('keeps a tool listed by its full name', async () => {
    const result = await skillToolsListedFor(scopeWith({ tools: ['desk.search'] }), loaded(), ANONYMOUS);

    expect(result.availableTools).toEqual(['search']);
    expect(result.missingTools).toEqual(['close_ticket']);
  });

  it("keeps every tool for 'all' and none for an empty list", async () => {
    const all = await skillToolsListedFor(scopeWith({ tools: 'all' }), loaded(), ANONYMOUS);
    const none = await skillToolsListedFor(scopeWith({ tools: [] }), loaded(), ANONYMOUS);

    expect(all.availableTools).toEqual(['search', 'close_ticket']);
    expect(none.availableTools).toEqual([]);
  });

  it('leaves a signed-in caller every tool', async () => {
    const result = await skillToolsListedFor(scopeWith({ tools: ['search'] }), loaded(), SIGNED_IN);

    expect(result.availableTools).toEqual(['search', 'close_ticket']);
  });
});
