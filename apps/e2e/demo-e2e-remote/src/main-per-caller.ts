import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '3114', 10);
const localMcpPort = parseInt(process.env['LOCAL_MCP_PORT'] ?? '3108', 10);
const localUrl = `http://localhost:${localMcpPort}/`;

/** A caller credential per gateway session: anonymous callers of this public gateway differ only by their session. */
function callerKey(authInfo: { sessionId?: string; extra?: Record<string, unknown> } | undefined) {
  const sessionId = authInfo?.sessionId ?? authInfo?.extra?.['sessionId'];
  return { type: 'apiKey' as const, headerName: 'x-gateway-caller', value: String(sessionId ?? '') };
}

/**
 * Gateway proxying the local server over the session transports with per-caller credentials: `mapped` sends a key per
 * gateway session, and `unmapped` has a mapper that gives callers no credentials.
 */
@FrontMcp({
  info: { name: 'Remote Gateway Per-Caller E2E', version: '0.1.0' },
  apps: [
    App.remote(localUrl, {
      name: 'mapped-remote',
      namespace: 'mapped',
      remoteAuth: { mode: 'mapped', mapper: callerKey, maxSessions: 2 },
    }),
    App.remote(localUrl, {
      name: 'unmapped-remote',
      namespace: 'unmapped',
      remoteAuth: { mode: 'mapped', mapper: () => ({ type: 'apiKey', headerName: 'x-gateway-caller', value: '' }) },
    }),
  ],
  logging: { level: LogLevel.Warn },
  http: { port },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
  auth: { mode: 'public' },
})
export default class RemoteGatewayPerCallerServer {}
