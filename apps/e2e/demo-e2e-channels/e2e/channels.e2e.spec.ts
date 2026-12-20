/**
 * E2E Tests for Channels via Direct Server API
 *
 * Tests the channel system: registration, capabilities, notifications,
 * app-event sources, two-way reply, and manual push.
 */

import { DirectMcpServer, FrontMcpInstance } from '@frontmcp/sdk';

import { serverConfig } from '../src/config';

type ChannelMessage = { content: string; meta: Record<string, string> };
type ToolResult = { isError?: boolean; content?: unknown };

/** A client that declared channels, and the channel messages it received. */
async function channelClient(server: DirectMcpServer) {
  const client = await server.connect({ capabilities: { experimental: { 'claude/channel': {} } } });
  const messages: ChannelMessage[] = [];
  client.onNotification((notification) => {
    if (notification.method === 'notifications/claude/channel') messages.push(notification.params as ChannelMessage);
  });
  return { client, messages };
}

/** Wait for fire-and-forget channel deliveries. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

function textOf(result: ToolResult): string | undefined {
  return (result.content as Array<{ type: string; text?: string }>)?.find((c) => c.type === 'text')?.text;
}

function replyTokenOf(messages: ChannelMessage[], content: string): string | undefined {
  return messages.find((message) => message.content === content)?.meta['reply_token'];
}

describe('Channels E2E', () => {
  let server: DirectMcpServer;

  beforeEach(async () => {
    server = await FrontMcpInstance.createDirect(serverConfig);
  });

  afterEach(async () => {
    await server.dispose();
  });

  // ─── Registration & Discovery ─────────────────────────────────

  describe('Channel Registration', () => {
    it('should register all declared channels', async () => {
      const tools = await server.listTools();
      const toolNames = tools.tools.map((t: { name: string }) => t.name);

      // Helper tools should be registered
      expect(toolNames).toContain('emit-app-event');
      expect(toolNames).toContain('send-channel-notification');
      expect(toolNames).toContain('list-reply-log');
    });

    it('should register channel-reply tool for two-way channels', async () => {
      const tools = await server.listTools();
      const toolNames = tools.tools.map((t: { name: string }) => t.name);

      // channel-reply auto-registered because chat-bridge has twoWay: true
      expect(toolNames).toContain('channel-reply');
    });

    it('should advertise experimental channel capability', async () => {
      // The server capabilities are set during initialization.
      // We verify by checking the initialize response (via the server info).
      // The DirectMcpServer wraps initialization, so we verify indirectly
      // by confirming tools that depend on channels being enabled exist.
      const tools = await server.listTools();
      const toolNames = tools.tools.map((t: { name: string }) => t.name);
      expect(toolNames).toContain('channel-reply');
    });
  });

  // ─── App Event Source ─────────────────────────────────────────

  describe('App Event Source', () => {
    it('should emit app event via ChannelEventBus', async () => {
      const result = await server.callTool('emit-app-event', {
        event: 'app:error',
        payload: {
          message: 'Connection timeout',
          level: 'critical',
          code: 'CONN_TIMEOUT',
        },
      });

      expect(result.isError).not.toBe(true);
      const text = (result.content as Array<{ type: string; text?: string }>)?.find((c) => c.type === 'text')?.text;
      expect(text).toBeDefined();
      const data = JSON.parse(text!);
      expect(data.emitted).toBe(true);
      expect(data.event).toBe('app:error');
    });
  });

  // ─── Manual Push ──────────────────────────────────────────────

  describe('Manual Channel Push', () => {
    it('should send notification via ChannelNotificationService', async () => {
      const result = await server.callTool('send-channel-notification', {
        channelName: 'status-updates',
        content: 'Server maintenance starting in 5 minutes',
        meta: { level: 'warning' },
      });

      expect(result.isError).not.toBe(true);
      const text = (result.content as Array<{ type: string; text?: string }>)?.find((c) => c.type === 'text')?.text;
      expect(text).toBeDefined();
      const data = JSON.parse(text!);
      expect(data.sent).toBe(true);
      expect(data.channelName).toBe('status-updates');
    });
  });

  // ─── Two-Way Communication ────────────────────────────────────

  describe('Two-Way Reply', () => {
    it("replies to a chat-bridge message the session received, with that message's chat", async () => {
      const { client, messages } = await channelClient(server);
      await client.callTool('send-channel-notification', {
        channelName: 'chat-bridge',
        content: 'Alice: hello',
        meta: { chat_id: 'test-chat-123' },
      });
      await settle();
      const reply_token = replyTokenOf(messages, 'Alice: hello');

      const result = (await client.callTool('channel-reply', {
        channel_name: 'chat-bridge',
        text: 'Hello from Claude!',
        reply_token,
        meta: { chat_id: 'someone-else' },
      })) as ToolResult;

      expect(reply_token).toEqual(expect.any(String));
      expect(result.isError).not.toBe(true);
      expect(textOf(result)).toContain('successfully');
      const log = JSON.parse(textOf((await server.callTool('list-reply-log', {})) as ToolResult)!);
      const lastReply = log.replies[log.replies.length - 1];
      expect(lastReply.reply).toBe('Hello from Claude!');
      expect(lastReply.meta.chat_id).toBe('test-chat-123');
      await client.close();
    });

    it('refuses a reply without a reply_token', async () => {
      const { client } = await channelClient(server);

      const result = (await client.callTool('channel-reply', {
        channel_name: 'chat-bridge',
        text: 'To a chat of my choosing',
        meta: { chat_id: 'chat-456' },
      })) as ToolResult;

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('reply_token names no message');
      await client.close();
    });

    it('refuses a reply from a call without a session', async () => {
      const result = await server.callTool('channel-reply', {
        channel_name: 'chat-bridge',
        text: 'No session',
        meta: { chat_id: 'chat-456' },
      });

      expect(result.isError).toBe(true);
      expect(textOf(result as ToolResult)).toContain('not found');
    });

    it('should reject reply to non-existent channel', async () => {
      const { client } = await channelClient(server);
      const result = (await client.callTool('channel-reply', {
        channel_name: 'nonexistent-channel',
        text: 'This should fail',
      })) as ToolResult;

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('not found');
      await client.close();
    });

    it('should reject reply to one-way channel', async () => {
      const { client } = await channelClient(server);
      const result = (await client.callTool('channel-reply', {
        channel_name: 'deploy-alerts',
        text: 'This should fail - one-way only',
      })) as ToolResult;

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('does not support replies');
      await client.close();
    });
  });

  // ─── Service Connector (WhatsApp-like pattern) ─────────────────

  describe('Service Connector', () => {
    it('should register channel-contributed send-message tool', async () => {
      const tools = await server.listTools();
      const toolNames = tools.tools.map((t: { name: string }) => t.name);

      // send-message tool declared in MessagingServiceChannel.tools
      expect(toolNames).toContain('send-message');
    });

    it('should send outbound message via channel tool', async () => {
      const result = await server.callTool('send-message', {
        to: '+1234567890',
        text: 'Hello from Claude!',
      });

      expect(result.isError).not.toBe(true);
      const text = (result.content as Array<{ type: string; text?: string }>)?.find((c) => c.type === 'text')?.text;
      expect(text).toBeDefined();
      const data = JSON.parse(text!);
      expect(data.sent).toBe(true);
      expect(data.to).toBe('+1234567890');
    });

    it('should track sent messages', async () => {
      // Send a message first
      await server.callTool('send-message', {
        to: '+9876543210',
        text: 'Test outbound message',
      });

      const logResult = await server.callTool('list-sent-messages', {});
      expect(logResult.isError).not.toBe(true);
      const text = (logResult.content as Array<{ type: string; text?: string }>)?.find((c) => c.type === 'text')?.text;
      const data = JSON.parse(text!);
      expect(data.count).toBeGreaterThanOrEqual(1);

      const last = data.messages[data.messages.length - 1];
      expect(last.to).toBe('+9876543210');
      expect(last.text).toBe('Test outbound message');
    });

    it('should simulate incoming message through service connector', async () => {
      const result = await server.callTool('simulate-incoming', {
        from: 'Alice',
        text: 'Can you review my PR?',
        chatId: 'chat-789',
      });

      expect(result.isError).not.toBe(true);
      const text = (result.content as Array<{ type: string; text?: string }>)?.find((c) => c.type === 'text')?.text;
      const data = JSON.parse(text!);
      expect(data.simulated).toBe(true);
    });

    it('should reply through service connector and record in sent messages', async () => {
      const { client, messages } = await channelClient(server);
      await client.callTool('simulate-incoming', { from: 'Alice', text: 'Can you review my PR?', chatId: 'chat-789' });
      await settle();

      const replyResult = await client.callTool('channel-reply', {
        channel_name: 'messaging-service',
        text: 'Sure, I will review it now!',
        reply_token: replyTokenOf(messages, 'Alice: Can you review my PR?'),
      });
      await client.close();

      expect(replyResult.isError).not.toBe(true);

      // Verify the reply was recorded as a sent message
      const logResult = await server.callTool('list-sent-messages', {});
      const text = (logResult.content as Array<{ type: string; text?: string }>)?.find((c) => c.type === 'text')?.text;
      const data = JSON.parse(text!);

      const replyMsg = data.messages.find((m: { text: string }) => m.text === 'Sure, I will review it now!');
      expect(replyMsg).toBeDefined();
      expect(replyMsg.to).toBe('chat-789');
    });

    it('should support full bidirectional conversation flow', async () => {
      const { client, messages } = await channelClient(server);
      // Step 1: Claude sends a message via the send-message tool
      const sendResult = await client.callTool('send-message', {
        to: 'Bob',
        text: 'Hi Bob, I need the deploy logs',
      });
      expect(sendResult.isError).not.toBe(true);

      // Step 2: Bob replies (simulated incoming)
      const incomingResult = await client.callTool('simulate-incoming', {
        from: 'Bob',
        text: 'Here are the logs: https://ci.example.com/logs/123',
        chatId: 'bob-chat',
      });
      expect(incomingResult.isError).not.toBe(true);
      await settle();

      // Step 3: Claude answers Bob's message via channel-reply
      const replyResult = await client.callTool('channel-reply', {
        channel_name: 'messaging-service',
        text: 'Thanks Bob, I see the issue now.',
        reply_token: replyTokenOf(messages, 'Bob: Here are the logs: https://ci.example.com/logs/123'),
      });
      expect(replyResult.isError).not.toBe(true);
      await client.close();

      // Verify full conversation recorded in sent messages
      const logResult = await server.callTool('list-sent-messages', {});
      const text = (logResult.content as Array<{ type: string; text?: string }>)?.find((c) => c.type === 'text')?.text;
      const data = JSON.parse(text!);
      const msgs = data.messages as Array<{ to: string; text: string }>;

      expect(msgs.some((m) => m.to === 'Bob' && m.text.includes('deploy logs'))).toBe(true);
      expect(msgs.some((m) => m.to === 'bob-chat' && m.text.includes('Thanks Bob'))).toBe(true);
    });
  });

  // ─── Multiple Channels ────────────────────────────────────────

  describe('Multiple Channels', () => {
    it('should handle events across different source types', async () => {
      // Emit app event (app-event source)
      const eventResult = await server.callTool('emit-app-event', {
        event: 'app:error',
        payload: { message: 'Test error', level: 'error' },
      });
      expect(eventResult.isError).not.toBe(true);

      // Send manual notification (manual source)
      const manualResult = await server.callTool('send-channel-notification', {
        channelName: 'status-updates',
        content: 'All systems operational',
      });
      expect(manualResult.isError).not.toBe(true);

      // Reply to chat bridge (webhook source, two-way)
      const { client, messages } = await channelClient(server);
      await client.callTool('send-channel-notification', {
        channelName: 'chat-bridge',
        content: 'Carol: status?',
        meta: { chat_id: 'multi-test' },
      });
      await settle();
      const replyResult = await client.callTool('channel-reply', {
        channel_name: 'chat-bridge',
        text: 'Acknowledged',
        reply_token: replyTokenOf(messages, 'Carol: status?'),
      });
      expect(replyResult.isError).not.toBe(true);
      await client.close();
    });
  });
});
