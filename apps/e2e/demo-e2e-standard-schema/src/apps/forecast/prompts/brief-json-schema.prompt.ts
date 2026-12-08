import { jsonSchema, Prompt, PromptContext } from '@frontmcp/sdk';

@Prompt({
  name: 'brief-json-schema',
  description: 'A forecast brief, its arguments declared as a plain JSON Schema',
  argsSchema: jsonSchema<{ city: string; style?: 'short' | 'long' }>({
    type: 'object',
    properties: {
      city: { type: 'string', minLength: 2, description: 'City name' },
      style: { type: 'string', enum: ['short', 'long'] },
    },
    required: ['city'],
  }),
})
export default class BriefJsonSchemaPrompt extends PromptContext {
  async execute(args: { city: string; style?: 'short' | 'long' }) {
    return `Write a ${args.style ?? 'short'} forecast brief for ${args.city}.`;
  }
}
