/**
 * `authProvidersVault.storage` keeps credentials in the store it names, whatever the auth mode (#1631).
 */
import 'reflect-metadata';

import * as os from 'node:os';
import * as path from 'node:path';

import { type CredentialProviderConfig } from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';
import { MemoryStorageAdapter, mkdtemp, rm } from '@frontmcp/utils';

import { createTestJwtIssuer, type TestJwtIssuer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';
import { connect } from '../../../direct/connect';

@Tool({ name: 'read_token', inputSchema: { provider: z.string() } })
class ReadTokenTool extends ToolContext {
  async execute({ provider }: { provider: string }) {
    const resolved = await this.authProviders.get(provider);
    return { token: resolved?.credential.type === 'bearer' ? resolved.credential.token : null };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ReadTokenTool] })
class DeskApp {}

// Each test starts up to three servers, and the first in a run loads the SDK cold under coverage
jest.setTimeout(30_000);

const AUDIENCE = 'desk-vault';
const acquired: string[] = [];

const jira: CredentialProviderConfig = {
  name: 'jira',
  scope: 'user',
  loading: 'lazy',
  factory: async ({ userSub }) => {
    acquired.push(userSub ?? 'anonymous');
    return { type: 'bearer', token: `jira-${acquired.length}-for-${userSub}` };
  },
};

const savedSecrets = { VAULT_SECRET: process.env['VAULT_SECRET'], JWT_SECRET: process.env['JWT_SECRET'] };

let issuer: TestJwtIssuer;
let directory: string;

beforeAll(async () => {
  issuer = await createTestJwtIssuer();
});

beforeEach(async () => {
  acquired.length = 0;
  directory = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-vault-storage-'));
  process.env['VAULT_SECRET'] = 'vault-storage-spec-secret';
});

