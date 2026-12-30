/**
 * What a loaded skill says of its tools: a name that two apps share shows the tool that is judged, and a tool for an MCP
 * Apps page only is missing, except for a client that renders the page.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, LogLevel, Skill, Tool, ToolContext } from '../../common';
import { connect } from '../../direct';
import { skillToolsWithoutAppOnly } from '../skill-filter.helper';

@Tool({ name: 'lookup', description: 'First', inputSchema: { first: z.string() } })
class FirstLookup extends ToolContext {
  async execute(_input: { first: string }) {
    return 'first';
  }
}
@Tool({ name: 'lookup', description: 'Second', inputSchema: { second: z.string() } })
class SecondLookup extends ToolContext {
  async execute(_input: { second: string }) {
    return 'second';
  }
}
@Tool({ name: 'save_page', description: 'For the page', inputSchema: {}, _meta: { ui: { visibility: ['app'] } } })
class SavePage extends ToolContext {
  async execute() {
    return 'saved';
  }
}
@Skill({ name: 'desk', description: 'Desk', instructions: 'Look it up.', tools: ['lookup', 'save_page'] })
class DeskSkill {}
@App({ id: 'one', name: 'One', tools: [FirstLookup, SavePage], skills: [DeskSkill] })
class One {}
@App({ id: 'two', name: 'Two', tools: [SecondLookup] })
class Two {}

describe('the tools of a loaded skill', () => {
  it('are the ones that are judged, with one schema in every format, and none for a page only', async () => {
    const info = { name: 'skill-tools', version: '1.0.0' };
    const client = await connect({ info, apps: [One, Two], logging: { level: LogLevel.Off } });
    try {
      const { skills } = await client.loadSkills(['desk']);
      const [{ tools, formattedContent }] = skills;

      expect(tools.map(({ name, available }) => [name, available])).toEqual([
        ['lookup', true],
        ['save_page', false],
      ]);
      expect(Object.keys((tools[0].inputSchema as { properties: object }).properties)).toEqual(['first']);
      expect(formattedContent).toContain('first');
      expect(formattedContent).not.toContain('second');
    } finally {
      await client.close();
    }
  });

  it('has the tools for a page where the client renders it', () => {
    const loaded = { availableTools: ['save_page'], missingTools: [], isComplete: true };
    const tools = { getTools: () => [{ name: 'save_page', metadata: { _meta: { ui: { visibility: ['app'] } } } }] };

    expect(skillToolsWithoutAppOnly(loaded, tools, 'ext-apps')).toBe(loaded);
    expect(skillToolsWithoutAppOnly(loaded, tools, 'openai')).toBe(loaded);
    expect(skillToolsWithoutAppOnly(loaded, tools, 'openai', { transport: { type: 'in-memory' } })).toMatchObject({
      missingTools: ['save_page'],
    });
    expect(skillToolsWithoutAppOnly(loaded, tools)).toMatchObject({ availableTools: [], missingTools: ['save_page'] });
  });
});
