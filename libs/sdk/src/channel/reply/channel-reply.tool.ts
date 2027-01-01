// file: libs/sdk/src/channel/reply/channel-reply.tool.ts

/**
 * ChannelReplyTool — auto-registered system tool for two-way channel communication.
 *
 * When a channel is declared with `twoWay: true`, this tool is dynamically
 * registered so Claude Code can send replies back through the channel.
 * A session replies once to a message it received, named by the message's `reply_token`, and `onReply()` gets that
 * message's `meta`; see `channels.replyRequiresSubscription` for a request without a session.
 *
 * Pattern follows SendElicitationResultTool — system tool registered dynamically.
 */

import type { CallToolResult } from '@frontmcp/protocol';

import { appIdOfEntry, isAppGranted } from '../../auth/app-grant';
import { Tool, ToolContext } from '../../common';
import type { ChannelsConfigOptions } from '../../common/metadata/channel.metadata';
import { requestTextForLog } from '../../logger/request-text';
import { requestConnectionOf } from '../../notification/request-connection';
import type { ChannelInstance } from '../channel.instance';
import { channelReplyInputSchema, type ChannelReplyInput } from './reply.types';

/** What a reply goes out with: the `meta` `onReply()` gets. When it fails, `giveBack()` lets the client try again. */
type OutgoingReply = { meta?: Record<string, string>; giveBack?: () => void };

@Tool({
  name: 'channel-reply',
  description:
    'Reply to a notification channel. Use this to send a message back through a two-way channel ' +
    '(e.g., chat bridge, messaging service). Specify the channel_name, the text to send, and the reply_token of ' +
    'the channel message you are answering. Each message is answered once, so send the whole answer in one reply.',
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
      this.logger.warn(
        `channel-reply: channel "${requestTextForLog(channel_name)}" not found among the session's channels`,
      );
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
      this.logger.warn(`channel-reply: channel "${requestTextForLog(channel_name)}" is not two-way`);
      return {
        content: [{ type: 'text', text: `Error: Channel "${channel_name}" does not support replies (one-way only).` }],
        isError: true,
      };
    }

    if (reply === 'no message') {
      this.logger.warn(`channel-reply: no message of channel "${requestTextForLog(channel_name)}" for the reply_token`);
      return {
        content: [
          {
            type: 'text',
            text:
              `Error: reply_token names no message of channel "${channel_name}" this session can answer. ` +
              'Pass the reply_token of the channel message you are answering; each message is answered once.',
          },
        ],
        isError: true,
      };
    }

    // What onReply() throws is answered like the error of any tool: a public error's message, else a masked one
    try {
      await channel.handleReply(text, reply.meta);
    } catch (error) {
      reply.giveBack?.();
      throw error;
    }
    this.logger.info(`channel-reply: reply sent to channel "${requestTextForLog(channel_name)}"`);
    return {
      content: [{ type: 'text', text: `Reply sent to channel "${channel_name}" successfully.` }],
    };
  }

  /**
   * What a reply goes out with: the `meta` of the message its `reply_token` names, which the session received from
   * this channel and has not answered (`'no message'` when there is none). A session not subscribed to the channel gets
   * nothing. A request without a session (MCP 2026-07-28, stateless HTTP, an in-process call) gets nothing unless
   * `channels.replyRequiresSubscription` is `false`, and then replies with its own `meta`.
   */
  private replyOf(channel: ChannelInstance, input: ChannelReplyInput): OutgoingReply | 'no message' | undefined {
    const notifications = this.scope.notifications;
    const sessionId = this.tryGetContext()?.verifiedSessionId;
    if (sessionId !== undefined && notifications.getRegisteredServer(sessionId) !== undefined) {
      const connection = requestConnectionOf(this.authInfo);
      if (!notifications.isChannelSubscribed(sessionId, channel.name, connection)) return undefined;
      const { reply_token: token } = input;
      const answered = token
        ? this.scope.channelNotifications?.takeAnswered(sessionId, channel.name, token, connection)
        : undefined;
      return answered ?? 'no message';
    }
    const channelsConfig = this.scope.metadata.channels as ChannelsConfigOptions | undefined;
    return channelsConfig?.replyRequiresSubscription === false ? { meta: input.meta } : undefined;
  }
}
