/**
 * `read_skill`, the tool `skillsConfig.tool` adds, under CodeCall: as any other tool it is hidden in `codecall_only`,
 * found by `codecall.search` and run by `codecall.invoke` and `codecall.execute`, for the caller of the request.
 */
import 'reflect-metadata';

import {
  App,
  FrontMcpInstance,
  LogLevel,
  skill,
  Tool,
  ToolContext,
  type DirectMcpServer,
  type SkillType,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';

const refunds = skill({ name: 'refund-policy', description: 'When a refund is allowed', instructions: 'In 30 days.' });
const margins = skill({
  name: 'margin-policy',
  description: 'What we earn',
  instructions: 'Half of it.',
  authorities: { roles: { any: ['admin'] } },
});

const agentNotes = skill({
  name: 'agent-notes',
  description: 'Notes for agents',
  instructions: 'Only for agents.',
  availableWhen: { surface: ['agent'] },
});

@Tool({ name: 'orders:list', description: 'List the orders', inputSchema: {} })
class ListOrdersTool extends ToolContext {
  async execute() {
    return { orders: [] };
  }
}

const callerWith = (roles: string[]) => ({
  authContext: { sessionId: `session-${roles.join('-')}`, user: { sub: roles.join('-') || 'clerk', roles } },
});
const clerk = callerWith([]);
const admin = callerWith(['admin']);

describe('read_skill under CodeCall', () => {
  let server: DirectMcpServer;

  afterEach(() => server.dispose());

  async function open(mode: 'codecall_only' | 'codecall_opt_in' | 'metadata_driven', skills: SkillType[]) {
    @App({
      id: 'shop',
      name: 'Shop',
      tools: [ListOrdersTool],
      skills,
      plugins: [CodeCallPlugin.init({ mode })],
    })
    class ShopApp {}

    server = await FrontMcpInstance.createDirect({
      info: { name: 'shop', version: '1.0.0' },
      apps: [ShopApp],
      authorities: { claimsMapping: { roles: 'roles' } },
      skillsConfig: { tool: true },
      logging: { level: LogLevel.Off },
    });
  }

  const answer = async (name: string, args: Record<string, unknown>, caller: typeof clerk) =>
    JSON.stringify(await server.callTool(name, args, caller));
  const listed = async (caller: typeof clerk) => JSON.stringify(await server.listTools(caller));
  const search = (caller: typeof clerk) =>
    answer('codecall.search', { queries: ['read a skill of this server'], minRelevanceScore: 0 }, caller);

  it('is hidden in codecall_only, found by search and run by invoke and execute', async () => {
    await open('codecall_only', [refunds, margins]);

    expect(await listed(clerk)).not.toContain('read_skill');
    expect(await search(clerk)).toContain('read_skill');
    const input = { name: 'refund-policy' };
    expect(await answer('codecall.invoke', { tool: 'read_skill', input }, clerk)).toContain('In 30 days.');
    const script = `return await callTool('read_skill', { name: 'refund-policy' });`;
    expect(await answer('codecall.execute', { script }, clerk)).toContain('In 30 days.');
  });

  it('answers a client that calls it by name, as the instructions say', async () => {
    await open('codecall_only', [refunds]);

    expect(await answer('read_skill', { name: 'refund-policy' }, clerk)).toContain('In 30 days.');
  });

  it("keeps a skill from a caller it isn't for, in what it finds and in what it runs", async () => {
    await open('codecall_only', [refunds, margins]);
    const read = { tool: 'read_skill', input: { name: 'margin-policy' } };
    const described = await answer('codecall.describe', { toolNames: ['read_skill'] }, clerk);

    expect(described).toContain('read_skill');
    expect(described).not.toContain('margin-policy');
    expect(await search(clerk)).not.toContain('margin-policy');
    expect(await answer('codecall.invoke', read, clerk)).toContain('No skill is named');
    expect(await answer('codecall.invoke', read, clerk)).not.toContain('Half of it.');
    expect(await answer('codecall.invoke', read, admin)).toContain('Half of it.');
  });

  it("runs nothing of another surface's skill for a client", async () => {
    await open('codecall_only', [refunds, agentNotes]);
    const script = `return await callTool('read_skill', { name: 'agent-notes' });`;

    const input = { name: 'agent-notes' };
    expect(await answer('codecall.invoke', { tool: 'read_skill', input }, clerk)).not.toContain('Only for agents.');
    expect(await answer('codecall.execute', { script }, clerk)).not.toContain('Only for agents.');
  });

  it('is not found by a caller who may see no skill', async () => {
    await open('codecall_only', [margins]);

    expect(await search(clerk)).not.toContain('read_skill');
    expect(await search(admin)).toContain('read_skill');
  });

  it.each(['codecall_opt_in', 'metadata_driven'] as const)('is listed in %s, as any other tool', async (mode) => {
    await open(mode, [refunds, margins]);

    expect(await listed(clerk)).toContain('**refund-policy**');
    expect(await listed(clerk)).not.toContain('margin-policy');
  });
});
