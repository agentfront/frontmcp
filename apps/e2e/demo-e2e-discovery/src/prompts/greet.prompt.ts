import { Prompt, PromptContext } from '@frontmcp/sdk';

@Prompt({ name: 'greet', description: 'Greet someone', arguments: [{ name: 'name', required: true }] })
export default class GreetPrompt extends PromptContext {
  async execute(args: Record<string, string>) {
    return {
      messages: [{ role: 'user' as const, content: { type: 'text' as const, text: `Hello, ${args['name']}!` } }],
    };
  }
}
