/**
 * E2E: a server provider is one instance per server (2.0, #1706). The root endpoint and a standalone app's endpoint
 * see the same `@FrontMcp({ providers })` instance, which is bootstrapped, readied and shut down once; a provider with
 * `perEndpoint: true` is one per endpoint, built with that endpoint's scope. A shared provider that injects a scope's
 * own token stops the server at startup, naming the token and both fixes.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { App, FrontMcpInstance, Provider, ScopeEntry, Tool, ToolContext } from '@frontmcp/sdk';
import { McpTestClient, TestServer } from '@frontmcp/testing';
import { fileExists, randomUUID, readFile, rm } from '@frontmcp/utils';

interface Seen {
  pool: string;
  cache: string;
  endpoint: string;
}

async function readJournal(path: string): Promise<string[]> {
  if (!(await fileExists(path))) return [];
  try {
    return JSON.parse(await readFile(path)) as string[];
  } catch {
    return [];
  }
}

/** The journal once it holds `phase`: the server writes its shutdown after its port closes, which `stop()` waits for. */
async function journalWith(path: string, phase: string): Promise<string[]> {
  const deadline = Date.now() + 5_000;
  let seen = await readJournal(path);
  while (!seen.includes(phase) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    seen = await readJournal(path);
  }
  return seen;
}

describe('Shared server providers E2E', () => {
  let journal: string;

  beforeEach(() => {
    journal = join(tmpdir(), `shared-providers-${randomUUID()}.json`);
  });

  afterEach(async () => {
    await rm(journal, { force: true });
  });

  it('serves one server provider instance to every endpoint, and one perEndpoint instance to each', async () => {
    const server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-providers/src/main.shared-providers.ts',
      project: 'demo-e2e-providers',
      env: { SHARED_LIFECYCLE_LOG: journal },
    });
    try {
      const main = await McpTestClient.create({ baseUrl: server.info.baseUrl, publicMode: true }).buildAndConnect();
      const admin = await McpTestClient.create({
        baseUrl: `${server.info.baseUrl}/admin`,
        publicMode: true,
      }).buildAndConnect();
      try {
        const fromMain = (await main.tools.call('main-instances', {})).json<Seen>();
        const fromAdmin = (await admin.tools.call('admin-instances', {})).json<Seen>();

        expect(fromMain.pool).toBe('pool-1');
        expect(fromAdmin.pool).toBe('pool-1');
        expect(fromMain.cache).not.toBe(fromAdmin.cache);
        expect(fromAdmin.endpoint).toBe('admin');
      } finally {
        await main.disconnect();
        await admin.disconnect();
      }
      expect(await readJournal(journal)).toEqual(['bootstrap:pool-1', 'ready:pool-1']);
    } finally {
      await server.stop();
    }

    expect(await journalWith(journal, 'shutdown:pool-1')).toEqual([
      'bootstrap:pool-1',
      'ready:pool-1',
      'shutdown:pool-1',
    ]);
  });

  it('stops at startup when a server provider injects a scope token', async () => {
    @Provider({ name: 'EndpointAware' })
    class EndpointAware {
      constructor(readonly scope: ScopeEntry) {}
    }
    @Tool({ name: 'noop', inputSchema: {} })
    class NoopTool extends ToolContext {
      async execute() {
        return {};
      }
    }
    @App({ id: 'noop', name: 'Noop', tools: [NoopTool] })
    class NoopApp {}

    await expect(
      FrontMcpInstance.createDirect({
        info: { name: 'scope-token', version: '0.1.0' },
        apps: [NoopApp],
        providers: [EndpointAware],
      }),
    ).rejects.toThrow(/"EndpointAware" injects "ScopeEntry".*perEndpoint: true.*@App\(\{ providers \}\)/);
  });
});
