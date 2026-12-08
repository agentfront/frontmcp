import { z } from '@frontmcp/lazy-zod';
import { App, Tool, ToolContext } from '@frontmcp/sdk';

export const DYNAMIC_SKILL_NAME = 'dynamic-note';

@Tool({
  name: 'set-dynamic-skill',
  description: `Register the ${DYNAMIC_SKILL_NAME} skill with the given description, replacing the one registered before`,
  inputSchema: { description: z.string() },
})
class SetDynamicSkillTool extends ToolContext {
  async execute({ description }: { description: string }) {
    await this.scope.skills.registerSkillContent({
      id: DYNAMIC_SKILL_NAME,
      name: DYNAMIC_SKILL_NAME,
      description,
      instructions: 'Write the note.',
      tools: [],
    });
    return 'registered';
  }
}

@App({ name: 'dynamic-skills', tools: [SetDynamicSkillTool] })
export class DynamicSkillApp {}
