/**
 * With `invalidation: true`, when a caller's `authProviders` credential is set, rotated or revoked, or `deleteUser()`
 * deletes a user's, the cache plugin invalidates that caller's entries, and only theirs (#1628, #1631). With it off,
 * entries stay, and a server that keeps credentials says so once at startup.
 */
import 'reflect-metadata';

import { AUTH_PROVIDERS_VAULT, type CredentialProviderConfig } from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';
import {
  App,
  CREDENTIAL_CHANGES,
  FrontMcpInstance,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type DirectAuthContext,
  type DirectMcpServer,
  type FrontMcpConfigInput,
  type LogRecord,
} from '@frontmcp/sdk';

import CachePlugin from '../cache.plugin';
import CacheMemoryProvider from '../providers/cache-memory.provider';
import { createFakeRedis } from './fixtures/fake-redis.fixture';

jest.mock('ioredis', () => jest.fn().mockImplementation(() => ({ on: jest.fn() })));
jest.mock('@vercel/kv', () => ({ kv: {}, createClient: jest.fn() }));

let executions = 0;

@Tool({ name: 'crm_profile', description: 'Reads the caller CRM profile', inputSchema: {}, cache: { ttl: 300 } })
class CrmProfileTool extends ToolContext {
  async execute() {
    executions += 1;
    return { execution: executions };
  }
}

@Tool({ name: 'change_crm', description: 'Changes the caller CRM key', inputSchema: { change: z.string() } })
class ChangeCrmTool extends ToolContext {
  async execute({ change }: { change: string }) {
    const credential = { type: 'api_key' as const, key: `crm-${change}`, headerName: 'X-Api-Key' };
    if (change === 'set') await this.authProviders.set('crm', credential);
    if (change === 'rotate') await this.authProviders.rotate('crm', credential);
    if (change === 'revoke') await this.authProviders.revoke('crm');
    if (change === 'revoke-all') await this.authProviders.revokeAll();
    return { changed: change };
  }
}

@Tool({
  name: 'crm_contacts',
  description: 'Reads the caller CRM contacts with their CRM key',
  inputSchema: {},
  authProviders: ['racing'],
  cache: { ttl: 300 },
})
class CrmContactsTool extends ToolContext {
  async execute() {
    executions += 1;
    return { execution: executions };
  }
}

@Tool({
  name: 'crm_notes',
  description: 'Reads the caller CRM notes, kept while they are read',
  inputSchema: {},
  cache: { ttl: 300, slideWindow: true },
})
class CrmNotesTool extends ToolContext {
  async execute() {
    executions += 1;
    return { execution: executions };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [CrmProfileTool, ChangeCrmTool, CrmContactsTool, CrmNotesTool] })
class DeskApp {}

const crm: CredentialProviderConfig = { name: 'crm', scope: 'user', loading: 'lazy', factory: async () => null };
const vault = { providers: [crm] };

function caller(sub: string): { authContext: DirectAuthContext } {
  return { authContext: { sessionId: `${sub}-session`, user: { sub } } };
}

const infoLines: string[] = [];

@LogTransport({ name: 'CredentialChangeNotices', description: 'Keeps the info lines for assertions' })
class InfoCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Info) infoLines.push(record.message);
  }
}

function startServer(config: Partial<FrontMcpConfigInput>): Promise<DirectMcpServer> {
  return FrontMcpInstance.createDirect({
    info: { name: 'cache-credential-changes', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Info, enableConsole: false, transports: [InfoCapture] },
    ...config,
  } as FrontMcpConfigInput);
}

const credentialNotices = () => infoLines.filter((line) => line.includes('authProviders credential'));

async function profileExecution(server: DirectMcpServer, who = caller('alice')): Promise<unknown> {
  return (await server.callTool('crm_profile', {}, who)).structuredContent;
}

/** Let the pause between two tries of a pending renewal pass. */
function passRetryPause(): void {
  const now = Date.now.bind(Date);
  jest.spyOn(Date, 'now').mockImplementation(() => now() + 5_000);
}

beforeEach(() => {
  executions = 0;
  infoLines.length = 0;
});

