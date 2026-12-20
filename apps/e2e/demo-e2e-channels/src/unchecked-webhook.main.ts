import { App, Channel, ChannelContext, FrontMcp, LogLevel, type ChannelNotification } from '@frontmcp/sdk';

const rawPort = parseInt(process.env['PORT'] ?? '3123', 10);
const port = Number.isFinite(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : 3123;

/** A webhook channel with no sender check and no `public: true`: the server refuses to start. */
@Channel({ name: 'unchecked-hook', source: { type: 'webhook', path: '/hooks/unchecked' } })
class UncheckedHookChannel extends ChannelContext {
  async onEvent(): Promise<ChannelNotification> {
    return { content: 'unchecked' };
  }
}

@App({ name: 'Unchecked', channels: [UncheckedHookChannel] })
class UncheckedApp {}

@FrontMcp({
  info: { name: 'Demo E2E Channels Unchecked Webhook', version: '0.1.0' },
  apps: [UncheckedApp],
  logging: { level: LogLevel.Warn, enableConsole: true },
  auth: { mode: 'public' },
  channels: { enabled: true },
  http: { port },
})
export default class UncheckedWebhookServer {}
