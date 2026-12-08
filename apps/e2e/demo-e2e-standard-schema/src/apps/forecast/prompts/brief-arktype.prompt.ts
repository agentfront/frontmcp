import { type } from 'arktype';

import { Prompt, PromptContext } from '@frontmcp/sdk';

@Prompt({
  name: 'brief-arktype',
  description: 'A forecast brief, its arguments declared with ArkType',
  argsSchema: type({ city: type('string>=2').describe('City name'), 'style?': "'short' | 'long'" }),
})
export default class BriefArkTypePrompt extends PromptContext {
  async execute(args: { city: string; style?: 'short' | 'long' }) {
    return `Write a ${args.style ?? 'short'} forecast brief for ${args.city}.`;
  }
}
