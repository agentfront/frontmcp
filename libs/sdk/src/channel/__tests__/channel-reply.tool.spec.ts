/**
 * The `channel-reply` tool: a session replies only to a message it received, named by that message's `reply_token`,
 * and `onReply()` gets that message's `meta`, so a caller cannot write to a destination of its own choosing or through
 * a channel it was never told. A request without a session (MCP 2026-07-28, an in-process call) is refused unless
 * `channels.replyRequiresSubscription` is `false`. A refusal names no other channel. An error of `onReply()` is
 * answered as the error of any tool is.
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
import type { DirectClient } from '../../direct';
import { connect } from '../../direct/connect';
import { PublicMcpError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type SessionCaller } from '../../notification/notification.service';
import { type Scope } from '../../scope/scope.instance';

const replies: Array<{ channel: string; text: string; meta?: Record<string, string> }> = [];
/** A reply that does not go out. */
const UNSENT = 'unsent';

function twoWayChannel(name: string) {
  @Channel({ name, source: { type: 'manual' }, twoWay: true })
  class TwoWayChannel extends ChannelContext {
    async onEvent(payload: unknown): Promise<ChannelNotification> {
      return { content: String(payload) };
    }

    override async onReply(text: string, meta?: Record<string, string>): Promise<void> {
      if (text === UNSENT) throw new PublicMcpError('The chat is offline', 'CHAT_OFFLINE', 503);
      replies.push({ channel: name, text, meta });
    }
  }
  return TwoWayChannel;
}

@Channel({ name: 'status', source: { type: 'manual' } })
class StatusChannel extends ChannelContext {
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    return { content: String(payload) };
  }
}

@App({ id: 'chat', name: 'Chat', channels: [twoWayChannel('support-chat'), twoWayChannel('ops-chat'), StatusChannel] })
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

type Sent = { content: string; meta: Record<string, string> };

/** A server with one client that declared channels, and the channel messages that client received. */
async function serveClient(input: FrontMcpConfigInput = config) {
  const direct = await FrontMcpInstance.createDirect(input);
  const scope = (direct as unknown as { servedScope: Scope }).servedScope;
  const client: DirectClient = await direct.connect({ capabilities: CHANNEL_CAPABLE });
  const received: Sent[] = [];
  client.onNotification((notification) => {
    if (notification.method === 'notifications/claude/channel') received.push(notification.params as Sent);
  });
  const close = async () => {
    await client.close();
    await direct.dispose();
  };
  return { direct, scope, client, received, close };
}

