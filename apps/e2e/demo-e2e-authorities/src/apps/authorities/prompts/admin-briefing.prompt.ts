import { Prompt, PromptContext } from '@frontmcp/sdk';

@Prompt({
  name: 'admin-briefing',
  description: 'An admin-only briefing prompt',
  arguments: [],
  authorities: 'admin',
})
export default class AdminBriefingPrompt extends PromptContext {
  async execute() {
    return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text: 'Admin briefing' } }] };
  }
}
