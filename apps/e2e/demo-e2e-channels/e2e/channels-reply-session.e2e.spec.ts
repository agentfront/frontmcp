/**
 * E2E: `channel-reply` over HTTP. A session replies only to a message it received, named by the message's
 * `reply_token`, and the channel gets that message's `meta`: a client that declared `claude/channel` replies with the
 * token of a message it was sent; without one, with another session's, or without the capability it is refused,
 * nothing reaches the channel, and the answer lists no channel names. A 2026-07-28 request, which has no session, is
 * refused unless the server sets `channels.replyRequiresSubscription: false`.
 */
import { expect, test, type McpTestClient, type ServerFixture } from '@frontmcp/testing';

interface ReplyLog {
  replies: Array<{ reply: string; meta?: Record<string, string> }>;
}

/** Have the server send a chat-bridge message, and return the reply_token the client received with it. */
async function chatMessageToken(client: McpTestClient, content: string, chatId: string): Promise<string> {
  const collector = client.notifications.collect();
  await client.tools.call('send-channel-notification', {
    channelName: 'chat-bridge',
    content,
    meta: { chat_id: chatId },
  });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const message = collector.received.find(
      (entry) =>
        entry.method === 'notifications/claude/channel' && (entry.params as { content?: string })?.content === content,
    );
    const token = (message?.params as { meta?: Record<string, string> } | undefined)?.meta?.['reply_token'];
    if (token) return token;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`no chat-bridge message "${content}" arrived`);
}

const REFUSAL = 'Error: Channel "chat-bridge" not found among the channels this session is subscribed to.';

/** `channel-reply` as a 2026-07-28 request: no initialize, no session. */
async function replyWithoutSession(baseUrl: string, text: string): Promise<string> {
  // A 2026-07-28 request carries its own meta: only a server that allows replies without a session uses it
  const response = await fetch(`${baseUrl}/`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': 'channel-reply',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'channel-reply',
        arguments: { channel_name: 'chat-bridge', text, meta: { chat_id: 'listener-chat' } },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'e2e', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': { experimental: { 'claude/channel': {} } },
        },
      },
    }),
  });
  const raw = await response.text();
  const json = raw.trimStart().startsWith('{')
    ? raw
    : raw
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .join('');
  const result = (JSON.parse(json) as { result?: { content?: Array<{ text?: string }> } }).result;
  return (result?.content ?? []).map((part) => part.text ?? '').join('');
}

test.describe('channel-reply over HTTP', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-channels/src/main.ts',
    project: 'demo-e2e-channels',
    publicMode: true,
  });

  function channelClient(server: ServerFixture): Promise<McpTestClient> {
    return server
      .createClientBuilder()
      .withCapabilities({ experimental: { 'claude/channel': {} } })
      .withPublicMode()
      .buildAndConnect();
  }

  test("replies to a message the session received, with that message's chat", async ({ server }) => {
    const client = await channelClient(server);
    try {
      const reply_token = await chatMessageToken(client, 'Frank: are you there?', 'subscribed-chat');

      const result = await client.tools.call('channel-reply', {
        channel_name: 'chat-bridge',
        text: 'Reply from a subscribed session',
        reply_token,
        meta: { chat_id: 'someone-else' },
      });

      expect(result).toBeSuccessful();
      const log = (await client.tools.call('list-reply-log', {})).json<ReplyLog>();
      const reply = log.replies.find((entry) => entry.reply === 'Reply from a subscribed session');
      expect(reply?.meta?.['chat_id']).toBe('subscribed-chat');
    } finally {
      await client.disconnect();
    }
  });

  test('refuses a reply without a reply_token, or with the token another session received', async ({ server }) => {
    const client = await channelClient(server);
    const other = await channelClient(server);
    try {
      const othersToken = await chatMessageToken(other, 'Grace: private', 'grace-chat');

      const withoutToken = await client.tools.call('channel-reply', {
        channel_name: 'chat-bridge',
        text: 'Reply without a token',
        meta: { chat_id: 'someone-else' },
      });
      const withOthersToken = await client.tools.call('channel-reply', {
        channel_name: 'chat-bridge',
        text: 'Reply with a token of another session',
        reply_token: othersToken,
      });

      expect(withoutToken).toBeError();
      expect(withOthersToken).toBeError();
      expect(withOthersToken.text()).toContain('reply_token names no message of channel "chat-bridge"');
      const log = (await client.tools.call('list-reply-log', {})).json<ReplyLog>();
      const sent = log.replies.map((entry) => entry.reply);
      expect(sent).not.toContain('Reply without a token');
      expect(sent).not.toContain('Reply with a token of another session');
    } finally {
      await client.disconnect();
      await other.disconnect();
    }
  });

  test('refuses a session that is not subscribed, and names no channel', async ({ mcp }) => {
    const result = await mcp.tools.call('channel-reply', {
      channel_name: 'chat-bridge',
      text: 'Reply from an unsubscribed session',
      meta: { chat_id: 'someone-else' },
    });

    expect(result).toBeError();
    expect(result.text()).toBe(REFUSAL);
    const log = (await mcp.tools.call('list-reply-log', {})).json<ReplyLog>();
    expect(log.replies.map((entry) => entry.reply)).not.toContain('Reply from an unsubscribed session');
  });
});

test.describe('channel-reply over HTTP without a session', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-channels/src/main.ts',
    project: 'demo-e2e-channels',
    publicMode: true,
  });

  test('refuses a 2026-07-28 request by default, and nothing is sent', async ({ server, mcp }) => {
    expect(await replyWithoutSession(server.info.baseUrl, 'Refused listener reply')).toBe(REFUSAL);

    const log = (await mcp.tools.call('list-reply-log', {})).json<ReplyLog>();
    expect(log.replies.map((entry) => entry.reply)).not.toContain('Refused listener reply');
  });
});

test.describe('channel-reply over HTTP without a session, with channels.replyRequiresSubscription: false', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-channels/src/reply-open.main.ts',
    project: 'demo-e2e-channels',
    publicMode: true,
  });

  test('replies for a 2026-07-28 request with its own meta', async ({ server, mcp }) => {
    expect(await replyWithoutSession(server.info.baseUrl, 'Reply from a listener')).toContain('successfully');

    const log = (await mcp.tools.call('list-reply-log', {})).json<ReplyLog>();
    const reply = log.replies.find((entry) => entry.reply === 'Reply from a listener');
    expect(reply?.meta?.['chat_id']).toBe('listener-chat');
  });
});
