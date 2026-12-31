import type { ClientCapabilities } from '@frontmcp/protocol';

import type { RemoteClientOptions } from '../common';
import { MCP_APPS_EXTENSION_KEY } from '../notification/notification.service';
import { TASKS_EXTENSION_ID } from '../transport/mcp-20260728/tasks-extension';

/** The page type of MCP Apps, which a client that shows pages has to name. */
const MCP_APPS_MIME_TYPES = ['text/html;profile=mcp-app'];

/**
 * What this server tells a remote it can do as its client: only what `client` turns on and this connection carries out.
 * Tasks and questions exist only on protocol 2026-07-28 connections.
 */
export function remoteClientCapabilities(
  client: RemoteClientOptions | undefined,
  protocol: '2026-07-28' | 'session',
): ClientCapabilities {
  const isStateless = protocol === '2026-07-28';
  const extensions: NonNullable<ClientCapabilities['extensions']> = {
    ...(isStateless && client?.tasks !== false && { [TASKS_EXTENSION_ID]: {} }),
    ...(client?.ui && { [MCP_APPS_EXTENSION_KEY]: { mimeTypes: MCP_APPS_MIME_TYPES } }),
  };
  return {
    ...(isStateless && client?.input?.onElicit && { elicitation: { form: {}, url: {} } }),
    ...(isStateless && client?.input?.onSample && { sampling: {} }),
    ...(Object.keys(extensions).length > 0 && { extensions }),
  };
}
