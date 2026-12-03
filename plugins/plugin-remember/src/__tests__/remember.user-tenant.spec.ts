/**
 * With `auth.tenant`, user memory belongs to a subject at its issuer in its tenant (#1630): the same `sub` in two
 * tenants names two users. Without a tenant the key is the same as before.
 */
import 'reflect-metadata';

import type { FrontMcpContext } from '@frontmcp/sdk';

import { RememberAccessor } from '../providers/remember-accessor.provider';
import RememberMemoryProvider from '../providers/remember-memory.provider';
import type { RememberPluginOptions } from '../remember.types';

const config = {
  type: 'memory',
  keyPrefix: 'remember:',
  encryption: { enabled: true, customKey: 'a-server-secret-for-this-spec' },
  skipLegacyPurge: true,
} as unknown as RememberPluginOptions;

const ISSUER = 'https://login.example.com';

function contextOf(sub: string, tenant: string | undefined, session: string): FrontMcpContext {
  const user = { sub, iss: ISSUER };
  return {
    sessionId: session,
    authInfo: { sessionId: session, clientId: sub, user, extra: { sub, user, ...(tenant && { tenant }) } },
  } as unknown as FrontMcpContext;
}

describe('Remember user memory and auth.tenant', () => {
  let store: RememberMemoryProvider;
  const as = (sub: string, tenant: string | undefined, session = 's-1') =>
    new RememberAccessor(store, contextOf(sub, tenant, session), config);

  beforeEach(() => {
    store = new RememberMemoryProvider();
  });

  afterEach(async () => {
    await store.close();
  });

  it('keeps the user memory of the same subject in two tenants apart', async () => {
    await as('1001', 'acme').set('theme', 'dark', { scope: 'user' });
    await as('1001', 'globex').set('theme', 'light', { scope: 'user' });

    await expect(as('1001', 'acme', 's-2').get('theme', { scope: 'user' })).resolves.toBe('dark');
    await expect(as('1001', 'globex', 's-3').get('theme', { scope: 'user' })).resolves.toBe('light');
  });

  it('keys user memory without a tenant exactly as before', async () => {
    await as('1001', undefined).set('theme', 'dark', { scope: 'user' });

    expect(await store.keys('remember:v2:user:*')).toEqual([
      'remember:v2:user:aHR0cHM6Ly9sb2dpbi5leGFtcGxlLmNvbQ%3A1001:theme',
    ]);
  });
});
