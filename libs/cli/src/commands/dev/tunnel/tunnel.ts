/** A public URL that forwards to the dev server, open until `close()`. */
export interface DevTunnel {
  /** The public origin, such as `https://example.ngrok.app`. */
  url: string;
  close(): Promise<void>;
}

/** Opens tunnels for one service. ngrok today; others implement the same two calls. */
export interface TunnelProvider {
  readonly name: string;
  open(options: { port: number; domain?: string }): Promise<DevTunnel>;
}

/** A tunnel that cannot open, with what to do about it; printed as is, never with a token. */
export class TunnelSetupError extends Error {
  override readonly name = 'TunnelSetupError';
}

/**
 * The environment the dev server runs with behind the tunnel: `FRONTMCP_PUBLIC_URL` (issuer, protected-resource
 * metadata and MCP Apps origins use it) and `FRONTMCP_ALLOWED_HOSTS` with the tunnel's host added to the loopback
 * names, so the server's Host check accepts the requests the tunnel forwards.
 */
export function tunnelEnv(publicUrl: string, port: number, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const host = new URL(publicUrl).host;
  const existing = env['FRONTMCP_ALLOWED_HOSTS']?.split(',').map((item) => item.trim()) ?? [
    'localhost',
    `localhost:${port}`,
    '127.0.0.1',
    `127.0.0.1:${port}`,
    '[::1]',
    `[::1]:${port}`,
  ];
  const allowed = [...new Set([...existing.filter(Boolean), host])];
  return { ...env, FRONTMCP_PUBLIC_URL: publicUrl, FRONTMCP_ALLOWED_HOSTS: allowed.join(',') };
}

/** The MCP endpoint behind a tunnel: its origin and the server's HTTP path. */
export function publicMcpUrl(publicUrl: string, httpPath = '/'): string {
  const path = httpPath.startsWith('/') ? httpPath : `/${httpPath}`;
  return `${publicUrl.replace(/\/$/, '')}${path === '/' ? '/' : path}`;
}
