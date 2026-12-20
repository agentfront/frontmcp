/**
 * A stdio caller's identity from the environment (`auth.stdio`, #1625): a token verified as an HTTP bearer is,
 * the local OS user, or claims a function builds. Authorities apply to it as to an HTTP caller with the same claims.
 */
import { userInfo } from 'os';
import { join } from 'path';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';

import { McpClient, McpStdioClientTransport, startRuntime } from '@frontmcp/testing';

import { StdioJsonRpcProcess } from './helpers/stdio-json-rpc';

const projectPath = join(__dirname, '..');
const entrypointPath = join(projectPath, 'src/stdio-identity-entrypoint.ts');
const IDENTITY_PROVIDER = 'https://idp.stdio.example.test';
const IDENTITY_AUDIENCE = 'https://stdio.example.test/mcp';

interface Whoami {
  sub: string;
  isAnonymous: boolean;
  tenantId: string | null;
}

let signingKey: CryptoKey;
let jwks: string;

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  signingKey = privateKey;
  jwks = JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'stdio-e2e', alg: 'RS256', use: 'sig' }] });
});

function signToken(claims: Record<string, unknown>, expiresIn = '10m'): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'stdio-e2e' })
    .setIssuer(IDENTITY_PROVIDER)
    .setAudience(IDENTITY_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(signingKey);
}

function textOf(result: unknown): string {
  return ((result as { content: Array<{ text: string }> }).content[0] ?? { text: '' }).text;
}

describe('stdio caller identity', () => {
  const clients: McpClient[] = [];

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
  });

  async function connect(env: Record<string, string>): Promise<McpClient> {
    const transport = new McpStdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', entrypointPath],
      env: { ...(process.env as Record<string, string>), ...env },
      cwd: projectPath,
    });
    const client = new McpClient({ name: 'stdio-identity-e2e', version: '1.0.0' }, { capabilities: {} });
    clients.push(client);
    await client.connect(transport);
    return client;
  }

  async function whoami(client: McpClient): Promise<Whoami> {
    return JSON.parse(textOf(await client.callTool({ name: 'whoami', arguments: {} }))) as Whoami;
  }

  async function adminReport(client: McpClient): Promise<string> {
    const report = JSON.parse(textOf(await client.callTool({ name: 'admin-report', arguments: {} }))) as {
      value: string;
    };
    return report.value;
  }

  describe("identity 'env'", () => {
    it('serves the caller a verified FRONTMCP_STDIO_TOKEN names, with its tenant and authorities', async () => {
      const token = await signToken({ sub: 'user-42', roles: ['admin'], org: 'acme' });
      const client = await connect({ STDIO_IDENTITY: 'env', IDENTITY_JWKS: jwks, FRONTMCP_STDIO_TOKEN: token });

      expect(await whoami(client)).toEqual({ sub: 'user-42', isAnonymous: false, tenantId: 'acme' });
      expect(await adminReport(client)).toBe('admin report');
      const context = await client.callTool({ name: 'context-caller', arguments: {} });
      expect(JSON.parse(textOf(context))).toEqual({ caller: 'user-42' });
    }, 60000);

    it('refuses a tool whose authorities the token does not meet, as over HTTP', async () => {
      const token = await signToken({ sub: 'user-7', roles: ['viewer'], org: 'acme' });
      const client = await connect({ STDIO_IDENTITY: 'env', IDENTITY_JWKS: jwks, FRONTMCP_STDIO_TOKEN: token });

      await expect(adminReport(client)).rejects.toThrow(/-32602/);
    }, 60000);

    it('serves the same caller to a 2026-07-28 request', async () => {
      const token = await signToken({ sub: 'user-2026', org: 'acme' });
      const server = StdioJsonRpcProcess.start(entrypointPath, projectPath, {
        STDIO_IDENTITY: 'env',
        IDENTITY_JWKS: jwks,
        FRONTMCP_STDIO_TOKEN: token,
      });
      try {
        const { result } = await server.request({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'whoami',
            arguments: {},
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'stdio-e2e', version: '1.0.0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        });
        expect(JSON.parse(textOf(result))).toMatchObject({ sub: 'user-2026', isAnonymous: false });
        const { result: context } = await server.request({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'context-caller',
            arguments: {},
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'stdio-e2e', version: '1.0.0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        });
        expect(JSON.parse(textOf(context))).toEqual({ caller: 'user-2026' });
      } finally {
        await server.stop();
      }
    }, 60000);

    it('presents the token in the header and scheme static mode reads', async () => {
      const client = await connect({
        STDIO_IDENTITY: 'static',
        STATIC_TOKEN: 'stdio-static-e2e-value',
        FRONTMCP_STDIO_TOKEN: 'stdio-static-e2e-value',
      });

      const caller = await whoami(client);
      expect(caller.isAnonymous).toBe(false);
      expect(caller.sub).toMatch(/^static:/);
    }, 60000);

    it.each([
      ['an expired token', async () => signToken({ sub: 'user-1' }, '-1m'), /refused the token/],
      ['a token from another key', async () => 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln', /refused the token/],
      ['a token that names no tenant', async () => signToken({ sub: 'user-3' }), /refused the token/],
      ['no token', async () => '', /found no token/],
    ])(
      'fails at startup with %s, saying why on stderr',
      async (_case, makeToken, reason) => {
        const token = await makeToken();
        const server = StdioJsonRpcProcess.start(entrypointPath, projectPath, {
          STDIO_IDENTITY: 'env',
          IDENTITY_JWKS: jwks,
          FRONTMCP_STDIO_TOKEN: token,
        });

        expect(await server.whenExited()).toBe(1);
        expect(server.stderrLines.join('\n')).toMatch(reason);
        expect(server.stdoutLines).toEqual([]);
      },
      60000,
    );
  });

  it("@frontmcp/testing's stdio runtime hands connect({ token }) to the server as its identity", async () => {
    const runtime = await startRuntime('stdio', {
      stdio: {
        command: process.execPath,
        args: ['--import', 'tsx', entrypointPath],
        cwd: projectPath,
        env: { STDIO_IDENTITY: 'env', IDENTITY_JWKS: jwks },
      },
    });
    try {
      const client = await runtime.connect({ token: await signToken({ sub: 'runtime-user', org: 'acme' }) });
      const result = await client.callTool({ name: 'whoami', arguments: {} });
      expect(JSON.parse(textOf(result))).toMatchObject({ sub: 'runtime-user', isAnonymous: false });
    } finally {
      await runtime.stop();
    }
  }, 60000);

  describe("identity 'os-user'", () => {
    it('names the local OS user, without the admin role', async () => {
      const client = await connect({ STDIO_IDENTITY: 'os-user' });

      expect(await whoami(client)).toEqual({
        sub: `os-user:${userInfo().username}`,
        isAnonymous: false,
        tenantId: null,
      });
      await expect(adminReport(client)).rejects.toThrow(/-32602/);
    }, 60000);
  });

  describe('identity function', () => {
    it('serves the claims it builds from the environment', async () => {
      const client = await connect({ STDIO_IDENTITY: 'function', CLI_USER: 'dana', CLI_ROLES: 'admin' });

      expect(await whoami(client)).toMatchObject({ sub: 'cli:dana', isAnonymous: false });
      expect(await adminReport(client)).toBe('admin report');
    }, 60000);

    it('leaves the caller anonymous when it returns none', async () => {
      const client = await connect({ STDIO_IDENTITY: 'function', CLI_USER: '' });

      expect(await whoami(client)).toMatchObject({ isAnonymous: true });
    }, 60000);
  });
});
