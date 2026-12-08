import { Type } from '@sinclair/typebox';

import { Prompt, PromptContext } from '@frontmcp/sdk';

@Prompt({
  name: 'brief-typebox',
  description: 'A forecast brief, its arguments declared with TypeBox',
  argsSchema: Type.Object({
    city: Type.String({ minLength: 2, description: 'City name' }),
    style: Type.Optional(Type.Union([Type.Literal('short'), Type.Literal('long')])),
  }),
})
export default class BriefTypeBoxPrompt extends PromptContext {
  async execute(args: { city: string; style?: 'short' | 'long' }) {
    return `Write a ${args.style ?? 'short'} forecast brief for ${args.city}.`;
  }
}
