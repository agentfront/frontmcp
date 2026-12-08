/**
 * An `App.esm()` package whose tools keep tool-scoped memory through the server's RememberPlugin, and a `seed` app
 * whose tool writes a value where 1.x kept it: under the tool's 1.x name, with `:` between owner, namespace and name.
 */
import RememberPlugin, { RememberStoreToken, type RememberStoreInterface } from '@frontmcp/plugin-remember';
import { App, FrontMcp, LogLevel, Tool, ToolContext, z } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '3118', 10);
const esmServerUrl = `http://127.0.0.1:${parseInt(process.env['ESM_SERVER_PORT'] ?? '50400', 10)}`;

@Tool({
  name: 'seed-legacy-note',
  description: "Stores a note as 1.x kept a tool's memory, under the tool's 1.x name, for the calling session",
  inputSchema: { legacyToolName: z.string(), note: z.string() },
})
class SeedLegacyNoteTool extends ToolContext {
  async execute({ legacyToolName, note }: { legacyToolName: string; note: string }) {
    const authInfo = this.context.authInfo;
    const sessionId = [authInfo?.sessionId, authInfo?.extra?.['sessionId']].find((id) => typeof id === 'string');
    if (typeof sessionId !== 'string') this.fail('seed-legacy-note needs a verified session');
    const store = this.get(RememberStoreToken) as RememberStoreInterface;
    const key = `remember:v2:tool:${encodeURIComponent(legacyToolName)}:${encodeURIComponent(sessionId)}:note`;
    const now = Date.now();
    await store.setValue(key, JSON.stringify({ value: note, createdAt: now, updatedAt: now }));
    return { seeded: key };
  }
}

@App({ id: 'seed', name: 'Seed', tools: [SeedLegacyNoteTool] })
class SeedApp {}

@FrontMcp({
  info: { name: 'Demo E2E ESM Remember', version: '0.1.0' },
  loader: { url: esmServerUrl },
  apps: [App.esm('@test/esm-notes@^1.0.0', { namespace: 'notes' }), SeedApp],
  plugins: [RememberPlugin.init({ type: 'memory', encryption: { enabled: false }, skipLegacyPurge: true })],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
  transport: {
    protocol: { json: true, legacy: true, strictSession: false },
  },
})
export default class Server {}
