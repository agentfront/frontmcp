/**
 * The loopback redirect listener, on a stand-in for `node:http`'s server: no real port is bound, so a busy port is
 * whatever the test says it is.
 */
import { EventEmitter } from 'node:events';

import { listenForRedirect, type LoopbackRedirect, type LoopbackRedirectOptions } from '../loopback-redirect';
import { NativeSignInError } from '../native-sign-in.error';

/** Binds like a Node server: `listen` registers its callback on `listening`, and a busy port emits `error`. */
class StandInServer extends EventEmitter {
  port?: number;
  readonly attempts: number[] = [];
  calls = 0;

  constructor(readonly busy: (port: number) => boolean) {
    super();
  }

  listen(port: number, _host: string, callback?: () => void): this {
    // A caller that keeps binding forever waits here instead, so its test times out rather than hangs the worker.
    if (++this.calls > 1_000) return this;
    if (!Number.isInteger(port) || port < 0 || port > 65_535) {
      throw new RangeError(`options.port should be >= 0 and < 65536. Received ${port}.`);
    }
    this.attempts.push(port);
    if (callback) this.once('listening', callback);
    setImmediate(() => {
      if (this.busy(port)) {
        this.emit('error', Object.assign(new Error(`listen EADDRINUSE: 127.0.0.1:${port}`), { code: 'EADDRINUSE' }));
      } else {
        this.port = port === 0 ? 49_152 : port;
        this.emit('listening');
      }
    });
    return this;
  }

  address(): { port: number } | null {
    return this.port === undefined ? null : { port: this.port };
  }

  close(): this {
    return this;
  }

  closeAllConnections(): void {
    // nothing is connected to a stand-in
  }
}

let mockServer: StandInServer;
jest.mock('node:http', () => ({ createServer: () => mockServer }));

const mockIsFromAnotherUser = jest.fn(async () => false);
jest.mock('../loopback-peer', () => ({ isFromAnotherUser: () => mockIsFromAnotherUser() }));

/** The answer to a request of `url` once it is written. */
function respond(
  url: string,
  hungUp = false,
): Promise<{ status: number; headers: Record<string, string>; body?: string }> {
  return new Promise((resolve) => {
    const answer = { status: 0, headers: {} };
    const res = {
      writeHead: (status: number, headers = {}) => (Object.assign(answer, { status, headers }), res),
      end: (body?: string, done?: () => void) => {
        done?.();
        resolve({ ...answer, body });
      },
    };
    mockServer.emit('request', { url, socket: { destroyed: hungUp } }, res);
    if (hungUp) setImmediate(() => resolve(answer));
  });
}

const OPTIONS: LoopbackRedirectOptions = {
  path: '/callback',
  timeoutMs: 60_000,
  state: 'state-1',
  issuer: 'https://auth.example.com',
  issRequired: false,
};

