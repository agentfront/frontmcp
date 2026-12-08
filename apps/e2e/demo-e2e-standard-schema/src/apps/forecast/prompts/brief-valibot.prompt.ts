import { toStandardJsonSchema } from '@valibot/to-json-schema';
import * as v from 'valibot';

import { Prompt, PromptContext } from '@frontmcp/sdk';

@Prompt({
  name: 'brief-valibot',
  description: 'A forecast brief, its arguments declared with Valibot',
  argsSchema: toStandardJsonSchema(
    v.object({
      city: v.pipe(v.string(), v.minLength(2), v.description('City name')),
      style: v.optional(v.picklist(['short', 'long'])),
    }),
  ),
})
export default class BriefValibotPrompt extends PromptContext {
  async execute(args: { city: string; style?: 'short' | 'long' | undefined }) {
    return `Write a ${args.style ?? 'short'} forecast brief for ${args.city}.`;
  }
}
