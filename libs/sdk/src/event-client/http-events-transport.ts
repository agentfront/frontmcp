import { EVENTS_EXTENSION_ID, EVENTS_METHODS, EVENTS_NOTIFICATIONS } from '@frontmcp/protocol';

import type { McpStatelessClient } from '../transport/mcp-20260728/client/mcp-stateless.client';
import { EventRequestError } from './event-client.errors';
import type { EventsClientTransport, EventsServerSettings } from './events-client.types';

/** How long one `subscriptions/listen` is held before it is opened again: a dead connection shows no other sign. */
const LISTEN_MS = 3_600_000;

/** The first notification of a `subscriptions/listen`: a change from here on is told. */
const LISTENING = 'notifications/subscriptions/acknowledged';

/** What the transport needs of the client; it reads the shape of an error, so this file does not load that client. */
type HttpClient = Pick<McpStatelessClient, 'discover' | 'registerInputSchema' | 'request' | 'stream'>;

/** An `EventRequestError` for the JSON-RPC error of an answer; anything else as it is. */
function requestErrorOf(method: string, error: unknown): unknown {
  const { name, code, message, data } = (error ?? {}) as Partial<Record<'name' | 'code' | 'message' | 'data', unknown>>;
  if (name !== 'McpStatelessError' || typeof code !== 'number') return error;
  return new EventRequestError(method, code, String(message), data);
}

/** The settings object of the events extension in the capabilities of a server. */
export function eventsSettingsIn(capabilities: unknown): EventsServerSettings | undefined {
  const extensions = (capabilities as { extensions?: Record<string, unknown> } | undefined)?.extensions;
  const settings = extensions && Object.hasOwn(extensions, EVENTS_EXTENSION_ID) && extensions[EVENTS_EXTENSION_ID];
  if (typeof settings !== 'object' || settings === null) return undefined;
  return { listChanged: (settings as { listChanged?: unknown }).listChanged === true };
}

/**
 * MCP Events of a remote server over Streamable HTTP, protocol 2026-07-28: `new EventsClient(httpEventsTransport(client))`
 * with a `McpStatelessClient`, whose address, headers and limits it uses.
 */
export function httpEventsTransport(client: HttpClient): EventsClientTransport {
  return {
    /** What `server/discover` answers for the extension. */
    async serverSettings() {
      const { capabilities } = await client.discover();
      return eventsSettingsIn(capabilities);
    },

    /** Send one events request; the schemas of `events/list` tell the client which arguments travel as headers. */
    async request(method, params) {
      try {
        const result = await client.request(method, params);
        const events: unknown[] =
          method === EVENTS_METHODS.list && Array.isArray(result['events']) ? result['events'] : [];
        for (const event of events as Array<{ name?: unknown; inputSchema?: unknown } | null>) {
          if (typeof event?.name === 'string') client.registerInputSchema('events', event.name, event.inputSchema);
        }
        return result;
      } catch (error) {
        throw requestErrorOf(method, error);
      }
    },

    /** Hold an `events/stream`; the events client watches its heartbeats, so it has no deadline here. */
    async openStream(params, onNotification, signal) {
      try {
        await client.stream(EVENTS_METHODS.stream, params, onNotification, signal);
      } catch (error) {
        if (!signal.aborted) throw requestErrorOf(EVENTS_METHODS.stream, error);
      }
    },

    /** Listen for `notifications/events/list_changed` with `subscriptions/listen`; what changed before is read once it is open. */
    async watchList(onChange, signal) {
      const held = AbortSignal.any([signal, AbortSignal.timeout(LISTEN_MS)]);
      const params = { notifications: { eventsListChanged: true } };
      try {
        await client.stream(
          'subscriptions/listen',
          params,
          ({ method }) => {
            if (method === EVENTS_NOTIFICATIONS.listChanged || method === LISTENING) onChange();
          },
          held,
        );
      } catch (error) {
        if (!held.aborted) throw requestErrorOf('subscriptions/listen', error);
      }
    },
  };
}
