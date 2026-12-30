/**
 * E2E: work that several requests of a Worker wait for, in the local Workers runtime (Miniflare on 127.0.0.1).
 *
 * The first call of a lazy app imports it, and calls that come meanwhile wait for that import. The runtime ends a
 * request whose caller, another Worker, stops its call. With the Worker's `ctx` the import goes on; without it, a
 * waiting call imports the app again.
 */
import { Miniflare, Response } from 'miniflare';

import { bundleWorker } from '../helpers/bundle-worker';

const SERVER = `
  import 'reflect-metadata';
  import { createEdgeMcp } from '@frontmcp/edge';
  import { App, LogLevel, Tool, ToolContext } from '@frontmcp/sdk';

  @Tool({ name: 'quote', description: 'A quote', inputSchema: {} })
  class QuoteTool extends ToolContext {
    async execute() { return 'quoted'; }
  }
  @App({ id: 'billing', name: 'Billing', tools: [QuoteTool] })
  class BillingApp {}

  const edge = createEdgeMcp({
    info: { name: 'desk', version: '1.0.0' },
    apps: [{
      id: 'billing',
      name: 'Billing',
      lazy: async () => {
        await (await fetch('http://app.example/')).text();
        return BillingApp;
      },
    }],
    manifest: {
      manifestVersion: 1,
      server: { name: 'desk', version: '1.0.0' },
      apps: [{ id: 'billing', name: 'Billing' }],
      tools: [{
        name: 'quote', description: 'A quote', app: 'billing', owner: 'app:billing', visibility: 'public',
        inputSchema: { type: 'object', properties: {} },
      }],
      resources: [], resourceTemplates: [], prompts: [], skills: [],
    },
    auth: { mode: 'public' },
    logging: { level: LogLevel.Off },
  });
  export default {
    fetch: (request, env, ctx) => edge.fetch(request, env, env.KEEPS_WORK === 'yes' ? ctx : {}),
  };
`;

const CALLER = `
  const after = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function send(server, id, { at, leavesAt, method = 'tools/call' }) {
    await after(at);
    const gone = new AbortController();
    if (leavesAt) setTimeout(() => gone.abort(), leavesAt - at);
    const params = method === 'tools/call' ? { name: 'quote', arguments: {} } : {};
    const answer = server
      .fetch('http://server.example/', {
        method: 'POST',
        signal: gone.signal,
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      })
      .then((response) => response.text())
      .then((text) => text.includes('quoted') || method !== 'tools/call' ? 'answered' : text)
      .catch((error) => (gone.signal.aborted ? 'left' : String(error)));
    return Promise.race([answer, after(30_000).then(() => 'no answer')]);
  }
  export default {
    async fetch(request, env) {
      const calls = await request.json();
      await send(env.SERVER, 0, { at: 0, method: 'tools/list' });
      return Response.json(await Promise.all(calls.map((call, index) => send(env.SERVER, index + 1, call))));
    },
  };
`;

const IMPORT_MS = 1_500;
const LEAVES = { at: 0, leavesAt: 700 };
const WAITS = { at: 400 };
const COMES_LATER = { at: 6_000 };

describe('work that several requests of a Worker wait for', () => {
  let script: string;
  let runtime: Miniflare | undefined;

  beforeAll(async () => {
    script = await bundleWorker(SERVER);
  });

  afterEach(async () => {
    await runtime?.dispose();
    runtime = undefined;
  });

  async function call(keepsWork: boolean, calls: Array<{ at: number; leavesAt?: number }>) {
    let imports = 0;
    const compatibilityDate = '2024-11-11';
    runtime = new Miniflare({
      host: '127.0.0.1',
      port: 0,
      cf: false,
      handleStructuredLogs: () => undefined,
      workers: [
        { name: 'caller', modules: true, compatibilityDate, script: CALLER, serviceBindings: { SERVER: 'server' } },
        {
          name: 'server',
          modules: [{ type: 'ESModule', path: 'worker.js', contents: script }],
          compatibilityDate,
          compatibilityFlags: ['nodejs_compat', 'nodejs_compat_populate_process_env'],
          bindings: { KEEPS_WORK: keepsWork ? 'yes' : 'no', MCP_SESSION_SECRET: 'x'.repeat(48) },
          outboundService: async () => {
            imports += 1;
            await new Promise((resolve) => setTimeout(resolve, IMPORT_MS));
            return new Response('ready');
          },
        },
      ],
    });
    const response = await runtime.dispatchFetch('http://caller.example/', {
      method: 'POST',
      body: JSON.stringify(calls),
    });
    return { answers: await response.json(), imports };
  }

  it('finishes the import of a lazy app after the call that started it left', async () => {
    expect(await call(true, [LEAVES, WAITS, COMES_LATER])).toEqual({
      answers: ['left', 'answered', 'answered'],
      imports: 1,
    });
  });

  it('imports a lazy app again when the platform ended the call that imported it', async () => {
    expect(await call(false, [LEAVES, WAITS, COMES_LATER])).toEqual({
      answers: ['left', 'answered', 'answered'],
      imports: 2,
    });
  });
});
