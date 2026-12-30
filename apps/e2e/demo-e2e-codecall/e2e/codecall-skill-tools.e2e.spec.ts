/**
 * E2E: codecall.searchSkills and codecall.searchKnowledge are listed and answered only on a server that serves skills.
 */
import { expect, test } from '@frontmcp/testing';

const SKILL_TOOLS = ['codecall.searchKnowledge', 'codecall.searchSkills'];

test.describe('CodeCall on a server without skills', () => {
  test.use({ server: 'apps/e2e/demo-e2e-codecall/src/main.ts', project: 'demo-e2e-codecall', publicMode: true });

  test('lists neither of its skill tools, and answers a call of one as of an unknown tool', async ({ mcp }) => {
    const names = (await mcp.tools.list()).map((tool) => tool.name);
    expect(names).toContain('codecall.search');

    for (const name of SKILL_TOOLS) {
      const refused = await mcp.tools.call(name, { queries: ['users'] });
      expect(names).not.toContain(name);
      expect(refused).toBeError();
      expect(refused).toHaveTextContent(`Tool "${name}" not found`);
    }
  });
});

test.describe('CodeCall on a server with skills', () => {
  test.use({ server: 'apps/e2e/demo-e2e-codecall/src/main-skills.ts', project: 'demo-e2e-codecall', publicMode: true });

  test('lists both, and each finds its kind of skill', async ({ mcp }) => {
    const names = (await mcp.tools.list()).map((tool) => tool.name);
    const search = { queries: ['users of the account'], minRelevanceScore: 0 };
    const skills = await mcp.tools.call('codecall.searchSkills', search);
    const knowledge = await mcp.tools.call('codecall.searchKnowledge', search);

    expect(names).toEqual(expect.arrayContaining(SKILL_TOOLS));
    expect(skills.json<{ skills: { name: string }[] }>().skills.map(({ name }) => name)).toEqual(['user-audit']);
    expect(knowledge.json<{ knowledge: { name: string }[] }>().knowledge.map(({ name }) => name)).toEqual([
      'leaver-policy',
    ]);
  });

  test('hides read_skill as any other tool, finds it and runs it', async ({ mcp }) => {
    const names = (await mcp.tools.list()).map((tool) => tool.name);
    const found = await mcp.tools.call('codecall.search', { queries: ['read a skill'], minRelevanceScore: 0 });
    const input = { name: 'leaver-policy' };
    const script = `return await callTool('read_skill', { name: 'leaver-policy' });`;

    expect(names).not.toContain('read_skill');
    expect(found.text()).toContain('read_skill');
    expect((await mcp.tools.call('codecall.invoke', { tool: 'read_skill', input })).text()).toContain('within a day');
    expect((await mcp.tools.call('codecall.execute', { script })).text()).toContain('within a day');
    expect((await mcp.tools.call('read_skill', input)).text()).toContain('within a day');
  });
});
