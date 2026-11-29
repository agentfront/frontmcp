import { EventEmitter } from 'node:events';
import * as net from 'node:net';

import { generateOAuthHelperSource } from '../cli-runtime/oauth-helper';

interface CallbackHelper {
  startCallbackServer(port: number, timeoutMs: number, expectedState?: string): Promise<{ code: string }>;
}

interface Launch {
  command: string;
  args: string[];
  options: { shell?: unknown };
}

/** The generated helper, with a `child_process` that records the programs it starts. */
function loadHelper() {
  const launches: Launch[] = [];
  const childProcess = {
    spawn: (command: string, args: string[], options: Launch['options'] = {}) => {
      launches.push({ command, args, options });
      const child = new EventEmitter() as EventEmitter & { unref: () => void };
      child.unref = () => undefined;
      return child;
    },
  };
  const module = { exports: {} as Record<string, unknown> };
  const load = (name: string) => (name === 'child_process' ? childProcess : require(name));
  new Function('require', 'module', 'exports', generateOAuthHelperSource('test-app'))(load, module, module.exports);
  return {
    openBrowser: module.exports['openBrowser'] as (url: string) => void,
    startOAuthLogin: module.exports['startOAuthLogin'] as (options: Record<string, unknown>) => Promise<unknown>,
    startCallbackServer: module.exports['startCallbackServer'] as CallbackHelper['startCallbackServer'],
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

  it('fails a login whose server URL is not http or https before it looks for a port', async () => {
    const { startOAuthLogin, launches } = loadHelper();

    await expect(
      startOAuthLogin({ serverUrl: 'file:///tmp/server', portStart: 0, portEnd: 0, timeout: 1000 }),
    ).rejects.toThrow('Only http and https URLs');
    expect(launches).toEqual([]);
  });
});
