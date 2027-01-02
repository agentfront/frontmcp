import { EventEmitter } from 'node:events';
import * as http from 'node:http';
import * as net from 'node:net';

import { generateOAuthHelperSource } from '../cli-runtime/oauth-helper';

interface CallbackHelper {
  startCallbackServer(port: number, timeoutMs: number, expectedState?: string): Promise<{ code: string }>;
}

interface Launch {
  command: string;
  args: string[];
  options: { shell?: unknown };
  input?: string;
}

/** The generated helper, with a `child_process` that records the programs it starts, and the table of connections. */
function loadHelper(connectionTable?: () => string) {
  const launches: Launch[] = [];
  const childProcess = {
    spawn: (command: string, args: string[], options: Launch['options'] = {}) => {
      const launch: Launch = { command, args, options };
      launches.push(launch);
      const stdin = Object.assign(new EventEmitter(), { end: (input: string) => (launch.input = input) });
      return Object.assign(new EventEmitter(), { unref: () => undefined, stdin });
    },
  };
  const module = { exports: {} as Record<string, unknown> };
  const fs = {
    readFileSync: () => {
      if (!connectionTable) throw new Error('EACCES');
      return connectionTable();
    },
  };
  const stubs: Record<string, unknown> = { child_process: childProcess, fs };
  const load = (name: string) => stubs[name] ?? require(name);
  new Function('require', 'module', 'exports', generateOAuthHelperSource('test-app'))(load, module, module.exports);
  return {
    openBrowser: module.exports['openBrowser'] as (url: string) => void,
    startOAuthLogin: module.exports['startOAuthLogin'] as (options: Record<string, unknown>) => Promise<unknown>,
    exchangeCodeForToken: module.exports['exchangeCodeForToken'] as (...args: string[]) => Promise<unknown>,
    startCallbackServer: module.exports['startCallbackServer'] as CallbackHelper['startCallbackServer'],
    describeAccount: module.exports['describeAccount'] as (credential: Record<string, unknown>) => string,
    launches,
  };
}

