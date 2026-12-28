/**
 * On an edge isolate `createFetchHandler()` builds the server on its first request. A store named by a Worker binding
 * finds the binding in that request's `env` while the server is built, and a binding that is missing stops the start
 * until a later request brings it.
 */
import 'reflect-metadata';

import { createStorage, setWorkerBindings } from '@frontmcp/utils';

import { App, LogLevel, ProviderScope, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../front-mcp';

/** A KV namespace that holds the name of the Worker environment it is bound in. */
const namespaceOf = (environment: string) => ({
  get: async () => environment,
  put: async () => undefined,
  delete: async () => undefined,
  list: async () => ({ keys: [], list_complete: true }),
});

/** A server whose provider reads its store while the server is built, and the environments its builds read. */
function serverReadingAtStart(name: string) {
  const read: Array<string | null> = [];
  class StartupStore {}

  @App({
    id: name,
    name,
    providers: [
      {
        name: `${name}-startup-store`,
        provide: StartupStore,
        scope: ProviderScope.GLOBAL,
        inject: () => [] as const,
        useFactory: async () => {
          const storage = await createStorage({ type: 'cloudflare-kv', fallback: 'error' });
          read.push(await storage.get('environment'));
          return new StartupStore();
        },
      },
    ],
  })
  class StartupApp {}

  const config: FrontMcpConfigInput = {
    info: { name, version: '1.0.0' },
    apps: [StartupApp],
    logging: { level: LogLevel.Off },
  };
  return { config, read };
}

/** Creates the handler as module code on an edge isolate does; the first request comes after. */
async function createOnEdge(config: FrontMcpConfigInput) {
  const globals = globalThis as Record<string, unknown>;
  globals['EdgeRuntime'] = 'edge-runtime';
  try {
    return await FrontMcpInstance.createFetchHandler(config);
  } finally {
    delete globals['EdgeRuntime'];
  }
}

const probe = () => new Request('https://desk.example.com/healthz');

describe('createFetchHandler() on an edge isolate: the bindings of the Worker', () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    setWorkerBindings({});
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    setWorkerBindings({});
    consoleError.mockRestore();
  });

  it("finds a binding of the first request's env while the server is built", async () => {
    const { config, read } = serverReadingAtStart('desk');
    const handler = await createOnEdge(config);

    const response = await handler(probe(), undefined, { FRONTMCP_KV: namespaceOf('desk') });

    expect(response.status).toBe(200);
    expect(read).toEqual(['desk']);
  });

  it('refuses requests while the binding is missing, and starts with a later request that has it', async () => {
    const { config, read } = serverReadingAtStart('desk');
    const handler = await createOnEdge(config);

    const refused = await handler(probe(), undefined, {});

    expect(refused.status).toBe(503);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await refused.json()).toMatchObject({ code: 'SERVER_START_FAILED' });

    await new Promise((resolve) => setTimeout(resolve, 1100));
    const started = await handler(probe(), undefined, { FRONTMCP_KV: namespaceOf('desk') });

    expect(started.status).toBe(200);
    expect(read).toEqual(['desk']);
  });

  it('builds each of two servers with the env of its own request', async () => {
    const desk = serverReadingAtStart('desk');
    const billing = serverReadingAtStart('billing');
    const [deskHandler, billingHandler] = [await createOnEdge(desk.config), await createOnEdge(billing.config)];

    await deskHandler(probe(), undefined, { FRONTMCP_KV: namespaceOf('desk') });
    await billingHandler(probe(), undefined, { FRONTMCP_KV: namespaceOf('billing') });

    expect([desk.read, billing.read]).toEqual([['desk'], ['billing']]);
  });
});
