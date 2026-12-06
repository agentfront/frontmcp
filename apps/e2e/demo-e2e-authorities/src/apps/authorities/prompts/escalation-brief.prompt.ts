import { Prompt, PromptContext, type GetPromptResult } from '@frontmcp/sdk';

@Prompt({
  name: 'escalation-brief',
  description: 'An admin-only prompt whose ticketId argument completes',
  arguments: [{ name: 'ticketId', description: 'The ticket to escalate' }],
  authorities: { roles: { any: ['admin', 'superadmin'] } },
})
export default class EscalationBriefPrompt extends PromptContext {
  async ticketIdCompleter(partial: string) {
    return { values: ['T-restricted-1', 'T-restricted-2'].filter((ticketId) => ticketId.startsWith(partial)) };
  }

  async execute(args: Record<string, string>): Promise<GetPromptResult> {
    return { messages: [{ role: 'user', content: { type: 'text', text: `Escalate ${args['ticketId']}` } }] };
  }
}