describe('listenForRedirect', () => {
  // Every listener a test opens is closed after it, even one whose assertion failed, so no callback timer outlives it.
  const opened: LoopbackRedirect[] = [];
  const listening = async (options: LoopbackRedirectOptions): Promise<LoopbackRedirect> => {
    const redirect = await listenForRedirect(options);
    opened.push(redirect);
    return redirect;
  };

  afterEach(() => {
    for (const redirect of opened.splice(0)) redirect.close();
    jest.restoreAllMocks();
  });

  it('takes the first free port of a range', async () => {
    mockServer = new StandInServer((port) => port === 40_000);

    const redirect = await listening({ ...OPTIONS, port: [40_000, 40_001], path: '/cb' });

    expect(redirect.redirectUri).toBe('http://127.0.0.1:40001/cb');
    expect(mockServer.attempts).toEqual([40_000, 40_001]);
  });

  it.each([
    ['a port above 65535', 65_536],
    ['a negative port', -1],
    ['a fractional port', 3000.5],
    ['a range past 65535', [65_536, Infinity] as const],
    ['a range that ends before it starts', [3001, 3000] as const],
    ['a range with a fractional end', [3000, 3000.5] as const],
    ['a range that holds port 0', [0, 10] as const],
    ['a list of three ports', [3000, 3001, 3002] as unknown as readonly [number, number]],
    ['a list of one port', [3000] as unknown as readonly [number, number]],
    ['an object', {} as unknown as number],
    ['a port as a string', '3000' as unknown as number],
  ])(
    'refuses %s before it binds',
    async (_case, port) => {
      mockServer = new StandInServer(() => false);

      const error = await listening({ ...OPTIONS, port }).then(
        () => undefined,
        (reason: unknown) => reason,
      );

      expect(error).toBeInstanceOf(NativeSignInError);
      expect(error).toMatchObject({ code: 'invalid_port' });
      expect(mockServer.calls).toBe(0);
    },
    2_000,
  );

  it('leaves no bind handler behind when every port of a range is busy', async () => {
    mockServer = new StandInServer(() => true);
    const warnings = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined);

    const error = await listenForRedirect({ ...OPTIONS, port: [41_000, 41_011] }).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(error).toMatchObject({ code: 'port_unavailable' });
    expect(mockServer.listenerCount('listening')).toBe(0);
    expect(mockServer.listenerCount('error')).toBe(0);
    expect(warnings).not.toHaveBeenCalled();
  });

  it('answers 400 to a request whose target is not a URL, and still takes the callback', async () => {
    mockServer = new StandInServer(() => false);
    const redirect = await listening(OPTIONS);
    expect((await respond('//')).status).toBe(400);
    expect((await respond('/callback?state=state-1&code=the-code')).status).toBe(200);
    await expect(redirect.code).resolves.toBe('the-code');
  });

  it('answers 400 to a request with another state or none, and keeps waiting for its own', async () => {
    mockServer = new StandInServer(() => false);
    const redirect = await listening(OPTIONS);
    expect((await respond('/callback?state=other&code=their-code')).status).toBe(400);
    expect((await respond('/callback?error=access_denied')).status).toBe(400);
    expect((await respond('/callback?state=state-1&code=the-code')).status).toBe(200);
    await expect(redirect.code).resolves.toBe('the-code');
  });

  it('sends the browser on from a URL of its own, which names nothing of the page', async () => {
    mockServer = new StandInServer(() => false);
    const redirect = await listening({ ...OPTIONS, port: 5000 });
    expect((await respond('/callback/open')).status).toBe(404);

    const page = 'https://auth.example.com/authorize?state=state-1';
    expect(redirect.urlThatOpens(page)).toBe('http://127.0.0.1:5000/callback/open');
    expect(await respond('/callback/open')).toMatchObject({ status: 302, headers: { location: page } });
  });

  it('sends one browser on, and ends the sign-in when another one asks for its page', async () => {
    mockServer = new StandInServer(() => false);
    const redirect = await listening({ ...OPTIONS, port: 5000 });
    redirect.urlThatOpens('https://auth.example.com/authorize?state=state-1');
    // One that hung up before it was answered did not get the page
    expect((await respond('/callback/open', true)).status).toBe(0);
    expect((await respond('/callback/open')).status).toBe(302);

    const second = await respond('/callback/open');
    expect(second).toMatchObject({ status: 404, body: expect.stringMatching(/opened elsewhere.*start it again/) });
    expect(second.headers['location']).toBeUndefined();
    await expect(redirect.code).rejects.toMatchObject({ code: 'opened_elsewhere' });
  });

  it('answers 403 to every request of another user of the machine, and keeps waiting', async () => {
    mockServer = new StandInServer(() => false);
    const redirect = await listening({ ...OPTIONS, path: '/' });
    expect(new URL(redirect.urlThatOpens('https://auth.example.com/authorize')).pathname).toBe('/open');

    mockIsFromAnotherUser.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    expect((await respond('/open')).status).toBe(403);
    expect((await respond('/?state=state-1&code=their-code')).status).toBe(403);
    expect((await respond('/?state=state-1&code=the-code')).status).toBe(200);
    await expect(redirect.code).resolves.toBe('the-code');
  });

  it('tells a refused browser why, and the application once the time is over', async () => {
    mockServer = new StandInServer(() => false);
    const redirect = await listening({ ...OPTIONS, timeoutMs: 20 });
    mockIsFromAnotherUser.mockResolvedValueOnce(true);

    expect((await respond('/callback?state=state-1&code=c')).body).toContain('runs as another user of this machine');
    await expect(redirect.code).rejects.toMatchObject({
      code: 'timeout',
      message: 'No sign-in came back within 0s; a browser that runs as another user of this machine was refused',
    });
  });

  it('takes the response, and only that, from any user when told to', async () => {
    mockServer = new StandInServer(() => false);
    const redirect = await listening({ ...OPTIONS, callbackFromAnyUser: true });
    redirect.urlThatOpens('https://auth.example.com/authorize');
    mockIsFromAnotherUser.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(true);

    expect((await respond('/callback/open')).status).toBe(403);
    expect((await respond('/callback?state=another&code=c')).status).toBe(400);
    expect((await respond('/callback?state=state-1&code=the-code')).status).toBe(200);
    await expect(redirect.code).resolves.toBe('the-code');
  });

  it('ends the sign-in with the error a response with its own state carries', async () => {
    mockServer = new StandInServer(() => false);
    const redirect = await listening(OPTIONS);
    const res = { writeHead: jest.fn(), end: jest.fn() };
    res.writeHead.mockReturnValue(res);

    mockServer.emit('request', { url: '/callback?state=state-1&error=access_denied' }, res);

    await expect(redirect.code).rejects.toMatchObject({ code: 'access_denied' });
  });

  it('takes any free port by default', async () => {
    mockServer = new StandInServer(() => false);

    const redirect = await listening(OPTIONS);

    expect(redirect.redirectUri).toBe('http://127.0.0.1:49152/callback');
  });
});
