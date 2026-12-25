---
name: channel-two-way
description: Build two-way chat bridges connecting WhatsApp, Telegram, Slack, and Discord to Claude Code
---

# Two-Way Channels (Chat Bridges)

Two-way channels let external users communicate with Claude Code through messaging platforms. Claude receives messages as channel events and replies using the auto-registered `channel-reply` tool.

## Architecture

1. **Incoming**: External message arrives (WhatsApp, Telegram, Slack webhook)
2. **Transform**: `onEvent()` converts to `ChannelNotification`
3. **Push**: Notification sent to Claude Code session
4. **Reply**: Claude calls `channel-reply` with the response text and the `reply_token` of the message it answers: each message of a two-way channel carries one, minted for the session it reaches, and is answered once. `onReply()` gets the `meta` of that message, not a `meta` of the tool call, so a reply goes back to the conversation it answers. A token another session received or that is used up, or none, is refused; a session not subscribed to the channel (a client that did not declare `claude/channel` at initialize) gets `Channel "<name>" not found among the channels this session is subscribed to.` and nothing is sent. A request without a session (MCP 2026-07-28 `subscriptions/listen` clients, an in-process call) is refused; `channels: { enabled: true, replyRequiresSubscription: false }` lets it reply with a `meta` of its own, as 1.x did by default
5. **Forward**: `onReply()` sends the reply back to the external platform. If it throws, `channel-reply` answers an error result, as a tool that throws does, so Claude knows the reply did not go out and can send it again with the same token: the message of a `PublicMcpError` reaches Claude, and in production any other error is `Internal FrontMCP error` with an error ID, its message only in the server's log

## API Surface

A two-way channel sets `twoWay: true` and implements two hooks on top of the regular `ChannelContext` interface:

```typescript
@Channel({
  name: 'whatsapp',
  source: { type: 'webhook', path: '/hooks/whatsapp', verify: isFromWhatsApp }, // see the whatsapp-bridge example
  twoWay: true,
  meta: { platform: 'whatsapp' },
})
export class WhatsAppChannel extends ChannelContext {
  // Inbound: shape the external payload into a notification for Claude
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    /* see whatsapp-bridge example */
  }

  // Outbound: forward Claude's reply back to the platform.
  // `meta` carries the keys onEvent returned for the message Claude answers (chat_id, sender, ...).
  async onReply(reply: string, meta?: Record<string, string>): Promise<void> {
    /* call platform send-message API */
  }
}
```

The full WhatsApp implementation, including sender allowlisting and the WhatsApp Cloud API call, lives in [`examples/channel-two-way/whatsapp-bridge.md`](../examples/channel-two-way/whatsapp-bridge.md).

## Telegram Bot Bridge

Telegram works the same way — different webhook path, different reply API:

```typescript
@Channel({
  name: 'telegram',
  // Telegram sends the secret_token given to setWebhook in this header
  source: {
    type: 'webhook',
    path: '/hooks/telegram',
    verify: (request) => request.headers['x-telegram-bot-api-secret-token'] === process.env['TELEGRAM_WEBHOOK_SECRET'],
  },
  twoWay: true,
  meta: { platform: 'telegram' },
})
export class TelegramChannel extends ChannelContext {
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    const { body } = payload as {
      body: {
        message?: { chat: { id: number }; from: { username?: string; first_name: string; id: number }; text?: string };
      };
    };
    const msg = body.message;
    if (!msg?.text) return { content: 'Telegram: non-text update' };
    const sender = msg.from.username ?? msg.from.first_name;
    return {
      content: `${sender}: ${msg.text}`,
      meta: { chat_id: String(msg.chat.id), sender: String(msg.from.id), sender_name: sender },
    };
  }

  async onReply(reply: string, meta?: Record<string, string>): Promise<void> {
    const chatId = meta?.chat_id;
    if (!chatId) return;
    const token = process.env['TELEGRAM_BOT_TOKEN'];
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: reply }),
    });
  }
}
```

## Security Best Practices

### Sender Gating

Always validate individual sender identity, not room/group membership:

```typescript
// Good: check individual sender
if (!allowedSenders.has(senderId)) {
  return { content: 'Rejected: unverified sender', meta: { verified: 'false' } };
}

// Bad: trust anyone in a group chat
if (isGroupMember(chatId)) {
  /* dangerous */
}
```

### Webhook Signature Verification

A webhook channel must check that each request came from the platform: one with no `auth` and no `verify` refuses to start unless its source sets `public: true`. Check a platform's own signature in `source.verify`, over `request.rawBody` (the bytes the body was parsed from); a request it refuses is answered 401 before `onEvent()` runs. Use the HMAC helper from `@frontmcp/utils` so the same code runs in Node and Edge runtimes:

```typescript
import type { ChannelWebhookRequest } from '@frontmcp/sdk';
import { hmacSha256 } from '@frontmcp/utils';

function isFromWhatsApp(request: ChannelWebhookRequest): boolean {
  const header = request.headers['x-hub-signature-256'];
  const sent = Array.isArray(header) ? header[0] : header;
  const appSecret = process.env['WHATSAPP_APP_SECRET'];
  if (!appSecret || !request.rawBody || !sent?.startsWith('sha256=')) return false;
  const expected = sent.slice('sha256='.length);

  const digest = hmacSha256(new TextEncoder().encode(appSecret), request.rawBody);

  // Constant-time hex compare
  const actual = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

// source: { type: 'webhook', path: '/hooks/whatsapp', verify: isFromWhatsApp }
```

Per-platform header names:

| Platform | Header / mechanism                                              |
| -------- | --------------------------------------------------------------- |
| WhatsApp | `X-Hub-Signature-256` (HMAC-SHA256 of raw body with app secret) |
| Telegram | `secret_token` query parameter (compare with the value you set) |
| Slack    | `X-Slack-Signature` + `X-Slack-Request-Timestamp` (HMAC-SHA256) |

### Pairing Codes

For bootstrapping trust, use pairing codes:

```typescript
// 1. User sends "/pair ABC123" in chat
// 2. Server verifies code, adds sender to allowlist
// 3. Future messages from this sender are trusted
```

## Examples

| Example                                                             | Level    | Description                                                                            |
| ------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------- |
| [`whatsapp-bridge`](../examples/channel-two-way/whatsapp-bridge.md) | Advanced | Full WhatsApp Business API bridge allowing users to chat with Claude Code via WhatsApp |

> See all examples in [`examples/channel-two-way/`](../examples/channel-two-way/)
