/**
 * `user`-scoped auth-provider credentials are kept per issuer, tenant and subject when the server sets `auth.tenant`
 * (#1630), and per subject, as before, when it does not.
 */
import 'reflect-metadata';

import {
  type AuthProvidersAccessor,
  type CredentialFactoryContext,
  type CredentialProviderConfig,
} from '@frontmcp/auth';
import { createStorage, type StorageAdapter } from '@frontmcp/utils';

import { authInfoFromAuthorization } from '../../../common/utils/auth-info.utils';
import { type FrontMcpContext } from '../../../context/frontmcp-context';
import { FrontMcpContextStorage } from '../../../context/frontmcp-context-storage';
import { createAuthProvidersProviders } from '../auth-providers.providers';

const issued = { next: '', userKeys: [] as Array<string | undefined> };

const crm: CredentialProviderConfig = {
  name: 'crm',
  scope: 'user',
  loading: 'lazy',
  factory: async (context: CredentialFactoryContext) => {
    issued.userKeys.push(context.userKey);
    return { type: 'bearer', token: issued.next };
  },
};

const chat: CredentialProviderConfig = {
  name: 'chat',
  scope: 'session',
  loading: 'lazy',
  factory: async () => ({ type: 'bearer', token: issued.next }),
};

const logger = {
  child: () => logger,
  debug: () => undefined,
  verbose: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

type Def = { useFactory: (...args: unknown[]) => unknown };

function accessorFor(ctx: FrontMcpContext, storage: StorageAdapter): AuthProvidersAccessor {
  const [registryDef, vaultDef, cacheDef, loaderDef, accessorDef] = createAuthProvidersProviders(
    { providers: [crm, chat] },
    { storage, pepper: 'tenant-spec' },
  ) as unknown as Def[];
  return accessorDef.useFactory(
    registryDef.useFactory(),
    vaultDef.useFactory(logger),
    cacheDef.useFactory(),
    loaderDef.useFactory(logger),
    ctx,
    logger,
  ) as AuthProvidersAccessor;
}

async function callerContext(sub: string, tenant?: string): Promise<FrontMcpContext> {
  const storage = new FrontMcpContextStorage();
  const ctx = await storage.runForHttpRequest({ headers: {} }, 'scope', () => storage.getStoreOrThrow());
  ctx.updateAuthInfo(
    authInfoFromAuthorization({
      token: 'token',
      user: { iss: 'https://idp.example.com', sub },
      ...(tenant !== undefined && { tenant }),
    }),
  );
  return ctx;
}

async function tokenFor(
  ctx: FrontMcpContext,
  storage: StorageAdapter,
  issue: string,
  provider = 'crm',
): Promise<string | undefined> {
  issued.next = issue;
  const resolved = await accessorFor(ctx, storage).get(provider);
  return (resolved?.credential as { token?: string } | undefined)?.token;
}

beforeEach(() => {
  issued.userKeys.length = 0;
});

describe('user-scoped auth-provider credentials and auth.tenant (#1630)', () => {
  it('keeps the same subject in two tenants apart', async () => {
    const storage = await createStorage({ type: 'memory', memory: { enableSweeper: false } });
    await tokenFor(await callerContext('alice', 'acme'), storage, 'crm-acme');

    expect(await tokenFor(await callerContext('alice', 'globex'), storage, 'crm-globex')).toBe('crm-globex');
    expect(await tokenFor(await callerContext('alice', 'acme'), storage, 'unused')).toBe('crm-acme');
  });

  it('keys by the subject alone without a tenant, as before', async () => {
    const storage = await createStorage({ type: 'memory', memory: { enableSweeper: false } });
    await tokenFor(await callerContext('alice'), storage, 'crm-alice');

    expect(await tokenFor(await callerContext('alice'), storage, 'unused')).toBe('crm-alice');
    expect(issued.userKeys).toEqual([undefined]);
  });

  it('keeps the session-scoped credentials of the same subject in two tenants apart without a verified session', async () => {
    const storage = await createStorage({ type: 'memory', memory: { enableSweeper: false } });
    await tokenFor(await callerContext('alice', 'acme'), storage, 'chat-acme', 'chat');

    expect(await tokenFor(await callerContext('alice', 'globex'), storage, 'chat-globex', 'chat')).toBe('chat-globex');
    expect(await tokenFor(await callerContext('alice', 'acme'), storage, 'unused', 'chat')).toBe('chat-acme');
  });

  it('keeps a record stored under a bare subject shaped like a tenant key its owner’s, and no tenant caller’s', async () => {
    const storage = await createStorage({ type: 'memory', memory: { enableSweeper: false } });
    await tokenFor(await callerContext('alice', 'acme'), storage, 'unused');
    const tenantKey = issued.userKeys[0] as string;

    for (const legacySubject of [tenantKey, `~${tenantKey}`]) {
      await tokenFor(await callerContext(legacySubject), storage, `legacy-${legacySubject}`);
      expect(await tokenFor(await callerContext(legacySubject), storage, 'unused')).toBe(`legacy-${legacySubject}`);
    }
    expect(await tokenFor(await callerContext('alice', 'acme'), storage, 'unused')).toBe('unused');
  });
});
