/**
 * CodeCall's skill search tools find the skills of `skills/list`: those MCP serves, also one with an
 * id of its own, and none that is for the HTTP endpoints only (`visibility: 'http'`).
 */
import 'reflect-metadata';

import { App, connect, LogLevel, Skill, SkillContext, Tool, ToolContext, type DirectClient } from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';

@Tool({ name: 'issue_refund', description: 'Issues a refund', inputSchema: {} })
class IssueRefundTool extends ToolContext {
  async execute() {
    return { refunded: true };
  }
}

/** A skill about refunds: with a tool it is executable, else knowledge. */
function skillOf(name: string, options: { id?: string; visibility?: 'mcp' | 'http' | 'both'; tools?: string[] }) {
  @Skill({ name, description: `Refund an order: ${name}`, instructions: 'Refund it.', ...options })
  class RefundSkill extends SkillContext {}
  return RefundSkill;
}

const tools = ['issue_refund'];

@App({
  id: 'billing',
  name: 'Billing',
  tools: [IssueRefundTool],
  skills: [
    skillOf('run-default', { tools }),
    skillOf('run-mcp', { tools, visibility: 'mcp' }),
    skillOf('run-both', { tools, visibility: 'both' }),
    skillOf('run-http', { tools, visibility: 'http' }),
    skillOf('run-named', { tools, id: 'run-by-id' }),
    skillOf('read-default', {}),
    skillOf('read-mcp', { visibility: 'mcp' }),
    skillOf('read-http', { visibility: 'http' }),
    skillOf('read-named', { id: 'read-by-id' }),
  ],
  plugins: [CodeCallPlugin.init({ mode: 'codecall_only' })],
})
class BillingApp {}

describe('CodeCall skill search and the visibility of skills', () => {
  let client: DirectClient;

  beforeAll(async () => {
    client = await connect({
      info: { name: 'codecall-skill-visibility', version: '1.0.0' },
      apps: [BillingApp],
      logging: { level: LogLevel.Off },
    });
  });
  afterAll(() => client.close());

  async function found(tool: string, excludeSkillNames: string[] = []) {
    const answer = (await client.callTool(tool, {
      queries: ['refund an order'],
      topK: 50,
      minRelevanceScore: 0,
      excludeSkillNames,
    })) as { structuredContent: Record<string, unknown> };
    const { skills, knowledge, totalExecutableSkills, totalKnowledgeSkills, warnings } = answer.structuredContent;
    return {
      names: ((skills ?? knowledge) as Array<{ name: string }>).map(({ name }) => name).sort(),
      total: totalExecutableSkills ?? totalKnowledgeSkills,
      warnings,
    };
  }

  it('finds the executable skills that MCP serves', async () => {
    const names = ['run-both', 'run-default', 'run-mcp', 'run-named'];
    expect(await found('codecall.searchSkills')).toEqual({ names, total: 4, warnings: [] });
  });

  it('finds the knowledge skills that MCP serves', async () => {
    const names = ['read-default', 'read-mcp', 'read-named'];
    expect(await found('codecall.searchKnowledge')).toEqual({ names, total: 3, warnings: [] });
  });

  it('leaves out a skill by the name it answered with, and names one it does not have', async () => {
    expect(await found('codecall.searchSkills', ['run-named', 'run-http'])).toEqual({
      names: ['run-both', 'run-default', 'run-mcp'],
      total: 4,
      warnings: [expect.objectContaining({ type: 'excluded_skill_not_found', affectedSkills: ['run-http'] })],
    });
    expect(await found('codecall.searchKnowledge', ['read-named', 'read-http'])).toMatchObject({
      names: ['read-default', 'read-mcp'],
      warnings: [{ affectedSkills: ['read-http'] }],
    });
  });

  it('leaves out a skill by its id, like by its name', async () => {
    expect(await found('codecall.searchSkills', ['run-by-id'])).toEqual({
      names: ['run-both', 'run-default', 'run-mcp'],
      total: 4,
      warnings: [],
    });
    expect(await found('codecall.searchKnowledge', ['read-by-id'])).toEqual({
      names: ['read-default', 'read-mcp'],
      total: 3,
      warnings: [],
    });
  });
});
