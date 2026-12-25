/**
 * User memory belongs to a subject at its issuer: a subject is unique only within the issuer of its token, so the same
 * `sub` from two issuers names two users. Session and tool memory of a request without a verified session fall back
 * to the same identity.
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

/** A request by `sub`, signed in at `iss` (no issuer when it is undefined), with a verified session when given. */
function contextOf(sub: string, iss: string | undefined, session?: string): FrontMcpContext {
  const user = iss === undefined ? { sub } : { sub, iss };
  return {
    sessionId: session ?? '__stateless__',
    authInfo: { ...(session ? { sessionId: session } : {}), clientId: sub, user, extra: { sub, user } },
  } as unknown as FrontMcpContext;
}

describe('Remember user memory and the issuer of the token', () => {
  let store: RememberMemoryProvider;
  const as = (sub: string, iss: string | undefined, session?: string) =>
    new RememberAccessor(store, contextOf(sub, iss, session), config);

  beforeEach(() => {
    store = new RememberMemoryProvider();
  });

  afterEach(async () => {
    await store.close();
  });

  it('finds user memory again for the same subject at the same issuer, in another session', async () => {
    await as('1001', 'https://login.example.com', 's-1').set('theme', 'dark', { scope: 'user' });

    await expect(as('1001', 'https://login.example.com', 's-2').get('theme', { scope: 'user' })).resolves.toBe('dark');
  });

  it('keeps the user memory of the same subject at two issuers apart', async () => {
    const employee = as('1001', 'https://login.example.com', 's-1');
    const partner = as('1001', 'https://partners.example.com', 's-2');
    await employee.set('theme', 'dark', { scope: 'user' });
    await partner.set('theme', 'light', { scope: 'user' });

    await expect(employee.get('theme', { scope: 'user' })).resolves.toBe('dark');
    await expect(partner.get('theme', { scope: 'user' })).resolves.toBe('light');
    await expect(partner.list({ scope: 'user' })).resolves.toEqual(['theme']);
  });

  it('keeps session memory of a request without a verified session apart by issuer', async () => {
    await as('1001', 'https://login.example.com').set('draft', 'text');

    await expect(as('1001', 'https://partners.example.com').get('draft')).resolves.toBeUndefined();
    await expect(as('1001', 'https://login.example.com').get('draft')).resolves.toBe('text');
  });

  it('keys the user memory of a user a host names without an issuer by the subject alone', async () => {
    await as('1001', undefined, 's-1').set('theme', 'dark', { scope: 'user' });

    expect(await store.keys('remember:v2:user:*')).toEqual(['remember:v2:user:1001:theme']);
  });

  it('finds the user memory of a token without an issuer again in another session', async () => {
    const ofToken = (session: string) => {
      const context = contextOf('1001', undefined, session);
      Object.assign(context.authInfo?.extra ?? {}, { principalIssuer: '' });
      return new RememberAccessor(store, context, config);
    };
    await ofToken('s-1').set('theme', 'dark', { scope: 'user' });

    await expect(ofToken('s-2').get('theme', { scope: 'user' })).resolves.toBe('dark');
  });
});
