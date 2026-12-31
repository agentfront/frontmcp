/** The secret of Remember on Vercel's edge runtime, which gets the browser build of @frontmcp/utils and has a process.env. */
import { deserializeAndDecrypt, encryptAndSerialize } from '../remember.crypto';
import { clearCachedSecret } from '../remember.secret-persistence';

jest.mock('#env', () => jest.requireActual('../../../../libs/utils/src/env/browser-env'));

const SECRETS = ['REMEMBER_SECRET', 'MCP_MEMORY_SECRET', 'MCP_SESSION_SECRET'];
const ofAda = { type: 'user', userId: 'ada' } as const;

describe('the secret of Remember on an edge runtime', () => {
  const saved = new Map(SECRETS.map((name) => [name, process.env[name]]));
  const runtime = globalThis as { EdgeRuntime?: string };
  let warn: jest.SpyInstance;

  beforeEach(() => {
    runtime.EdgeRuntime = 'edge-runtime';
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const name of SECRETS) delete process.env[name];
    clearCachedSecret();
  });

  afterEach(() => {
    warn.mockRestore();
    delete runtime.EdgeRuntime;
    clearCachedSecret();
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it.each(SECRETS)('is %s, so another instance reads what one stored', async (name) => {
    process.env[name] = 'a-made-up-secret-for-this-spec';

    const stored = await encryptAndSerialize({ colour: 'teal' }, ofAda);
    clearCachedSecret();

    await expect(deserializeAndDecrypt(stored, ofAda)).resolves.toEqual({ colour: 'teal' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('is made in memory when the variables are empty', async () => {
    for (const name of SECRETS) process.env[name] = '';

    const stored = await encryptAndSerialize({ colour: 'teal' }, ofAda);
    clearCachedSecret();

    await expect(deserializeAndDecrypt(stored, ofAda)).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('REMEMBER_SECRET'));
  });
});
