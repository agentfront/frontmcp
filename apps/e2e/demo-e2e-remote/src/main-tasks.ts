import { App, FrontMcp, LogLevel, type RemoteClientOptions } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '3124', 10);
const remoteUrl = `http://127.0.0.1:${process.env['OFFICIAL_PORT'] ?? '3123'}/mcp`;

const remote = (name: string, client?: RemoteClientOptions) =>
  App.remote(remoteUrl, { name, client, transportOptions: { protocolVersion: '2026-07-28', timeout: 1_000 } });

/** A gateway to one remote whose tools run as background tasks, with each way to deal with them. */
@FrontMcp({
  info: { name: 'Remote Tasks E2E', version: '0.1.0' },
  apps: [
    remote('waits'),
    remote('answers', {
      input: { onElicit: ({ message }) => ({ action: 'accept', content: { ok: message === 'Export?' } }) },
    }),
    remote('fails-to-answer', { input: { onElicit: () => Promise.reject(new Error('Nobody is there')) } }),
    remote('hurries', { maxWaitMs: 400 }),
    remote('declares-none', { tasks: false }),
    remote('shows-pages', { ui: true }),
  ],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
})
export default class RemoteTasksServer {}
