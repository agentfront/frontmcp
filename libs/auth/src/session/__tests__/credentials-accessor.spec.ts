/**
 * CredentialsAccessorImpl Tests (Checkpoint 3b)
 *
 * Exercises the `this.credentials` accessor over a real vault:
 *   - get/list resolve the request subject and decrypt
 *   - anonymous (no sub) yields no credentials
 *   - requireConnect returns the credential when connected
 *   - requireConnect returns a signed resume URL when not connected, and the URL
 *     verifies back to { sub, key, context }
 *   - requireConnect for an anonymous request asks to sign in, with no URL
 */

import { MemoryStorageAdapter } from '@frontmcp/utils';

import { connectConfirmationCode, type ConnectLinkRef } from '../connect-link-guard';
import { verifyCredentialResumeToken } from '../credential-resume-link';
import { CredentialsAccessorImpl } from '../credentials-accessor.impl';
import { SessionCredentialVault } from '../session-credential-vault';

const PEPPER = 'accessor-test-pepper-32-bytes-minimum';
const SIGNING_SECRET = 'accessor-signing-secret-32-bytes-min';
const BASE_PATH = 'https://host/mcp';

describe('CredentialsAccessorImpl', () => {
  let adapter: MemoryStorageAdapter;
  let vault: SessionCredentialVault;

  beforeEach(async () => {
    adapter = new MemoryStorageAdapter();
    await adapter.connect();
    vault = new SessionCredentialVault({ storage: adapter, pepper: PEPPER });
  });

  afterEach(async () => {
    await adapter.disconnect();
  });

  function makeAccessor(sub: string | undefined) {
    return new CredentialsAccessorImpl({
      vault,
      resolveSub: () => sub,
      signingSecret: SIGNING_SECRET,
      basePath: BASE_PATH,
    });
  }

  it('get/list decrypt credentials for the resolved subject', async () => {
    const sub = 'user-1';
    const vid = await vault.rotateVault(sub);
    await vault.store(sub, vid, 'acme', { secret: 's1', metadata: { a: 1 } });

    const accessor = makeAccessor(sub);
    expect(await accessor.get('acme')).toEqual({ secret: 's1', metadata: { a: 1 } });
    expect(await accessor.list()).toEqual(['acme']);
  });

  it('anonymous (no sub) yields no credentials', async () => {
    const sub = 'user-1';
    const vid = await vault.rotateVault(sub);
    await vault.store(sub, vid, 'acme', { secret: 's1' });

    const anon = makeAccessor(undefined);
    expect(await anon.get('acme')).toBeUndefined();
    expect(await anon.list()).toEqual([]);
  });

  it('requireConnect returns the credential when connected', async () => {
    const sub = 'user-1';
    const vid = await vault.rotateVault(sub);
    await vault.store(sub, vid, 'acme', { secret: 's1' });

    const accessor = makeAccessor(sub);
    const res = await accessor.requireConnect({ key: 'acme' });
    expect(res.connected).toBe(true);
    if (res.connected) {
      expect(res.credential).toEqual({ secret: 's1' });
    }
  });

  it('requireConnect returns a signed resume URL when NOT connected', async () => {
    const sub = 'user-1';
    await vault.rotateVault(sub); // live vault, but no 'acme' credential

    const accessor = makeAccessor(sub);
    const res = await accessor.requireConnect({ key: 'acme', context: 'res-7' });
    expect(res.connected).toBe(false);
    if (!res.connected) {
      expect(res.key).toBe('acme');
      expect(res.resumeUrl).toContain('/oauth/connect?token=');
      expect(res.message).toContain('acme');

      // The URL's token verifies back to the subject/key/context.
      const token = new URL(res.resumeUrl).searchParams.get('token')!;
      const payload = verifyCredentialResumeToken(token, SIGNING_SECRET);
      expect(payload?.sub).toBe(sub);
      expect(payload?.key).toBe('acme');
      expect(payload?.context).toBe('res-7');
    }
  });

  it('requireConnect gives the code of a link whose page asks for one, and keeps the link of an earlier round', async () => {
    const earlier = { jti: 'link-of-the-first-round', exp: Date.now() + 120_000 };
    const confirmedLink = jest.fn((key: string, fresh: ConnectLinkRef) => (key === 'acme' ? earlier : fresh));
    const accessor = new CredentialsAccessorImpl({
      vault,
      resolveSub: () => 'user-1',
      signingSecret: SIGNING_SECRET,
      basePath: BASE_PATH,
      confirmedLink,
    });
    const linkOf = async (key: string) => {
      const res = await accessor.requireConnect({ key });
      if (res.connected) throw new Error(`${key} is connected`);
      const token = new URL(res.resumeUrl).searchParams.get('token') ?? '';
      return { res, payload: verifyCredentialResumeToken(token, SIGNING_SECRET) };
    };

    const carried = await linkOf('acme');
    const fresh = await linkOf('globex');

    expect(carried.payload).toMatchObject({ ...earlier, key: 'acme', confirm: true });
    expect(carried.res.confirmation).toEqual({
      code: connectConfirmationCode(SIGNING_SECRET, earlier.jti),
      linkId: earlier.jti,
    });
    expect(carried.res.message).not.toContain(carried.res.confirmation?.code);
    expect(Object.keys({ ...carried.res })).toEqual(['connected', 'key', 'resumeUrl', 'message']);
    expect(JSON.stringify(carried.res)).not.toContain('confirmation":');
    expect(fresh.payload).toMatchObject({ jti: fresh.res.confirmation?.linkId, confirm: true });
    expect(fresh.payload?.exp).toBeGreaterThan(Date.now() + 9 * 60_000);
  });

  it('requireConnect gives no code for a link whose page asks for none', async () => {
    expect(await makeAccessor('user-1').requireConnect({ key: 'acme' })).not.toHaveProperty('confirmation');
  });

  it('requireConnect for an anonymous request asks to sign in and issues no connect link', async () => {
    const anon = makeAccessor(undefined);
    const res = await anon.requireConnect({ key: 'acme' });
    expect(res).toEqual({
      connected: false,
      key: 'acme',
      resumeUrl: '',
      signInRequired: true,
      message: 'Sign in to this server to connect credential "acme".',
    });
  });

  it('requireConnect logs a credential key with a line break on one line', async () => {
    const debug = jest.fn();
    const accessor = new CredentialsAccessorImpl({
      vault,
      resolveSub: () => 'user-1',
      signingSecret: SIGNING_SECRET,
      basePath: BASE_PATH,
      logger: { debug, info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });

    await accessor.requireConnect({ key: 'acme\n[ERROR] forged line' });

    expect(debug).toHaveBeenCalledTimes(1);
    expect(debug.mock.calls[0][0]).not.toContain('\n');
    expect(debug.mock.calls[0][0]).toContain('acme\\n[ERROR] forged line');
  });

  it('requireConnect for a signed-in caller sets no signInRequired', async () => {
    const res = await makeAccessor('user-1').requireConnect({ key: 'acme' });
    expect(res.connected).toBe(false);
    expect(res).not.toHaveProperty('signInRequired');
  });
});