/** Register a session that captures its channel messages, subscribed to `channels`. */
function fakeSession(scope: Scope, sessionId: string, channels: string[]): Sent[] {
  const received: Sent[] = [];
  const notification = (message: { method: string; params: Sent }) => {
    if (message.method === 'notifications/claude/channel') received.push(message.params);
  };
  scope.notifications.registerServer(sessionId, { notification, request: async () => ({}) } as never);
  scope.notifications.setClientCapabilities(sessionId, CHANNEL_CAPABLE);
  scope.notifications.subscribeAllChannels(sessionId, channels);
  return received;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe('channel-reply', () => {
  it("replies to a message the session received, with that message's meta", async () => {
    const { scope, client, received, close } = await serveClient();
    try {
      await scope.channelNotifications!.send('support-chat', 'Where is my order?', { chat_id: 'c-1' });
      await settle();
      const reply_token = received[0].meta['reply_token'];

      const result = await client.callTool('channel-reply', {
        channel_name: 'support-chat',
        text: 'On it',
        reply_token,
        meta: { chat_id: 'someone-else' },
      });

      expect(reply_token).toEqual(expect.any(String));
      expect(textOf(result)).toContain('successfully');
      expect(replies).toEqual([
        { channel: 'support-chat', text: 'On it', meta: { chat_id: 'c-1', source: 'support-chat' } },
      ]);
    } finally {
      await close();
    }
  });

  it('takes the reply of the client that received the message, also while another one has its session', async () => {
    const { scope, client, received, close } = await serveClient();
    try {
      await scope.channelNotifications!.send('support-chat', 'Where is my order?', { chat_id: 'c-1' });
      await settle();
      const reply_token = received[0].meta['reply_token'];
      const [{ sessionId }] = scope.notifications.getChannelCapableSessions();
      fakeSession(scope, sessionId, ['support-chat']);

      const result = await client.callTool('channel-reply', {
        channel_name: 'support-chat',
        text: 'On it',
        reply_token,
      });

      expect(replies.map(({ meta }) => meta)).toEqual([{ chat_id: 'c-1', source: 'support-chat' }]);
      expect(textOf(result)).toContain('successfully');
    } finally {
      await close();
    }
  });

  it('keeps the newest 256 tokens of a connection, one that is given back among them', async () => {
    const { scope, close } = await serveClient();
    try {
      const received = fakeSession(scope, 'desk', ['support-chat']);
      const send = async (count: number) => {
        for (let i = 0; i < count; i++) await scope.channelNotifications!.send('support-chat', `Message ${i}`);
      };
      const take = (index: number) =>
        scope.channelNotifications?.takeAnswered('desk', 'support-chat', received[index].meta['reply_token']);
      await send(256);
      const [first, second] = [take(0), take(1)];
      await send(2);

      first?.giveBack();
      second?.giveBack();

      expect(scope.notifications.getRegisteredServer('desk')?.replyTokens?.size).toBe(256);
      expect([0, 1, 2, 3, 4].map((index) => take(index)?.content)).toEqual([
        'Message 0',
        'Message 1',
        undefined,
        undefined,
        'Message 4',
      ]);
    } finally {
      await close();
    }
  });

  it('takes no reply to a message from before the connection went on for another caller', async () => {
    const { scope, close } = await serveClient();
    try {
      const received: Sent[] = [];
      const server = { notification: ({ params }: { params: Sent }) => received.push(params) } as never;
      scope.notifications.enterSession('desk', server, { scopes: [] });
      scope.notifications.setClientCapabilities('desk', CHANNEL_CAPABLE, server);
      scope.notifications.subscribeAllChannels('desk', ['support-chat'], server);
      await scope.channelNotifications!.send('support-chat', 'Where is my order?', { chat_id: 'c-1' });
      await settle();
      const reply_token = received[0].meta['reply_token'];
      const answered = (sessionId: string) => {
        const message = scope.channelNotifications?.takeAnswered(sessionId, 'support-chat', reply_token, server);
        message?.giveBack();
        return message?.content;
      };
      expect(answered('desk')).toBe('Where is my order?');

      scope.notifications.moveSession('desk', 'desk-of-the-next', server);

      expect(['desk', 'desk-of-the-next'].map(answered)).toEqual([undefined, undefined]);
      scope.notifications.unregisterServer('desk-of-the-next', server);
    } finally {
      await close();
    }
  });

  it('takes one reply to a message, and another try after onReply() failed', async () => {
    const { scope, client, received, close } = await serveClient();
    try {
      await scope.channelNotifications!.send('support-chat', 'Where is my order?', { chat_id: 'c-1' });
      await settle();
      const { reply_token } = received[0].meta;
      const reply = async (text: string) =>
        textOf(await client.callTool('channel-reply', { channel_name: 'support-chat', text, reply_token }));

      expect(await reply(UNSENT)).toContain('The chat is offline');
      expect(await reply('On it')).toContain('successfully');
      expect(await reply('And another')).toContain('each message is answered once');
      expect(replies.map(({ text }) => text)).toEqual(['On it']);
    } finally {
      await close();
    }
  });

  it.each([
    ['an anonymous client signs in', { scopes: [] }, { user: { sub: 'ada' }, scopes: [] }, undefined],
    ['the client signs in as somebody else', { user: { sub: 'ada' } }, { user: { sub: 'bob' } }, undefined],
    ['the client renews its token', { user: { sub: 'ada', exp: 1 } }, { user: { sub: 'ada', exp: 2 } }, 'Order?'],
  ] as Array<[string, SessionCaller, SessionCaller, string | undefined]>)(
    'a message is answered by the caller it was sent to: %s',
    async (_what, before, after, content) => {
      const { scope, close } = await serveClient();
      try {
        const received = fakeSession(scope, 'desk', ['support-chat']);
        scope.notifications.setCaller('desk', before);
        await scope.channelNotifications!.send('support-chat', 'Order?', { chat_id: 'c-1' });
        await settle();
        scope.notifications.setCaller('desk', after);

        const { reply_token } = received[0].meta;
        expect(scope.channelNotifications?.takeAnswered('desk', 'support-chat', reply_token)?.content).toBe(content);
      } finally {
        await close();
      }
    },
  );

  it('refuses a reply without a reply_token, and nothing is sent', async () => {
    const { client, close } = await serveClient();
    try {
      const result = await client.callTool('channel-reply', {
        channel_name: 'support-chat',
        text: 'Sent as the bot to someone else',
        meta: { chat_id: 'another-chat' },
      });

      expect(textOf(result)).toContain('reply_token names no message of channel "support-chat"');
      expect(replies).toEqual([]);
    } finally {
      await close();
    }
  });

  it("refuses another session's reply_token", async () => {
    const { scope, client, close } = await serveClient();
    try {
      const othersMessages = fakeSession(scope, 'other-session', ['support-chat']);
      await scope.channelNotifications!.send('support-chat', 'Private question', { chat_id: 'c-2' });
      await settle();
      const reply_token = othersMessages[0].meta['reply_token'];

      const result = await client.callTool('channel-reply', { channel_name: 'support-chat', text: 'x', reply_token });

      expect(textOf(result)).toContain('reply_token names no message');
      expect(replies).toEqual([]);
    } finally {
      await close();
    }
  });

  it('refuses a reply_token of another channel', async () => {
    const { scope, client, received, close } = await serveClient();
    try {
      await scope.channelNotifications!.send('ops-chat', 'Ops question', { chat_id: 'ops-1' });
      await settle();
      const reply_token = received[0].meta['reply_token'];

      const result = await client.callTool('channel-reply', { channel_name: 'support-chat', text: 'x', reply_token });

      expect(textOf(result)).toContain('reply_token names no message');
      expect(replies).toEqual([]);
    } finally {
      await close();
    }
  });

  it('gives each session its own reply_token for one message', async () => {
    const { scope, received, close } = await serveClient();
    try {
      const othersMessages = fakeSession(scope, 'other-session', ['support-chat']);
      await scope.channelNotifications!.send('support-chat', 'Broadcast', { chat_id: 'c-3' });
      await settle();

      expect(received[0].meta['reply_token']).not.toEqual(othersMessages[0].meta['reply_token']);
    } finally {
      await close();
    }
  });

  it('sends no reply_token with a message of a one-way channel', async () => {
    const { scope, received, close } = await serveClient();
    try {
      await scope.channelNotifications!.send('status', 'All good', { reply_token: 'forged' });
      await settle();

      expect(received).toEqual([{ content: 'All good', meta: { source: 'status' } }]);
    } finally {
      await close();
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

describe('channel-reply without a session', () => {
  const lenient: FrontMcpConfigInput = { ...config, channels: { enabled: true, replyRequiresSubscription: false } };
  const strict: FrontMcpConfigInput = { ...config, channels: { enabled: true, replyRequiresSubscription: true } };
  const reply = { channel_name: 'support-chat', text: 'From a listener', meta: { chat_id: 'c-9' } };
  const NOT_FOUND = 'Error: Channel "support-chat" not found among the channels this session is subscribed to.';

  async function replyOver20260728(input: FrontMcpConfigInput) {
    const { handler, instance } = await createTestFetchServer(input);
    try {
      const { message } = await rpc20260728(handler, 'tools/call', { name: 'channel-reply', arguments: reply });
      return textOf(message.result);
    } finally {
      await instance.shutdown();
    }
  }

  it('refuses a 2026-07-28 request by default, and with replyRequiresSubscription: true', async () => {
    expect(await replyOver20260728(config)).toBe(NOT_FOUND);
    expect(await replyOver20260728(strict)).toBe(NOT_FOUND);
    expect(replies).toEqual([]);
  });

  it('replies for a 2026-07-28 request with its own meta with replyRequiresSubscription: false', async () => {
    expect(await replyOver20260728(lenient)).toContain('successfully');
    expect(replies).toEqual([{ channel: 'support-chat', text: 'From a listener', meta: { chat_id: 'c-9' } }]);
  });

  it("refuses the owner's in-process call by default, and replies with replyRequiresSubscription: false", async () => {
    const refusing = await FrontMcpInstance.createDirect(config);
    const allowing = await FrontMcpInstance.createDirect(lenient);
    try {
      expect((await refusing.callTool('channel-reply', reply)).isError).toBe(true);
      expect((await allowing.callTool('channel-reply', reply)).isError).toBeFalsy();
      expect(replies).toHaveLength(1);
    } finally {
      await refusing.dispose();
      await allowing.dispose();
    }
  });
});

describe('channel-reply when onReply() throws', () => {
  const nodeEnv = process.env['NODE_ENV'];
  let failure: Error;

  @Channel({ name: 'pager', source: { type: 'manual' }, twoWay: true })
  class PagerChannel extends ChannelContext {
    async onEvent(payload: unknown): Promise<ChannelNotification> {
      return { content: String(payload) };
    }

    override async onReply(): Promise<void> {
      throw failure;
    }
  }

  @App({ id: 'duty', name: 'Duty', channels: [PagerChannel] })
  class DutyApp {}

  afterEach(() => {
    process.env['NODE_ENV'] = nodeEnv;
  });

  async function answerInProduction(error: Error) {
    failure = error;
    const { handler, instance } = await createTestFetchServer({
      info: { name: 'channel-reply', version: '1.0.0' },
      apps: [DutyApp],
      channels: { enabled: true, replyRequiresSubscription: false },
    });
    process.env['NODE_ENV'] = 'production';
    try {
      const { message } = await rpc20260728(handler, 'tools/call', {
        name: 'channel-reply',
        arguments: { channel_name: 'pager', text: 'on it' },
      });
      return message.result as { isError?: boolean; _meta: Record<string, unknown> };
    } finally {
      await instance.shutdown();
    }
  }

  it('answers the message of a PublicMcpError', async () => {
    const answer = await answerInProduction(new PublicMcpError('The chat is closed', 'CHAT_CLOSED', 409));

    expect(answer.isError).toBe(true);
    expect(textOf(answer)).toBe('The chat is closed');
    expect(answer._meta['code']).toBe('CHAT_CLOSED');
  });

  it('answers any other error with its error id in production', async () => {
    const answer = await answerInProduction(new Error('no route to the pager service'));

    expect(answer.isError).toBe(true);
    expect(answer._meta['errorId']).toMatch(/^err_/);
    expect(textOf(answer)).toBe(
      `Internal FrontMCP error. Please contact support with error ID: ${answer._meta['errorId']}`,
    );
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

  it('says nothing by default, or with the option true', async () => {
    expect(await warningsFor(config)).toEqual([]);
    expect(await warningsFor({ ...config, channels: { enabled: true, replyRequiresSubscription: true } })).toEqual([]);
  });

  it('warns once with the option false that session-less requests can reply', async () => {
    const warnings = await warningsFor({ ...config, channels: { enabled: true, replyRequiresSubscription: false } });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('any two-way channel');
  });
});
