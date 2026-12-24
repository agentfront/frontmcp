// file: libs/sdk/src/channel/reply/channel-reply.tool.ts

/**
 * ChannelReplyTool — auto-registered system tool for two-way channel communication.
 *
 * When a channel is declared with `twoWay: true`, this tool is dynamically
 * registered so Claude Code can send replies back through the channel.
 * A session replies only to a message it received, named by the message's `reply_token`, and `onReply()` gets that
 * message's `meta`; see `channels.replyRequiresSubscription` for a request without a session.
 *
 * Pattern follows SendElicitationResultTool — system tool registered dynamically.
 */

import type { CallToolResult } from '@frontmcp/protocol';

import { appIdOfEntry, isAppGranted } from '../../auth/app-grant';
import { Tool, ToolContext } from '../../common';
import type { ChannelsConfigOptions } from '../../common/metadata/channel.metadata';
import type { ChannelInstance } from '../channel.instance';
import { channelReplyInputSchema, type ChannelReplyInput } from './reply.types';

/** What a reply goes out with: the `meta` `onReply()` gets. */
type ReplyMeta = { meta?: Record<string, string> };

@Tool({
  name: 'channel-reply',
  description:
    'Reply to a notification channel. Use this to send a message back through a two-way channel ' +
    '(e.g., chat bridge, messaging service). Specify the channel_name, the text to send, and the reply_token of ' +
    'the channel message you are answering.',
  inputSchema: channelReplyInputSchema,
  annotations: {
    title: 'Channel Reply',
    openWorldHint: true,
  },
})
export class ChannelReplyTool extends ToolContext {
  async execute(input: ChannelReplyInput): Promise<CallToolResult> {
    const { channel_name, text } = input;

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
    const isGranted = channel && isAppGranted(this.scope, appIdOfEntry(this.scope, channel), this.authInfo);
    const reply = isGranted && this.replyOf(channel, input);
    if (!channel || !reply) {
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

    if (reply === 'no message') {
      this.logger.warn(`channel-reply: no message of channel "${channel_name}" for the reply_token`);
      return {
        content: [
          {
            type: 'text',
            text:
              `Error: reply_token names no message of channel "${channel_name}" this session received. ` +
              'Pass the reply_token of the channel message you are answering.',
          },
        ],
        isError: true,
      };
    }

    try {
      await channel.handleReply(text, reply.meta);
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
   * What a reply goes out with: the `meta` of the message its `reply_token` names, which the session received from
   * this channel (`'no message'` when there is none). A session not subscribed to the channel gets nothing. A request
   * without a session (MCP 2026-07-28, stateless HTTP, an in-process call) gets nothing unless
   * `channels.replyRequiresSubscription` is `false`, and then replies with its own `meta`.
   */
  private replyOf(channel: ChannelInstance, input: ChannelReplyInput): ReplyMeta | 'no message' | undefined {
    const notifications = this.scope.notifications;
    const sessionId = this.tryGetContext()?.verifiedSessionId;
    if (sessionId !== undefined && notifications.getRegisteredServer(sessionId) !== undefined) {
      if (!notifications.isChannelSubscribed(sessionId, channel.name)) return undefined;
      const answered = input.reply_token
        ? this.scope.channelNotifications?.answeredBy(sessionId, input.reply_token)
        : undefined;
      return answered?.meta.source === channel.name ? { meta: answered.meta } : 'no message';
    }
    const channelsConfig = this.scope.metadata.channels as ChannelsConfigOptions | undefined;
    return channelsConfig?.replyRequiresSubscription === false ? { meta: input.meta } : undefined;
  }
}
