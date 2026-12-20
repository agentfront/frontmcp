/**
 * E2E: `channel-reply` over HTTP. A session replies only through a channel it is subscribed to: a client that declared
 * `claude/channel` at initialize replies; one that did not is refused, nothing reaches the channel, and the answer
 * lists no channel names. A 2026-07-28 request, which has no session, replies as before unless the server sets
 * `channels.replyRequiresSubscription`.
 */
import { expect, test } from '@frontmcp/testing';

interface ReplyLog {
  replies: Array<{ reply: string }>;
}

const REFUSAL = 'Error: Channel "chat-bridge" not found among the channels this session is subscribed to.';

/** `channel-reply` as a 2026-07-28 request: no initialize, no session. */
async function replyWithoutSession(baseUrl: string, text: string): Promise<string> {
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

  test('replies for a session that declared claude/channel', async ({ server }) => {
    const client = await server
      .createClientBuilder()
      .withCapabilities({ experimental: { 'claude/channel': {} } })
      .withPublicMode()
      .buildAndConnect();
    try {
      const result = await client.tools.call('channel-reply', {
        channel_name: 'chat-bridge',
        text: 'Reply from a subscribed session',
        meta: { chat_id: 'subscribed-chat' },
      });

      expect(result).toBeSuccessful();
      const log = (await client.tools.call('list-reply-log', {})).json<ReplyLog>();
      expect(log.replies.map((entry) => entry.reply)).toContain('Reply from a subscribed session');
    } finally {
      await client.disconnect();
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

  test('replies for a 2026-07-28 request by default, as before', async ({ server, mcp }) => {
    expect(await replyWithoutSession(server.info.baseUrl, 'Reply from a listener')).toContain('successfully');

    const log = (await mcp.tools.call('list-reply-log', {})).json<ReplyLog>();
    expect(log.replies.map((entry) => entry.reply)).toContain('Reply from a listener');
  });
});

test.describe('channel-reply over HTTP without a session, with channels.replyRequiresSubscription', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-channels/src/reply-strict.main.ts',
    project: 'demo-e2e-channels',
    publicMode: true,
  });

  test('refuses a 2026-07-28 request, and nothing is sent', async ({ server, mcp }) => {
    expect(await replyWithoutSession(server.info.baseUrl, 'Refused listener reply')).toBe(REFUSAL);

    const log = (await mcp.tools.call('list-reply-log', {})).json<ReplyLog>();
    expect(log.replies.map((entry) => entry.reply)).not.toContain('Refused listener reply');
  });
});
