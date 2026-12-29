import { withStandInSecret } from '../stand-in-secret';

const secret = () => process.env['JWT_SECRET'];

describe('withStandInSecret()', () => {
  const configured = secret();

  beforeEach(() => {
    delete process.env['JWT_SECRET'];
  });

  afterAll(() => {
    if (configured === undefined) delete process.env['JWT_SECRET'];
    else process.env['JWT_SECRET'] = configured;
  });

  it('starts the server with a secret of its own each time, and takes it away', async () => {
    const first = await withStandInSecret(async () => secret());
    const second = await withStandInSecret(async () => secret());

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toMatch(/^[0-9a-f]{64}$/);
    expect(second).not.toBe(first);
    expect(secret()).toBeUndefined();
  });

  it('takes it away from a server that does not start', async () => {
    await expect(withStandInSecret(() => Promise.reject(new Error('no such app')))).rejects.toThrow('no such app');
    expect(secret()).toBeUndefined();

    const throws = () => {
      throw new Error('no such app');
    };
    await expect(withStandInSecret(throws)).rejects.toThrow('no such app');
    expect(secret()).toBeUndefined();
  });

  it('takes it away from a server that nobody waits for anymore', async () => {
    const stop = new AbortController();
    void withStandInSecret(() => new Promise(() => undefined), stop.signal);
    expect(secret()).toBeDefined();

    stop.abort();

    expect(secret()).toBeUndefined();
    expect(await withStandInSecret(async () => secret(), stop.signal)).toBeUndefined();
  });

  it('leaves the secret of the shell in place', async () => {
    process.env['JWT_SECRET'] = 'the secret of this shell';

    expect(await withStandInSecret(async () => secret())).toBe('the secret of this shell');
    expect(secret()).toBe('the secret of this shell');
  });

  it('stands in for a blank one, as the server takes it for none, and puts it back', async () => {
    process.env['JWT_SECRET'] = ' ';

    expect(await withStandInSecret(async () => secret())).toMatch(/^[0-9a-f]{64}$/);
    expect(secret()).toBe(' ');
  });

  it('leaves a secret that the server itself has set', async () => {
    await withStandInSecret(async () => {
      process.env['JWT_SECRET'] = 'read by the server';
    });

    expect(secret()).toBe('read by the server');
  });
});
