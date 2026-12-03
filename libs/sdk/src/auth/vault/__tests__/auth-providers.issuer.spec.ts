/**
 * `user`-scoped auth-provider credentials of a token from another issuer than the server's own (`additionalIssuers`,
 * `verifyIssuer: false`) are kept under its issuer and subject; those of the server's own issuer under the subject.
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

const PRIMARY_ISSUER = 'https://idp.example.com';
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
    { providers: [crm] },
    { storage, pepper: 'issuer-spec' },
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

/** A request of `sub` with a token of `issuer`; `principalIssuer` is set as verification sets it for another issuer. */
async function callerContext(sub: string, issuer = PRIMARY_ISSUER): Promise<FrontMcpContext> {
  const storage = new FrontMcpContextStorage();
  const ctx = await storage.runForHttpRequest({ headers: {} }, 'scope', () => storage.getStoreOrThrow());
  ctx.updateAuthInfo(
    authInfoFromAuthorization({
      token: 'token',
      user: { iss: issuer, sub },
      ...(issuer !== PRIMARY_ISSUER && { principalIssuer: issuer }),
    }),
  );
  return ctx;
}

async function tokenFor(ctx: FrontMcpContext, storage: StorageAdapter, issue: string): Promise<string | undefined> {
  issued.next = issue;
  const resolved = await accessorFor(ctx, storage).get('crm');
  return (resolved?.credential as { token?: string } | undefined)?.token;
}

beforeEach(() => {
  issued.userKeys.length = 0;
});

describe('user-scoped auth-provider credentials and the issuer of the token', () => {
  it('keeps user credentials of the same sub from different issuers apart', async () => {
    const storage = await createStorage({ type: 'memory', memory: { enableSweeper: false } });
    await tokenFor(await callerContext('alice'), storage, 'crm-primary');

    expect(await tokenFor(await callerContext('alice', 'https://b.example.com'), storage, 'crm-b')).toBe('crm-b');
    expect(await tokenFor(await callerContext('alice', 'https://c.example.com'), storage, 'crm-c')).toBe('crm-c');
    expect(await tokenFor(await callerContext('alice'), storage, 'unused')).toBe('crm-primary');
    expect(await tokenFor(await callerContext('alice', 'https://b.example.com'), storage, 'unused')).toBe('crm-b');
  });

  it('keys the user credentials of the server’s own issuer by the subject alone, as before', async () => {
    const storage = await createStorage({ type: 'memory', memory: { enableSweeper: false } });
    await tokenFor(await callerContext('alice'), storage, 'crm-alice');

    expect(await tokenFor(await callerContext('alice'), storage, 'unused')).toBe('crm-alice');
    expect(issued.userKeys).toEqual([undefined]);
  });

  it('keeps a record of a subject of the server’s own issuer shaped like another issuer’s key its owner’s', async () => {
    const storage = await createStorage({ type: 'memory', memory: { enableSweeper: false } });
    await tokenFor(await callerContext('alice', 'https://b.example.com'), storage, 'unused');
    const otherIssuerKey = issued.userKeys[0] as string;
    issued.userKeys.length = 0;

    await tokenFor(await callerContext(otherIssuerKey), storage, 'crm-own');

    expect(await tokenFor(await callerContext(otherIssuerKey), storage, 'later')).toBe('crm-own');
    expect(await tokenFor(await callerContext('alice', 'https://b.example.com'), storage, 'later')).toBe('unused');
    expect(issued.userKeys).toEqual([undefined]);
  });
});
