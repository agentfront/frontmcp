import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = {
  channelName: z.string().describe('Channel name to send notification through'),
  content: z.string().describe('Notification content'),
  meta: z.record(z.string(), z.string()).optional().describe('Optional metadata'),
  audience: z
    .union([z.literal('everyone'), z.object({ sub: z.string().optional(), tenantId: z.string().optional() })])
    .optional()
    .describe('Who the notification is for'),
};

@Tool({
  name: 'send-channel-notification',
  description: 'Manually send a notification through the channel system',
  inputSchema,
})
export default class SendChannelNotificationTool extends ToolContext {
  async execute(input: {
    channelName: string;
    content: string;
    meta?: Record<string, string>;
    audience?: 'everyone' | { sub?: string; tenantId?: string };
  }) {
    const channelNotifications = this.scope.channelNotifications;

    if (!channelNotifications) {
      return { sent: false, reason: 'ChannelNotificationService not available' };
    }

    await channelNotifications.send(input.channelName, input.content, input.meta, { audience: input.audience });
    return { sent: true, channelName: input.channelName };
  }
}
