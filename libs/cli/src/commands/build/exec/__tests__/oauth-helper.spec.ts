import * as net from 'node:net';

import { generateOAuthHelperSource } from '../cli-runtime/oauth-helper';

interface CallbackHelper {
  startCallbackServer(port: number, timeoutMs: number, expectedState?: string): Promise<{ code: string }>;
}

function loadHelper(): CallbackHelper {
  const module = { exports: {} as CallbackHelper };
  new Function('module', 'exports', 'require', generateOAuthHelperSource('test-app'))(module, module.exports, require);
  return module.exports;
}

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
});
