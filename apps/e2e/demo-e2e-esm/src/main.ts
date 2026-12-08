import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '3115', 10);
const esmServerUrl = `http://127.0.0.1:${parseInt(process.env['ESM_SERVER_PORT'] ?? '50400', 10)}`;

@FrontMcp({
  info: { name: 'Demo E2E ESM', version: '0.1.0' },
  loader: { url: esmServerUrl },
  apps: [
    App.esm('@test/esm-tools@^1.0.0', { namespace: 'esm', cacheTTL: 60000 }),
    App.esm('@test/esm-multi@^1.0.0', { namespace: 'multi' }),
    App.esm('@test/esm-decorated@^1.0.0', { namespace: 'dec' }),
    App.esm('@test/esm-full@^1.0.0', { namespace: 'full' }),
    // No namespace: the tools are named after the unscoped package name, `esm-tools-decorated`
    App.esm('@test/esm-tools-decorated@^1.0.0'),
  ],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
  transport: {
    protocol: { json: true, legacy: true, strictSession: false },
  },
})
export default class Server {}
