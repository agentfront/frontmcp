import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '3119', 10);
const esmServerUrl = `http://127.0.0.1:${parseInt(process.env['ESM_SERVER_PORT'] ?? '50400', 10)}`;

@FrontMcp({
  info: { name: 'Demo E2E ESM Limited Entries', version: '0.1.0' },
  loader: { url: esmServerUrl },
  apps: [
    App.esm('@test/esm-limited@^1.0.0', { name: 'plain', namespace: 'plain' }),
    App.esm('@test/esm-limited@^1.0.0', { name: 'applied', namespace: 'applied', applyDeclaredFields: true }),
  ],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
  transport: {
    protocol: { json: true, legacy: true, strictSession: false },
  },
})
export default class Server {}
