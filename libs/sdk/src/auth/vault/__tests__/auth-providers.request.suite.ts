/**
 * The request a credential provider's factory, or the credential source in its place, runs in, on Node's
 * AsyncLocalStorage and on the browser async context: the caller's for a `user` credential. A `global` one is the
 * server's own, and is loaded once for all callers.
 */
import 'reflect-metadata';

import { type CredentialProviderConfig, type CredentialSource } from '@frontmcp/auth';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';
import { FrontMcpContextStorage } from '../../../context';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

const storage = new FrontMcpContextStorage();
const loadedIn: Array<{ provider: string; caller?: string }> = [];

async function load(provider: string) {
  loadedIn.push({ provider, caller: storage.getStore()?.authInfo.user?.sub });
  await new Promise((resolve) => setTimeout(resolve, 2));
  return { type: 'bearer' as const, token: `${provider}-token` };
}

const provider = (name: string, scope: CredentialProviderConfig['scope']): CredentialProviderConfig => ({
  name,
  scope,
  loading: 'lazy',
  factory: () => load(name),
});

/** Where the credentials come from, and the vault's option for it. */
const ORIGINS: Array<[string, { source?: CredentialSource }]> = [
  ["the provider's factory", {}],
  ['the credential source', { source: { get: ({ provider }) => load(provider) } }],
];

@Tool({ name: 'sync', description: 'Syncs orders with the ERP', inputSchema: {} })
class SyncTool extends ToolContext {
  async execute() {
    const found = await this.authProviders.getMany(['erp', 'crm', 'mail']);
    return { found: [...found.keys()], caller: this.auth.user.sub, running: storage.getStore()?.authInfo.user?.sub };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [SyncTool] })
class DeskApp {}

export function describeCredentialRequests(runtime: string): void {
  describe.each(ORIGINS)(`the request a credential is loaded in, from %s (${runtime})`, (_origin, vault) => {
    let server: DirectMcpServer;

    beforeEach(async () => {
      loadedIn.length = 0;
      server = await FrontMcpInstance.createDirect({
        info: { name: 'desk', version: '1.0.0' },
        apps: [DeskApp],
        logging: { level: LogLevel.Off },
        authProvidersVault: {
          providers: [provider('erp', 'global'), provider('crm', 'user'), provider('mail', 'user')],
          ...vault,
        },
      } as FrontMcpConfigInput);
    });

    afterEach(() => server.dispose());

    const syncAs = (sub: string) => server.callTool('sync', {}, { authContext: { sessionId: sub, user: { sub } } });

    it("is the caller's for a user credential, also beside a global one", async () => {
      const { structuredContent } = await syncAs('ada');

      expect(structuredContent).toEqual({ found: ['erp', 'crm', 'mail'], caller: 'ada', running: 'ada' });
      expect(loadedIn.filter(({ provider }) => provider !== 'erp')).toEqual([
        { provider: 'crm', caller: 'ada' },
        { provider: 'mail', caller: 'ada' },
      ]);
    });

    it('is asked for a global credential once for all callers', async () => {
      await syncAs('ada');
      await syncAs('ben');

      expect(loadedIn.filter(({ provider }) => provider === 'erp')).toHaveLength(1);
    });
  });
}
