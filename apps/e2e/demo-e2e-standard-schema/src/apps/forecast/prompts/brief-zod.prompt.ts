import { Prompt, PromptContext, z } from '@frontmcp/sdk';

@Prompt({
  name: 'brief-zod',
  description: 'A forecast brief, its arguments declared with Zod',
  argsSchema: z.object({ city: z.string().min(2).describe('City name'), style: z.enum(['short', 'long']).optional() }),
})
export default class BriefZodPrompt extends PromptContext {
  async execute(args: { city: string; style?: 'short' | 'long' }) {
    return `Write a ${args.style ?? 'short'} forecast brief for ${args.city}.`;
  }
}