afterEach(async () => {
  for (const [name, value] of Object.entries(savedSecrets)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(directory, { recursive: true, force: true });
});

function transparentServer(vault: Record<string, unknown>, name = 'vault-storage'): FrontMcpConfigInput {
  return {
    info: { name, version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    auth: {
      mode: 'transparent',
      provider: issuer.issuer,
      providerConfig: { jwks: issuer.jwks },
      expectedAudience: AUDIENCE,
    },
    authProvidersVault: { redactToolResults: false, providers: [jira], ...vault },
  } as FrontMcpConfigInput;
}

/** Start a server, read alice's jira token through it, and stop it. */
async function aliceTokenOn(config: FrontMcpConfigInput): Promise<unknown> {
  const token = await issuer.sign({ aud: AUDIENCE }, 'alice');
  const client = await connect(config, { authToken: token, mode: 'cli' });
  try {
    const result = (await client.callTool('read_token', { provider: 'jira' })) as {
      structuredContent: { token: unknown };
    };
    return result.structuredContent.token;
  } finally {
    await client.close();
  }
}

describe('authProvidersVault.storage on a transparent-mode server', () => {
  it('keeps a user credential across a restart and for every instance on the same SQLite file', async () => {
    const config = transparentServer({ storage: { sqlite: { path: path.join(directory, 'vault.sqlite') } } });

    const tokens = [await aliceTokenOn(config), await aliceTokenOn(config), await aliceTokenOn(config)];

    expect(tokens).toEqual(['jira-1-for-alice', 'jira-1-for-alice', 'jira-1-for-alice']);
    expect(acquired).toEqual(['alice']);
  });

  it('keeps credentials in a StorageAdapter it is given, and leaves it open when the server stops', async () => {
    const adapter = new MemoryStorageAdapter({ enableSweeper: false });
    const disconnect = jest.spyOn(adapter, 'disconnect');
    const config = transparentServer({ storage: { adapter } });

    const tokens = [await aliceTokenOn(config), await aliceTokenOn(config)];

    expect(tokens).toEqual(['jira-1-for-alice', 'jira-1-for-alice']);
    expect(await adapter.keys('authproviders:*:q:user:*:jira')).toHaveLength(1);
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('keeps credentials for each server on one adapter, unless both set one namespace', async () => {
    const adapter = new MemoryStorageAdapter({ enableSweeper: false });
    const own = { storage: { adapter } };
    const shared = { storage: { adapter }, namespace: 'authproviders:' };

    expect([
      await aliceTokenOn(transparentServer(own, 'desk')),
      await aliceTokenOn(transparentServer(own, 'support')),
      await aliceTokenOn(transparentServer(shared, 'desk')),
      await aliceTokenOn(transparentServer(shared, 'support')),
    ]).toEqual(['jira-1-for-alice', 'jira-2-for-alice', 'jira-3-for-alice', 'jira-3-for-alice']);
  });

  it('stores nothing readable in the adapter: the credential is encrypted', async () => {
    const adapter = new MemoryStorageAdapter({ enableSweeper: false });
    await aliceTokenOn(transparentServer({ storage: { adapter } }));

    const [key] = await adapter.keys('authproviders:*:q:user:*:jira');
    const stored = await adapter.get(key);

    expect(stored).not.toContain('jira-1-for-alice');
    expect(key).not.toContain('alice');
  });

  it("keeps them in each server's memory with storage: 'memory'", async () => {
    const config = transparentServer({ storage: 'memory' });

    expect([await aliceTokenOn(config), await aliceTokenOn(config)]).toEqual(['jira-1-for-alice', 'jira-2-for-alice']);
  });

  it('keeps them in memory without storage, as in 1.15.0', async () => {
    const config = transparentServer({});

    expect([await aliceTokenOn(config), await aliceTokenOn(config)]).toEqual(['jira-1-for-alice', 'jira-2-for-alice']);
  });

  it('refuses to start on a storage it does not know', async () => {
    await expect(aliceTokenOn(transparentServer({ storage: { mongo: { url: 'mongodb://db' } } }))).rejects.toThrow(
      /storage/,
    );
  });
});

/** A memory store that can no longer be read. */
class UnreadableStore extends MemoryStorageAdapter {
  override async get(): Promise<string | null> {
    throw new Error('store-placeholder-password refused');
  }
}

describe('authProvidersVault.onStoreError on a transparent-mode server', () => {
  async function aliceAnswerOn(config: FrontMcpConfigInput) {
    const client = await connect(config, { authToken: await issuer.sign({ aud: AUDIENCE }, 'alice'), mode: 'cli' });
    try {
      return (await client.callTool('read_token', { provider: 'jira' })) as {
        isError?: boolean;
        content: Array<{ text: string }>;
        _meta?: Record<string, unknown>;
      };
    } finally {
      await client.close();
    }
  }

  it("answers CREDENTIAL_STORE_UNAVAILABLE naming the store with 'fail', and never runs the factory", async () => {
    const answer = await aliceAnswerOn(
      transparentServer({ storage: { adapter: new UnreadableStore({ enableSweeper: false }) }, onStoreError: 'fail' }),
    );

    expect(answer.isError).toBe(true);
    expect(answer._meta).toMatchObject({
      code: 'CREDENTIAL_STORE_UNAVAILABLE',
      provider: 'jira',
      store: 'adapter',
      operation: 'read',
      retryable: true,
    });
    expect(answer.content[0].text).toContain(
      'The credential store (adapter) could not be read for auth provider "jira"',
    );
    expect(JSON.stringify(answer)).not.toContain('store-placeholder-password');
    expect(acquired).toEqual([]);
  });

  it('acquires the credential again by default', async () => {
    const answer = await aliceAnswerOn(
      transparentServer({ storage: { adapter: new UnreadableStore({ enableSweeper: false }) } }),
    );

    expect(answer.isError).toBeFalsy();
    expect(acquired).toEqual(['alice']);
  });
});

describe('authProvidersVault.storage when the providers cannot be registered', () => {
  it('closes the store the server opened, and keeps the error', async () => {
    const disconnect = jest.spyOn(MemoryStorageAdapter.prototype, 'disconnect');
    try {
      await expect(aliceTokenOn(transparentServer({ storage: 'memory', providers: [jira, jira] }))).rejects.toThrow(
        /already registered/,
      );
      expect(disconnect).toHaveBeenCalled();
    } finally {
      disconnect.mockRestore();
    }
  });
});
