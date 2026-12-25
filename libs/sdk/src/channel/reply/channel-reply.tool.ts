// file: libs/sdk/src/channel/reply/channel-reply.tool.ts

/**
 * ChannelReplyTool — auto-registered system tool for two-way channel communication.
 *
 * When a channel is declared with `twoWay: true`, this tool is dynamically
 * registered so Claude Code can send replies back through the channel.
 * A session replies only through a channel it is subscribed to; see `channels.replyRequiresSubscription`.
 *
 * Pattern follows SendElicitationResultTool — system tool registered dynamically.
 */

import type { CallToolResult } from '@frontmcp/protocol';

import { Tool, ToolContext } from '../../common';
import type { ChannelsConfigOptions } from '../../common/metadata/channel.metadata';
import { requestConnectionOf } from '../../notification/request-connection';
import { channelReplyInputSchema, type ChannelReplyInput } from './reply.types';

@Tool({
  name: 'channel-reply',
  description:
    'Reply to a notification channel. Use this to send a message back through a two-way channel ' +
    '(e.g., chat bridge, messaging service). Specify the channel_name and the text to send.',
  inputSchema: channelReplyInputSchema,
  annotations: {
    title: 'Channel Reply',
    openWorldHint: true,
  },
})
export class ChannelReplyTool extends ToolContext {
  async execute(input: ChannelReplyInput): Promise<CallToolResult> {
    const { channel_name, text, meta } = input;

    this.logger.info('channel-reply: processing', { channel_name, textLength: text.length });

    const channelRegistry = this.scope.channels;
    if (!channelRegistry) {
      this.logger.error('channel-reply: channel registry not available');
      return {
        content: [{ type: 'text', text: 'Error: Channel system is not enabled on this server.' }],
        isError: true,
      };
    }

    // A refused caller gets the same answer as for a missing name
    const channel = channelRegistry.findByName(channel_name);
    if (!channel || !this.mayReplyThrough(channel.name)) {
      this.logger.warn(`channel-reply: channel "${channel_name}" not found among the session's channels`);
      return {
        content: [
          {
            type: 'text',
            text: `Error: Channel "${channel_name}" not found among the channels this session is subscribed to.`,
          },
        ],
        isError: true,
      };
    }

    if (!channel.twoWay) {
      this.logger.warn(`channel-reply: channel "${channel_name}" is not two-way`);
      return {
        content: [{ type: 'text', text: `Error: Channel "${channel_name}" does not support replies (one-way only).` }],
        isError: true,
      };
    }

    try {
      await channel.handleReply(text, meta);
      this.logger.info(`channel-reply: reply sent to channel "${channel_name}"`);
      return {
        content: [{ type: 'text', text: `Reply sent to channel "${channel_name}" successfully.` }],
      };
    } catch (err) {
      this.logger.error(`channel-reply: failed to send reply to channel "${channel_name}"`, { error: err });
      return {
        content: [
          {
            type: 'text',
            text: `Error: Failed to send reply to channel "${channel_name}": ${err instanceof Error ? err.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  }

  /**
   * A session replies only through a channel it is subscribed to. A request without one (MCP 2026-07-28, stateless
   * HTTP, an in-process call) replies unless `channels.replyRequiresSubscription` is set.
   */
  private mayReplyThrough(channelName: string): boolean {
    const notifications = this.scope.notifications;
    const sessionId = this.tryGetContext()?.verifiedSessionId;
    if (sessionId !== undefined && notifications.getRegisteredServer(sessionId) !== undefined) {
      return notifications.isChannelSubscribed(sessionId, channelName, requestConnectionOf(this.authInfo));
    }
    const channelsConfig = this.scope.metadata.channels as ChannelsConfigOptions | undefined;
    return channelsConfig?.replyRequiresSubscription !== true;
  }
}
