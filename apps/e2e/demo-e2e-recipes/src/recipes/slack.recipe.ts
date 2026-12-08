import { Tool, ToolContext, z } from '@frontmcp/sdk';

import type { VaultProvider } from './vault-provider';

/** Slack: each user connects a user token (xoxp-) or the workspace's bot token (xoxb-), checked with auth.test. */
export const slackProvider: VaultProvider = {
  name: 'slack',
  scope: 'user',
  loading: 'lazy',
  origins: ['https://slack.com'],
  factory: async () => null,
  connect: {
    label: 'Slack token (xoxp- or xoxb-)',
    verify: async ({ value }) => {
      const response = await fetch('https://slack.com/api/auth.test', {
        headers: { Authorization: `Bearer ${value}` },
      });
      const answer = (await response.json()) as { ok: boolean };
      return answer.ok
        ? { ok: true, credential: { type: 'bearer', token: value } }
        : { ok: false, message: 'Slack refused that token.' };
    },
  },
};

@Tool({
  name: 'slack_post_message',
  description: 'Post a message to a Slack channel',
  inputSchema: { channel: z.string(), text: z.string().min(1) },
  authProviders: ['slack'],
  annotations: { destructiveHint: false, openWorldHint: true },
  idempotent: true,
})
export class SlackPostMessageTool extends ToolContext {
  async execute({ channel, text }: { channel: string; text: string }) {
    const response = await this.fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      credentials: { provider: 'slack' },
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ channel, text }),
    });
    const answer = (await response.json()) as { ok: boolean; ts?: string; error?: string };
    if (!answer.ok) this.fail(`Slack refused the message: ${answer.error ?? response.status}`);
    return { ts: answer.ts };
  }
}
