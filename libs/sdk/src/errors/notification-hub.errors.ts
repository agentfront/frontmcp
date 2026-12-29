import { InternalMcpError } from './mcp.error';

/** `notifications` is on, and the Worker cannot reach the hub that carries them: the server does not start. */
export class NotificationHubUnavailableError extends InternalMcpError {
  constructor(binding: string) {
    super(
      `Notifications are passed on (\`notifications\`), and the Worker has no Durable Object bound as "${binding}". ` +
        'Build it with frontmcp build --target cloudflare; or, with createEdgeMcp(), export `mcp.HubDurableObject` as ' +
        `\`FrontMcpHub\` and bind that class as "${binding}" in wrangler.toml, with a migration.`,
      'NOTIFICATION_HUB_UNAVAILABLE',
    );
  }
}