describe('CachePlugin with invalidation and authProviders credential changes', () => {
  let server: DirectMcpServer;

  beforeEach(async () => {
    server = await startServer({
      plugins: [CachePlugin.init({ type: 'memory', invalidation: true })],
      authProvidersVault: vault,
    });
  });

  it('gives no notice at startup', () => {
    expect(credentialNotices()).toEqual([]);
  });

  afterEach(async () => server.dispose());

  it.each(['set', 'rotate', 'revoke', 'revoke-all'])(
    "drops the caller's entries when their credential changes with %s",
    async (change) => {
      await profileExecution(server);
      const cached = await profileExecution(server);
      if (change === 'rotate' || change === 'revoke')
        await server.callTool('change_crm', { change: 'set' }, caller('alice'));
      await profileExecution(server);
      await server.callTool('change_crm', { change }, caller('alice'));

      expect({ cached, afterChange: await profileExecution(server) }).toEqual({
        cached: { execution: 1 },
        afterChange: { execution: change === 'rotate' || change === 'revoke' ? 3 : 2 },
      });
    },
  );

  it('keeps the entries of other callers', async () => {
    await profileExecution(server, caller('bob'));
    await server.callTool('change_crm', { change: 'set' }, caller('alice'));

    expect(await profileExecution(server, caller('bob'))).toEqual({ execution: 1 });
  });

  it('drops the entries of a user vault.deleteUser() names by subject alone', async () => {
    await profileExecution(server);
    await profileExecution(server, caller('bob'));

    await server.scope.providers.get(AUTH_PROVIDERS_VAULT).deleteUser({ sub: 'alice' });

    expect({ alice: await profileExecution(server), bob: await profileExecution(server, caller('bob')) }).toEqual({
      alice: { execution: 3 },
      bob: { execution: 2 },
    });
  });

  it("drops a user's entries when vault.deleteUser() deletes their credentials", async () => {
    await profileExecution(server);
    await profileExecution(server, caller('bob'));

    await server.scope.providers.get(AUTH_PROVIDERS_VAULT).deleteUser({ sub: 'alice', issuer: 'direct' });

    expect({ alice: await profileExecution(server), bob: await profileExecution(server, caller('bob')) }).toEqual({
      alice: { execution: 3 },
      bob: { execution: 2 },
    });
  });
});

describe('CachePlugin on a Redis two instances share', () => {
  it("drops the caller's entries for both when one revokes the credential", async () => {
    const redis = createFakeRedis();
    const config = {
      plugins: [CachePlugin.init({ type: 'redis-client', client: redis, invalidation: true })],
      authProvidersVault: vault,
    };
    const reader = await startServer(config);
    const writer = await startServer(config);
    try {
      await profileExecution(reader);
      const cached = await profileExecution(reader);
      await writer.callTool('change_crm', { change: 'revoke-all' }, caller('alice'));

      expect({ cached, afterRevoke: await profileExecution(reader) }).toEqual({
        cached: { execution: 1 },
        afterRevoke: { execution: 2 },
      });
    } finally {
      await Promise.all([reader.dispose(), writer.dispose()]);
    }
  });
});

describe('CachePlugin with invalidation, when invalidating fails', () => {
  it("serves none of the caller's entries until it invalidates them, and caches again then", async () => {
    const server = await startServer({
      plugins: [CachePlugin.init({ type: 'memory', invalidation: true })],
      authProvidersVault: vault,
    });
    const renew = jest
      .spyOn(CacheMemoryProvider.prototype, 'renewGenerations')
      .mockRejectedValueOnce(new Error('store unavailable'))
      .mockRejectedValueOnce(new Error('store unavailable'));
    try {
      await profileExecution(server);
      await server.callTool('change_crm', { change: 'revoke-all' }, caller('alice'));
      const whileFailing = await profileExecution(server);
      // The change tried once, and so did the call
      expect(renew).toHaveBeenCalledTimes(2);
      passRetryPause();
      const afterRenewal = await profileExecution(server);

      expect({ whileFailing, afterRenewal, again: await profileExecution(server) }).toEqual({
        whileFailing: { execution: 2 },
        afterRenewal: { execution: 3 },
        again: { execution: 3 },
      });
    } finally {
      jest.restoreAllMocks();
      await server.dispose();
    }
  });
});

