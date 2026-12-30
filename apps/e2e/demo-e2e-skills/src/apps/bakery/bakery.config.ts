import { resolve } from 'path';

import { z } from '@frontmcp/lazy-zod';
import { App, LogLevel, Skill, skillDir, Tool, ToolContext, type FrontMcpConfigInput } from '@frontmcp/sdk';

const SKILLS_DIR = resolve(__dirname, 'skills');

@Skill({
  name: 'price-list',
  description: 'What each cake costs us',
  instructions: 'The flour of one cake costs 1.',
  authorities: { roles: { any: ['admin'] } },
})
class PriceListSkill {}

@Skill({
  name: 'refunds',
  description: 'When a customer gets the money back',
  instructions: 'Read references/limits.md.',
  skillPath: ['acme', 'billing', 'refunds'],
  resources: { references: resolve(SKILLS_DIR, 'refunds') },
})
class RefundsSkill {}

@Tool({ name: 'write-skill', inputSchema: { name: z.string() } })
class WriteSkillTool extends ToolContext {
  async execute({ name }: { name: string }) {
    const description = `How to make ${name}`;
    await this.scope.skills.registerSkillContent({ id: name, name, description, instructions: 'Knead.', tools: [] });
    return 'written';
  }
}

@Tool({ name: 'read_skill', inputSchema: {} })
class OwnReadSkillTool extends ToolContext {
  async execute() {
    return 'my own';
  }
}

/** A server that serves its skills through `read_skill` too. */
export async function bakeryConfig(): Promise<FrontMcpConfigInput> {
  const ownTools = process.env['OWN_READ_SKILL_TOOL'] === '1' ? [OwnReadSkillTool] : [];

  @App({
    name: 'bakery',
    tools: [WriteSkillTool, ...ownTools],
    skills: [await skillDir(resolve(SKILLS_DIR, 'bake-croissants')), PriceListSkill, RefundsSkill],
  })
  class BakeryApp {}

  return {
    info: { name: 'Demo E2E Skills (read_skill)', version: '0.1.0' },
    apps: [BakeryApp],
    logging: { level: LogLevel.Warn },
    authorities: { claimsMapping: { roles: 'roles' } },
    skillsConfig: { tool: true, mcpResources: process.env['SKILL_RESOURCES'] !== 'off' },
  };
}