function onPlatform(platform: NodeJS.Platform, run: () => void): void {
  const original = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    run();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

const AUTHORIZE_URL = 'https://auth.example.com/oauth/authorize?response_type=code&client_id=test-app&state=abc';

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe('generateOAuthHelperSource', () => {
  it('should return valid JavaScript source', () => {
    const source = generateOAuthHelperSource('test-app');
    expect(source).toContain('function findAvailablePort');
    expect(source).toContain('function generateCodeVerifier');
    expect(source).toContain('function generateCodeChallenge');
    expect(source).toContain('function startCallbackServer');
    expect(source).toContain('function exchangeCodeForToken');
    expect(source).toContain('function openBrowser');
    expect(source).toContain('function startOAuthLogin');
    expect(source).toContain('module.exports');
  });

  it('should embed app name in generated source', () => {
    const source = generateOAuthHelperSource('my-mcp-app');
    expect(source).toContain('"my-mcp-app"');
  });

  it('should be evaluable JavaScript', () => {
    const source = generateOAuthHelperSource('test-app');
    expect(() => {
      new Function(source);
    }).not.toThrow();
  });

  it('should use PKCE S256 challenge method', () => {
    const source = generateOAuthHelperSource('test-app');
    expect(source).toContain('sha256');
    expect(source).toContain('base64url');
    expect(source).toContain('code_challenge_method=S256');
  });

  it('should support platform-aware browser opening', () => {
    const source = generateOAuthHelperSource('test-app');
    expect(source).toContain("'darwin'");
    expect(source).toContain("'win32'");
    expect(source).toContain("'xdg-open'");
  });

  it('should handle callback server with code and state', () => {
    const source = generateOAuthHelperSource('test-app');
    expect(source).toContain('/callback');
    expect(source).toContain('parsed.query.code');
    expect(source).toContain('parsed.query.state');
  });

  it('should exchange code for token via POST', () => {
    const source = generateOAuthHelperSource('test-app');
    expect(source).toContain('/oauth/token');
    expect(source).toContain('application/x-www-form-urlencoded');
    expect(source).toContain('grant_type=authorization_code');
  });

  it('should verify state parameter in login flow', () => {
    const source = generateOAuthHelperSource('test-app');
    expect(source).toContain('state mismatch');
  });

  it('should export all required functions', () => {
    const source = generateOAuthHelperSource('test-app');
    expect(source).toContain('findAvailablePort:');
    expect(source).toContain('generateCodeVerifier:');
    expect(source).toContain('generateCodeChallenge:');
    expect(source).toContain('startCallbackServer:');
    expect(source).toContain('exchangeCodeForToken:');
    expect(source).toContain('openBrowser:');
    expect(source).toContain('startOAuthLogin:');
  });

  it('should handle OAuth errors from callback', () => {
    const source = generateOAuthHelperSource('test-app');
    expect(source).toContain('parsed.query.error');
    expect(source).toContain('Authentication Failed');
  });

  it('should support --no-browser mode', () => {
    const source = generateOAuthHelperSource('test-app');
    expect(source).toContain('noBrowser');
    expect(source).toContain('Open this URL in your browser');
  });

  it('should handle token exchange error responses', () => {
    const source = generateOAuthHelperSource('test-app');
    expect(source).toContain('error_description');
    expect(source).toContain('Token exchange failed');
  });

  describe('the callback page', () => {
    const page = (port: number, query: string) =>
      fetch(`http://127.0.0.1:${port}/callback?${query}`, { headers: { connection: 'close' } });

    it('answers a fixed failure page for an error, and reports the error in the terminal', async () => {
      const port = await freePort();
      const login = loadHelper().startCallbackServer(port, 5_000);
      const failed = expect(login).rejects.toThrow('OAuth error: access_denied');

      const response = await page(port, 'error=access_denied');
      const html = await response.text();

      expect(html).toContain('Authentication Failed');
      expect(html).not.toContain('access_denied');
      await failed;
    });

    it('answers a callback for another sign-in and keeps waiting for its own', async () => {
      const port = await freePort();
      const login = loadHelper().startCallbackServer(port, 5_000, 'expected-state');

      const stray = await page(port, 'code=other&state=other-state');
      expect(stray.status).toBe(400);
      await stray.text();
      const own = await page(port, 'code=mine&state=expected-state');
      await own.text();

      await expect(login).resolves.toEqual({ code: 'mine', state: 'expected-state' });
    });
  });

  describe('the account of a stored credential', () => {
    const server = 'https://auth.example.com';
    const tokenOf = (claims: unknown) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
    const nour = { email: 'nour@example.com', sub: 'user-1' };

    it.each([
      ['the access token', { token: tokenOf(nour) }, 'nour@example.com (user-1)'],
      ['a token with a subject only', { token: tokenOf({ sub: 'user-1' }) }, 'user-1'],
      ['the answer of the server, for an opaque token', { token: 'opaque', user: nour }, 'nour@example.com (user-1)'],
      ['a name with characters that do not show', { token: tokenOf({ sub: 'a\u001b[2K\u200b' }) }, 'a\\u001b[2K\\u200b'],
    ])('is read from %s', (_source, credential, account) => {
      const described = loadHelper().describeAccount({ ...credential, metadata: { serverUrl: server } });
      expect(described).toBe(`Signed in as ${account} at ${server}`);
    });

    it('is the one of the ID token of a native sign-in', () => {
      const nativeTokens = { idToken: tokenOf(nour) };
      const credential = { token: tokenOf({ sub: 'another-format' }), metadata: { serverUrl: server, nativeTokens } };
      expect(loadHelper().describeAccount(credential)).toBe(`Signed in as nour@example.com (user-1) at ${server}`);
    });

    it.each(['opaque', tokenOf(null), tokenOf({ sub: 7, email: ['nour@example.com'] })])('can be missing: %s', (token) => {
      expect(loadHelper().describeAccount({ token, metadata: { serverUrl: server } })).toBe(
        `Signed in at ${server}. The token does not name its account.`,
      );
    });
  });

  describe('openBrowser', () => {
    it.each([
      ['darwin', 'open', [AUTHORIZE_URL]],
      ['linux', 'xdg-open', [AUTHORIZE_URL]],
      ['win32', 'rundll32', ['url.dll,FileProtocolHandler', AUTHORIZE_URL]],
    ] as const)('on %s starts %s with the whole URL as one argument', (platform, command, args) => {
      const { openBrowser, launches } = loadHelper();

      onPlatform(platform, () => openBrowser(AUTHORIZE_URL));

      expect(launches).toEqual([{ command, args, options: { detached: true, stdio: 'ignore' } }]);
    });

    it.each(['file:///etc/hosts', 'javascript:alert(1)', 'C:\\Windows\\notepad.exe', '-a Calculator', ''])(
      'opens only http and https URLs, not %j',
      (target) => {
        const { openBrowser, launches } = loadHelper();

        expect(() => onPlatform('win32', () => openBrowser(target))).toThrow('Only http and https URLs');
        expect(launches).toEqual([]);
      },
    );

    it('opens an http URL', () => {
      const { openBrowser, launches } = loadHelper();

      onPlatform('linux', () => openBrowser('http://127.0.0.1:3000/oauth/authorize'));

      expect(launches).toHaveLength(1);
    });
  });

  describe('the login page', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    afterEach(() => {
      Object.defineProperty(process, 'platform', platform);
      jest.restoreAllMocks();
    });

    /** Starts a login on a platform; `during` runs while it waits for its callback. */
    async function loginOn(
      os: NodeJS.Platform,
      during?: (port: number) => Promise<void>,
      table?: () => string,
      noBrowser = false,
    ) {
      const printed = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      printed.mockClear();
      Object.defineProperty(process, 'platform', { value: os });
      const helper = loadHelper(table);
      const port = await freePort();
      const options = { serverUrl: 'https://auth.example.com', portStart: port, portEnd: port, timeout: during ? 1_000 : 300, noBrowser };
      const ended = expect(helper.startOAuthLogin(options)).rejects.toThrow('timed out');
      while (!printed.mock.calls.some(([line]) => String(line).startsWith('Waiting'))) await new Promise((resolve) => setTimeout(resolve, 5));
      await during?.(port);
      await ended;
      return { port, launches: helper.launches };
    }

    it('reaches osascript on its standard input', async () => {
      const { launches } = await loginOn('darwin');
      expect(launches).toMatchObject([{ command: 'osascript', args: ['-'] }]);
      expect(launches[0].input).toMatch(
        /^open location "https:\/\/auth\.example\.com\/oauth\/authorize\?[^"]*state=[^"]*"\n$/,
      );
    });

    it('is where the URL that xdg-open gets sends the browser', async () => {
      const { port, launches } = await loginOn('linux', async (listening) => {
        const answer = await fetch(`http://127.0.0.1:${listening}/open`, { redirect: 'manual' });
        expect(answer.status).toBe(302);
        expect(answer.headers.get('location')).toMatch(/^https:\/\/auth\.example\.com\/oauth\/authorize\?.*state=/);
      });
      expect(launches).toMatchObject([{ command: 'xdg-open', args: [`http://127.0.0.1:${port}/open`] }]);
    });

    it('reaches rundll32 as an argument', async () => {
      const { launches } = await loginOn('win32');
      expect(launches).toMatchObject([
        { command: 'rundll32', args: ['url.dll,FileProtocolHandler', expect.stringContaining('/oauth/authorize?')] },
      ]);
    });

    it.each([
      ['darwin', false],
      ['win32', false],
      ['darwin', true],
      ['win32', true],
      ['linux', true],
    ] as const)('is no page of the callback server on %s (--no-browser: %s)', async (os, noBrowser) => {
      const visit = async (listening: number) => {
        const answer = await fetch(`http://127.0.0.1:${listening}/open`, { redirect: 'manual' });
        expect(answer.status).toBe(404);
      };
      const { launches } = await loginOn(os, visit, undefined, noBrowser);
      expect(launches).toHaveLength(noBrowser ? 0 : 1);
    });

    /** The answer to a browser whose connection the table gives to user `uid`, or does not hold. */
    async function answerTo(uid: number | undefined): Promise<{ status?: number; body: string }> {
      const hex = (port = 0) => port.toString(16).toUpperCase().padStart(4, '0');
      let table = '';
      let answered = { body: '' } as { status?: number; body: string };
      const visit = (listening: number) =>
        new Promise<void>((resolve, reject) => {
          const request = http.get(`http://127.0.0.1:${listening}/open`, { agent: false }, (response) => {
            let body = '';
            response.on('data', (chunk) => (body += chunk));
            response.on('end', () => {
              answered = { status: response.statusCode, body };
              resolve();
            });
          });
          request.on('error', reject);
          request.on('socket', (socket) =>
            socket.on('connect', () => {
              if (uid === undefined) return;
              const ends = `0100007F:${hex(socket.localPort)} 0100007F:${hex(listening)}`;
              const row = (itsEnds: string, owner?: number) =>
                `0: ${itsEnds} 01 00000000:00000000 00:00000000 00000000 ${owner} 0 1\n`;
              // The user has a connection from the same port to another address
              table = row(ends.replace(' 01', ' 02'), process.getuid?.()) + row(ends, uid);
            }),
          );
        });
      await loginOn('linux', visit, () => table);
      return answered;
    }

    it('is opened by a browser of the user, or one the system does not show as another user', async () => {
      const own = (process.getuid as () => number)();
      for (const uid of [own, 0, undefined]) expect((await answerTo(uid)).status).toBe(302);
    });

    it('is given to one browser: a second one that asks for it ends the login', async () => {
      const printed = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      printed.mockClear();
      Object.defineProperty(process, 'platform', { value: 'linux' });
      const port = await freePort();
      const options = { serverUrl: 'https://auth.example.com', portStart: port, portEnd: port, timeout: 10_000 };
      const ended = expect(loadHelper().startOAuthLogin(options)).rejects.toThrow('opened elsewhere before');
      while (!printed.mock.calls.some(([line]) => String(line).startsWith('Waiting')))
        await new Promise((resolve) => setTimeout(resolve, 5));

      const open = () => fetch(`http://127.0.0.1:${port}/open`, { redirect: 'manual' });
      expect((await open()).status).toBe(302);
      const second = await open();
      expect([second.status, second.headers.get('location')]).toEqual([404, null]);
      expect(await second.text()).toContain('Start it again');
      await ended;
    });

    it('is refused to a browser of another user, which is told how to go on, as the terminal is', async () => {
      const printed = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const notice = expect.stringContaining('run the login with --no-browser and open the URL it prints');
      const user = jest.spyOn(process as { getuid(): number }, 'getuid').mockReturnValue(1000);

      expect(await answerTo(1001)).toEqual({ status: 403, body: notice });
      expect(printed.mock.calls).toEqual([[notice]]);
      user.mockRestore();
    });
  });

  it('fails a login whose port was taken in the meantime', async () => {
    const taken = net.createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
    const { port } = taken.address() as net.AddressInfo;

    await expect(loadHelper().startCallbackServer(port, 5_000)).rejects.toThrow('EADDRINUSE');
    await new Promise<void>((resolve) => taken.close(() => resolve()));
  });

  it.each([
    ['its description', { error: 'invalid_grant', error_description: 'Code\u001b[2J expired\n' }, 'Code[2J expired'],
    ['its error', { error: 'invalid_grant' }, 'invalid_grant'],
    ['the start of a long one', { error: 'x'.repeat(500) }, 'x'.repeat(200)],
  ])('fails with what the token endpoint refused the code with: %s', async (_part, answer, shown) => {
    const server = http.createServer((_request, response) => response.end(JSON.stringify(answer)));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;

    const exchange = loadHelper().exchangeCodeForToken(origin, 'code', 'verifier', `${origin}/callback`, 'desk');

    await expect(exchange).rejects.toThrow(new Error(`Token exchange failed: ${shown}`));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('fails a login whose server URL is not http or https before it looks for a port', async () => {
    const { startOAuthLogin, launches } = loadHelper();

    await expect(
      startOAuthLogin({ serverUrl: 'file:///tmp/server', portStart: 0, portEnd: 0, timeout: 1000 }),
    ).rejects.toThrow('Only http and https URLs');
    expect(launches).toEqual([]);
  });
});