describe('CachePlugin with invalidation, when the call refused at its read could store', () => {
  it('stores nothing for that call, even when the invalidation succeeds while it runs', async () => {
    const server = await startServer({
      plugins: [CachePlugin.init({ type: 'memory', invalidation: true })],
      authProvidersVault: vault,
    });
    jest
      .spyOn(CacheMemoryProvider.prototype, 'renewGenerations')
      .mockRejectedValueOnce(new Error('store unavailable'))
      .mockRejectedValueOnce(new Error('store unavailable'));
    try {
      await profileExecution(server);
      await server.callTool('change_crm', { change: 'revoke-all' }, caller('alice'));
      const execute = CrmProfileTool.prototype.execute;
      let meanwhile: unknown;
      jest.spyOn(CrmProfileTool.prototype, 'execute').mockImplementationOnce(async function (this: CrmProfileTool) {
        passRetryPause();
        meanwhile = await profileExecution(server);
        return execute.call(this);
      });
      const refusedRead = await profileExecution(server);

      expect({ refusedRead, meanwhile, next: await profileExecution(server) }).toEqual({
        refusedRead: { execution: 3 },
        meanwhile: { execution: 2 },
        next: { execution: 2 },
      });
    } finally {
      jest.restoreAllMocks();
      await server.dispose();
    }
  });
});

describe('CachePlugin with invalidation, when a credential changes after the call read it', () => {
  it('stores nothing the call computed with the credential the change replaced', async () => {
    let server: DirectMcpServer | undefined;
    let rotateDuringRead = true;
    const racing: CredentialProviderConfig = {
      name: 'racing',
      scope: 'user',
      loading: 'lazy',
      factory: async () => {
        if (rotateDuringRead && server) {
          rotateDuringRead = false;
          const credential = { type: 'api_key' as const, key: 'rotated', headerName: 'X-Api-Key' };
          await server.scope.providers
            .get(AUTH_PROVIDERS_VAULT)
            .replaceCredential('', 'racing', credential, 'user', 'alice', {
              type: 'rotated',
              caller: { user: { sub: 'alice', issuer: 'direct' } },
            });
        }
        return { type: 'api_key', key: 'read-before-rotation', headerName: 'X-Api-Key' };
      },
    };
    server = await startServer({
      plugins: [CachePlugin.init({ type: 'memory', invalidation: true })],
      authProvidersVault: { providers: [crm, racing] },
    });
    const contacts = async () => (await server!.callTool('crm_contacts', {}, caller('alice'))).structuredContent;
    try {
      expect([await contacts(), await contacts(), await contacts()]).toEqual([
        { execution: 1 },
        { execution: 2 },
        { execution: 2 },
      ]);
    } finally {
      await server.dispose();
    }
  });
});

describe('CachePlugin with invalidation, when the cache store fails to read generations', () => {
  it('runs a tool it does not cache, and caches nothing for a cached tool whose generation it could not read', async () => {
    const server = await startServer({
      plugins: [CachePlugin.init({ type: 'memory', invalidation: true })],
      authProvidersVault: vault,
    });
    const realRead = CacheMemoryProvider.prototype.readGenerations;
    const read = jest
      .spyOn(CacheMemoryProvider.prototype, 'readGenerations')
      .mockRejectedValue(new Error('store unavailable'));
    try {
      const uncached = await server.callTool('change_crm', { change: 'set' }, caller('alice'));
      const readsByUncached = read.mock.calls.length;
      read.mockImplementation(realRead).mockRejectedValueOnce(new Error('store unavailable'));
      const whileFailing = await profileExecution(server);

      expect({
        uncached: uncached.structuredContent,
        readsByUncached,
        whileFailing,
        next: await profileExecution(server),
        again: await profileExecution(server),
      }).toEqual({
        uncached: { changed: 'set' },
        readsByUncached: 0,
        whileFailing: { execution: 1 },
        next: { execution: 2 },
        again: { execution: 2 },
      });
    } finally {
      read.mockRestore();
      await server.dispose();
    }
  });
});

