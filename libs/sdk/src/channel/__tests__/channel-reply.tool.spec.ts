/**
 * The `channel-reply` tool: a session replies only through a channel it is subscribed to, so a caller that was never
 * told a channel's messages cannot write through it. A request without a session (MCP 2026-07-28, an in-process call)
 * replies as before unless `channels.replyRequiresSubscription` is set. A refusal names no other channel.
 */
import 'reflect-metadata';

import { createTestFetchServer, rpc20260728 } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  App,
  Channel,
  ChannelContext,
  LogLevel,
  type ChannelNotification,
  type FrontMcpConfigInput,
} from '../../common';
import { connect } from '../../direct/connect';
import { PublicMcpError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';

const replies: Array<{ channel: string; text: string; meta?: Record<string, string> }> = [];

function twoWayChannel(name: string) {
  @Channel({ name, source: { type: 'manual' }, twoWay: true })
  class TwoWayChannel extends ChannelContext {
    async onEvent(payload: unknown): Promise<ChannelNotification> {
      return { content: String(payload) };
    }

    override async onReply(text: string, meta?: Record<string, string>): Promise<void> {
      replies.push({ channel: name, text, meta });
    }
  }
  return TwoWayChannel;
}

/** A two-way channel whose `onReply()` fails with that error. */
function failingChannel(name: string, failure: Error) {
  @Channel({ name, source: { type: 'manual' }, twoWay: true })
  class FailingChannel extends ChannelContext {
    async onEvent(payload: unknown): Promise<ChannelNotification> {
      return { content: String(payload) };
    }

    override async onReply(): Promise<void> {
      throw failure;
    }
  }
  return FailingChannel;
}

@Channel({ name: 'status', source: { type: 'manual' } })
class StatusChannel extends ChannelContext {
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    return { content: String(payload) };
  }
}

@App({
  id: 'chat',
  name: 'Chat',
  channels: [
    twoWayChannel('support-chat'),
    twoWayChannel('ops-chat'),
    failingChannel('broken-chat', new Error('connect ECONNREFUSED 10.0.0.7')),
    failingChannel('muted-chat', new PublicMcpError('This chat is muted until noon', 'CHAT_MUTED', 409)),
    StatusChannel,
  ],
})
class ChatApp {}

const config: FrontMcpConfigInput = {
  info: { name: 'channel-reply', version: '1.0.0' },
  apps: [ChatApp],
  logging: { level: LogLevel.Off },
  channels: { enabled: true },
};

const CHANNEL_CAPABLE = { experimental: { 'claude/channel': {} } };

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content.map((part) => part.text ?? '').join('');
}

beforeEach(() => {
  replies.length = 0;
});

