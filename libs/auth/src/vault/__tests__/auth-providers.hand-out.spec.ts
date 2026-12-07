/**
 * What `this.authProviders` hands a tool (#1673): credentials whose serialization is redacted, each reported to the
 * server so it can keep the values out of the tool's result.
 */
import { MemoryStorageAdapter } from '@frontmcp/utils';

import type { AuthorizationVault, Credential } from '../../session';
import { AuthProvidersAccessorImpl } from '../auth-providers.accessor.impl';
import { AuthProvidersRegistry } from '../auth-providers.registry';
import { AuthProvidersVault } from '../auth-providers.vault';
import { CredentialCache } from '../credential-cache';
import { LazyCredentialLoader } from '../credential-loaders/lazy-loader';

const TOKEN = 'crm-placeholder-token';
const caller = { sessionId: 'alice-session', userSub: 'alice', vault: {} as AuthorizationVault };

async function accessorReporting(handedOut: Array<[string, Credential]>) {
  const storage = new MemoryStorageAdapter({ enableSweeper: false });
  await storage.connect();
  const vault = new AuthProvidersVault(storage, { pepper: 'hand-out-spec' });
  const registry = new AuthProvidersRegistry({
    providers: [
      {
        name: 'crm',
        scope: 'user',
        loading: 'lazy',
        factory: async () => ({ type: 'bearer', token: TOKEN }),
        refresh: async () => ({ type: 'bearer', token: `${TOKEN}-refreshed` }),
      },
    ],
  });
  const request = () =>
    new AuthProvidersAccessorImpl(
      registry,
      vault,
      new CredentialCache(),
      new LazyCredentialLoader(),
      caller,
      undefined,
      { user: { sub: 'alice' } },
      undefined,
      (provider, credential) => void handedOut.push([provider, credential]),
    );
  return request;
}

describe('a credential this.authProviders hands out', () => {
  it('reads as it is and serializes redacted', async () => {
    const request = await accessorReporting([]);

    const resolved = await request().get('crm');

    expect(resolved?.credential.type === 'bearer' && resolved.credential.token).toBe(TOKEN);
    expect(JSON.stringify(resolved)).not.toContain(TOKEN);
    expect(JSON.parse(JSON.stringify(resolved)).credential).toEqual({ type: 'bearer', token: '[REDACTED]' });
  });

  it('is reported to the server for get(), headers() and refresh()', async () => {
    const handedOut: Array<[string, Credential]> = [];
    const accessor = (await accessorReporting(handedOut))();

    await accessor.get('crm');
    await accessor.headers('crm');
    await accessor.refresh('crm');

    expect(handedOut).toEqual([
      ['crm', { type: 'bearer', token: TOKEN }],
      ['crm', { type: 'bearer', token: TOKEN }],
      ['crm', { type: 'bearer', token: `${TOKEN}-refreshed` }],
    ]);
  });

  it('is kept with its values when it is given back to set()', async () => {
    const request = await accessorReporting([]);
    const resolved = await request().get('crm');

    await request().set('crm', resolved!.credential);
    request().invalidateAll();

    const reread = await request().get('crm');
    expect(reread?.credential.type === 'bearer' && reread.credential.token).toBe(TOKEN);
  });
});