describe('CachePlugin with invalidation, when a credential changes while the call reads its entry', () => {
  it('runs the tool instead of serving the entry', async () => {
    const server = await startServer({
      plugins: [CachePlugin.init({ type: 'memory', invalidation: true })],
      authProvidersVault: vault,
    });
    const realGetValue = CacheMemoryProvider.prototype.getValue;
    let changeDuringRead = false;
    const getValue = jest.spyOn(CacheMemoryProvider.prototype, 'getValue').mockImplementation(async function (
      this: InstanceType<typeof CacheMemoryProvider>,
      ...args: Parameters<typeof realGetValue>
    ) {
      const value = await realGetValue.apply(this, args);
      if (changeDuringRead && value !== undefined && value !== null) {
        changeDuringRead = false;
        const credential = { type: 'api_key' as const, key: 'rotated', headerName: 'X-Api-Key' };
        await server.scope.providers
          .get(AUTH_PROVIDERS_VAULT)
          .replaceCredential('', 'crm', credential, 'user', 'alice', {
            type: 'rotated',
            caller: { user: { sub: 'alice', issuer: 'direct' } },
          });
      }
      return value;
    });
    try {
      await profileExecution(server);
      changeDuringRead = true;

      expect(await profileExecution(server)).toEqual({ execution: 2 });
    } finally {
      getValue.mockRestore();
      await server.dispose();
    }
  });
});

describe('CachePlugin with invalidation, when a credential changes while a sliding entry is refreshed', () => {
  it('runs the tool instead of serving the entry', async () => {
    const server = await startServer({
      plugins: [CachePlugin.init({ type: 'memory', invalidation: true })],
      authProvidersVault: vault,
    });
    const realSetValue = CacheMemoryProvider.prototype.setValue;
    let changeDuringRefresh = false;
    const setValue = jest.spyOn(CacheMemoryProvider.prototype, 'setValue').mockImplementation(async function (
      this: InstanceType<typeof CacheMemoryProvider>,
      ...args: Parameters<typeof realSetValue>
    ) {
      await realSetValue.apply(this, args);
      if (changeDuringRefresh) {
        changeDuringRefresh = false;
        const credential = { type: 'api_key' as const, key: 'rotated', headerName: 'X-Api-Key' };
        await server.scope.providers
          .get(AUTH_PROVIDERS_VAULT)
          .replaceCredential('', 'crm', credential, 'user', 'alice', {
            type: 'rotated',
            caller: { user: { sub: 'alice', issuer: 'direct' } },
          });
      }
    });
    const notes = async () => (await server.callTool('crm_notes', {}, caller('alice'))).structuredContent;
    try {
      await notes();
      changeDuringRefresh = true;

      expect(await notes()).toEqual({ execution: 2 });
    } finally {
      setValue.mockRestore();
      await server.dispose();
    }
  });
});

describe('CachePlugin with invalidation off', () => {
  it("keeps the caller's entries when their credential changes, and says so once at startup", async () => {
    const server = await startServer({ plugins: [CachePlugin.init({ type: 'memory' })], authProvidersVault: vault });
    try {
      await profileExecution(server);
      await server.callTool('change_crm', { change: 'set' }, caller('alice'));
      await server.callTool('change_crm', { change: 'revoke' }, caller('alice'));

      expect(await profileExecution(server)).toEqual({ execution: 1 });
      expect(credentialNotices()).toEqual([expect.stringContaining('CachePlugin.init({ invalidation: true })')]);
    } finally {
      await server.dispose();
    }
  });

  it('gives no notice on a server without authProvidersVault', async () => {
    const server = await startServer({ plugins: [CachePlugin.init({ type: 'memory' })] });
    await server.dispose();

    expect(credentialNotices()).toEqual([]);
  });
});

describe('without CachePlugin', () => {
  it('has no listener, and the credential still changes', async () => {
    const server = await startServer({ authProvidersVault: vault });
    try {
      const changes: string[] = [];
      server.scope.providers.get(CREDENTIAL_CHANGES).on((event) => void changes.push(event.type));

      await server.callTool('change_crm', { change: 'set' }, caller('alice'));

      expect(changes).toEqual(['set']);
    } finally {
      await server.dispose();
    }
  });
});