describe('channel-reply', () => {
  it('replies for a session subscribed to the channel', async () => {
    const client = await connect(config, { capabilities: CHANNEL_CAPABLE });
    try {
      const result = await client.callTool('channel-reply', {
        channel_name: 'support-chat',
        text: 'On it',
        meta: { chat_id: 'c-1' },
      });

      expect(textOf(result)).toContain('successfully');
      expect(replies).toEqual([{ channel: 'support-chat', text: 'On it', meta: { chat_id: 'c-1' } }]);
    } finally {
      await client.close();
    }
  });

  it('refuses a session that is not subscribed to the channel, and nothing is sent', async () => {
    const client = await connect(config);
    try {
      const result = await client.callTool('channel-reply', {
        channel_name: 'support-chat',
        text: 'Sent as the bot to someone else',
        meta: { chat_id: 'another-chat' },
      });

      expect(textOf(result)).toBe(
        'Error: Channel "support-chat" not found among the channels this session is subscribed to.',
      );
      expect(replies).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it('refuses a session subscribed to other channels only', async () => {
    const direct = await FrontMcpInstance.createDirect(config);
    try {
      const { notifications } = (direct as unknown as { servedScope: Scope }).servedScope;
      notifications.registerServer('ops-only', { notification() {}, request: async () => ({}) } as never);
      notifications.subscribeChannel('ops-only', 'ops-chat');
      const asOpsOnly = { authContext: { sessionId: 'ops-only' } };

      const foreign = await direct.callTool('channel-reply', { channel_name: 'support-chat', text: 'x' }, asOpsOnly);
      const own = await direct.callTool('channel-reply', { channel_name: 'ops-chat', text: 'y' }, asOpsOnly);

      expect(foreign.isError).toBe(true);
      expect(own.isError).toBeFalsy();
      expect(replies.map((entry) => entry.channel)).toEqual(['ops-chat']);
    } finally {
      await direct.dispose();
    }
  });

  it('names no other channel when the channel does not exist', async () => {
    const client = await connect(config, { capabilities: CHANNEL_CAPABLE });
    try {
      const text = textOf(await client.callTool('channel-reply', { channel_name: 'nope', text: 'hello' }));

      expect(text).toBe('Error: Channel "nope" not found among the channels this session is subscribed to.');
      expect(text).not.toContain('support-chat');
      expect(text).not.toContain('ops-chat');
    } finally {
      await client.close();
    }
  });

  it('still says a subscribed one-way channel takes no replies', async () => {
    const client = await connect(config, { capabilities: CHANNEL_CAPABLE });
    try {
      const text = textOf(await client.callTool('channel-reply', { channel_name: 'status', text: 'hello' }));

      expect(text).toContain('does not support replies');
    } finally {
      await client.close();
    }
  });
});

describe('channel-reply after an error of onReply()', () => {
  const NODE_ENV = process.env['NODE_ENV'];

  afterEach(() => {
    process.env['NODE_ENV'] = NODE_ENV;
  });

  async function replyTo(channelName: string, nodeEnv: string): Promise<{ text: string; isError?: boolean }> {
    const client = await connect(config, { capabilities: CHANNEL_CAPABLE });
    try {
      process.env['NODE_ENV'] = nodeEnv;
      const result = await client.callTool('channel-reply', { channel_name: channelName, text: 'hello' });
      return { text: textOf(result), isError: (result as { isError?: boolean }).isError };
    } finally {
      process.env['NODE_ENV'] = NODE_ENV;
      await client.close();
    }
  }

  it('gives an error id in place of the text of an internal error in production', async () => {
    const { text, isError } = await replyTo('broken-chat', 'production');

    expect(isError).toBe(true);
    expect(text).toContain('Failed to send reply to channel "broken-chat"');
    expect(text).toMatch(/error ID: err_[0-9a-f]+/);
    expect(text).not.toContain('10.0.0.7');
  });

  it('gives the text in development, and that of a public error in production too', async () => {
    expect((await replyTo('broken-chat', 'development')).text).toContain('connect ECONNREFUSED 10.0.0.7');
    expect((await replyTo('muted-chat', 'production')).text).toContain('This chat is muted until noon');
  });
});

describe('channel-reply without a session', () => {
  const strict: FrontMcpConfigInput = { ...config, channels: { enabled: true, replyRequiresSubscription: true } };
  const reply = { channel_name: 'support-chat', text: 'From a listener', meta: { chat_id: 'c-9' } };

  async function replyOver20260728(input: FrontMcpConfigInput) {
    const { handler, instance } = await createTestFetchServer(input);
    try {
      const { message } = await rpc20260728(handler, 'tools/call', { name: 'channel-reply', arguments: reply });
      return textOf(message.result);
    } finally {
      await instance.shutdown();
    }
  }

  it('replies for a 2026-07-28 request by default, as before', async () => {
    expect(await replyOver20260728(config)).toContain('successfully');
    expect(replies.map((entry) => entry.text)).toEqual(['From a listener']);
  });

  it('refuses a 2026-07-28 request with channels.replyRequiresSubscription', async () => {
    expect(await replyOver20260728(strict)).toBe(
      'Error: Channel "support-chat" not found among the channels this session is subscribed to.',
    );
    expect(replies).toEqual([]);
  });

  it("replies for the owner's in-process call by default, and refuses it with the option", async () => {
    const lenient = await FrontMcpInstance.createDirect(config);
    const refusing = await FrontMcpInstance.createDirect(strict);
    try {
      expect((await lenient.callTool('channel-reply', reply)).isError).toBeFalsy();
      expect((await refusing.callTool('channel-reply', reply)).isError).toBe(true);
      expect(replies).toHaveLength(1);
    } finally {
      await lenient.dispose();
      await refusing.dispose();
    }
  });
});

describe('channel-reply startup warning', () => {
  async function warningsFor(input: FrontMcpConfigInput): Promise<string[]> {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const instance = await FrontMcpInstance.createForGraph({ ...input, logging: { level: LogLevel.Warn } });
      await instance.shutdown();
      return warn.mock.calls
        .map((args) => args.map(String).join(' '))
        .filter((line) => line.includes('replyRequiresSubscription'));
    } finally {
      warn.mockRestore();
    }
  }

  it('warns once that session-less requests can reply, naming the option', async () => {
    const warnings = await warningsFor(config);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('any two-way channel');
  });

  it('says nothing with the option set', async () => {
    expect(await warningsFor({ ...config, channels: { enabled: true, replyRequiresSubscription: true } })).toEqual([]);
  });
});
