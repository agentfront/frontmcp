import { Tool, ToolContext, z } from '@frontmcp/sdk';

import type { VaultProvider } from './vault-provider';

/** Google Workspace: OAuth through `authProvidersVault.source` (tokens expire hourly, so a connection platform refreshes them). */
export const googleProvider: VaultProvider = {
  name: 'google',
  scope: 'user',
  loading: 'lazy',
  origins: ['https://www.googleapis.com'],
  factory: async () => null,
};

@Tool({
  name: 'google_calendar_upcoming',
  description: "List the next events on the user's primary Google Calendar",
  inputSchema: { max: z.number().int().min(1).max(25).default(5) },
  authProviders: [{ name: 'google', scopes: ['https://www.googleapis.com/auth/calendar.readonly'] }],
  annotations: { readOnlyHint: true, openWorldHint: true },
})
export class GoogleCalendarUpcomingTool extends ToolContext {
  async execute({ max }: { max: number }) {
    const url = new URL('https://www.googleapis.com/calendar/v3/calendars/primary/events');
    url.search = new URLSearchParams({
      maxResults: String(max),
      singleEvents: 'true',
      orderBy: 'startTime',
      timeMin: new Date().toISOString(),
    }).toString();
    const response = await this.fetch(url.toString(), { credentials: { provider: 'google' } });
    if (!response.ok) this.fail(`Google Calendar answered ${response.status}`);
    const events = (await response.json()) as {
      items: Array<{ summary?: string; start: { dateTime?: string; date?: string } }>;
    };
    return {
      events: events.items.map((event) => ({
        summary: event.summary ?? '',
        start: event.start.dateTime ?? event.start.date,
      })),
    };
  }
}
