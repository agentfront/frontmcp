import { App, ConfigPlugin, FrontMcp, LogLevel, Tool, ToolContext } from '@frontmcp/sdk';

/**
 * A server whose ConfigPlugin reads `.env` from `CONFIG_E2E_PORT_DIR`, started by the e2e spec with the `PORT` it
 * chooses, or none. `CONFIG_E2E_APPLY_PORT` sets the removed `applyPort` option to `true` or `false`;
 * `CONFIG_E2E_HTTP_PORT` sets `http.port`.
 */
@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return 'pong';
  }
}

@App({
  name: 'port',
  plugins: [
    ConfigPlugin.init({
      basePath: process.env['CONFIG_E2E_PORT_DIR'],
      // `applyPort` is gone in 2.0 (BC2-022): a JS config that still sets it gets one warning
      ...(process.env['CONFIG_E2E_APPLY_PORT'] ? { applyPort: process.env['CONFIG_E2E_APPLY_PORT'] === 'true' } : {}),
    }),
  ],
  tools: [PingTool],
})
class PortApp {}

const httpPort = process.env['CONFIG_E2E_HTTP_PORT'];

@FrontMcp({
  info: { name: 'Demo E2E Config Port', version: '0.1.0' },
  apps: [PortApp],
  logging: { level: LogLevel.Warn },
  ...(httpPort ? { http: { port: Number(httpPort) } } : {}),
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
})
export default class Server {}
