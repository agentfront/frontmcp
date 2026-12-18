/**
 * `remoteAuth: { mode: 'wag' }`: the gateway presents a Workload Authorization Grant from its assertion callback and
 * sends the token it gets with every request to the remote, in the scheme the token is bound to.
 *
 * Only `fetch` is replaced: by the remote's authorization server and a minimal MCP server that wants its token.
 */
import { JWT_BEARER_GRANT_TYPE, WAG_GRANT_PROFILE } from '@frontmcp/auth';

import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import { frontMcpRemoteAppMetadataSchema } from '../../common';
import type { RemoteWagAssertionRequest } from '../../common/metadata/app.metadata';
import { RemoteAuthError, RemoteNotConnectedError } from '../../errors';
import { McpClientService } from '../mcp-client.service';
import type { McpConnectRequest, McpRemoteAuthConfig } from '../mcp-client.types';

const REMOTE = 'https://remote.example/mcp';
const ISSUER = 'https://as.example';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** `stateless` makes the remote answer `server/discover` for MCP 2026-07-28. */
function fakeRemoteWithAuthServer({ stateless = false } = {}) {
  const tokenForms: URLSearchParams[] = [];
  const mcpAuthorizations: Array<string | null> = [];
  const mcpProofs: Array<string | null> = [];
  const issued = new Set<string>();
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = request.url;
    if (url === 'https://remote.example/.well-known/oauth-protected-resource/mcp') {
      return json({ resource: REMOTE, authorization_servers: [ISSUER] });
    }
    if (url === 'https://as.example/.well-known/oauth-authorization-server') {
      return json({
        issuer: ISSUER,
        token_endpoint: `${ISSUER}/token`,
        grant_types_supported: [JWT_BEARER_GRANT_TYPE],
        authorization_grant_profiles_supported: [WAG_GRANT_PROFILE],
      });
    }
    if (url === `${ISSUER}/token`) {
      tokenForms.push(new URLSearchParams(await request.text()));
      const bound = request.headers.get('dpop') !== null;
      const token = `${bound ? 'dpop' : 'bearer'}-token-${tokenForms.length}`;
      issued.add(token);
      return json({ access_token: token, token_type: bound ? 'DPoP' : 'Bearer', expires_in: 300, scope: '' });
    }
    if (url !== REMOTE || request.method !== 'POST') return new Response(null, { status: 404 });

    const authorization = request.headers.get('authorization');
    mcpAuthorizations.push(authorization);
    mcpProofs.push(request.headers.get('dpop'));
    const token = authorization?.split(' ')[1];
    if (!token || !issued.has(token)) return new Response(null, { status: 401 });
    const message = (await request.json()) as { id?: number; method: string };
    if (message.id === undefined) return new Response(null, { status: 202 });
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'u', version: '1' },
      },
      'tools/list': { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] },
      'tools/call': { content: [{ type: 'text', text: 'ok' }] },
      ...(stateless && { 'server/discover': { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } } }),
    };
    return json({ jsonrpc: '2.0', id: message.id, result: results[message.method] ?? {} });
  });
  return { tokenForms, mcpAuthorizations, mcpProofs };
}

function connectRequest(
  auth: McpRemoteAuthConfig,
  protocolVersion?: 'legacy' | '2026-07-28' | 'auto',
): McpConnectRequest {
  return {
    appId: 'status',
    name: 'status',
    transportType: 'http',
    url: REMOTE,
    transportOptions: { fallbackToSSE: false, protocolVersion },
    auth,
  };
}

describe("McpClientService: remoteAuth: { mode: 'wag' }", () => {
  const logger = createMockLogger();
  let service: McpClientService;

  beforeEach(() => {
    service = new McpClientService(logger, { enableHealthCheck: false, enableAutoReconnect: false });
  });

  afterEach(async () => {
    await service.dispose();
    jest.restoreAllMocks();
  });

  it('presents one grant and sends its Bearer token with every request, connecting included', async () => {
    const { tokenForms, mcpAuthorizations } = fakeRemoteWithAuthServer();
    const assertion = jest.fn(async () => 'wag-1');

    await service.connect(connectRequest({ mode: 'wag', assertion }));
    await service.callTool('status', 'echo', {});

    expect(assertion).toHaveBeenCalledTimes(1);
    expect(assertion).toHaveBeenCalledWith(expect.objectContaining({ audience: ISSUER, resource: REMOTE }));
    expect(tokenForms[0]?.get('assertion')).toBe('wag-1');
    expect(mcpAuthorizations.length).toBeGreaterThan(2);
    expect(new Set(mcpAuthorizations)).toEqual(new Set(['Bearer bearer-token-1']));
  });

  it('sends a DPoP-bound token with the DPoP scheme and a proof on every request, never as Bearer', async () => {
    const { mcpAuthorizations, mcpProofs } = fakeRemoteWithAuthServer();

    await service.connect(connectRequest({ mode: 'wag', assertion: async () => 'wag-1', dpop: true }));
    await service.callTool('status', 'echo', {});

    expect(new Set(mcpAuthorizations)).toEqual(new Set(['DPoP dpop-token-1']));
    expect(mcpProofs.every((proof) => typeof proof === 'string' && proof.length > 0)).toBe(true);
    expect(new Set(mcpProofs).size).toBe(mcpProofs.length);
  });

  it("passes each call's auth info to remoteAuth.identity and asks a token per identity", async () => {
    const { mcpAuthorizations } = fakeRemoteWithAuthServer({ stateless: true });
    const assertion = jest.fn(async (request: RemoteWagAssertionRequest) => ({
      assertion: `wag-${request.identity}`,
      identity: request.identity,
    }));

    await service.connect(
      connectRequest({ mode: 'wag', assertion, identity: (authInfo) => authInfo?.clientId ?? 'gateway' }, '2026-07-28'),
    );
    await service.callTool('status', 'echo', {}, { authInfo: { clientId: 'tenant-a' } });
    await service.callTool('status', 'echo', {}, { authInfo: { clientId: 'tenant-b' } });

    expect(assertion.mock.calls.map(([request]) => request.identity)).toEqual(['gateway', 'tenant-a', 'tenant-b']);
    expect(mcpAuthorizations.slice(-2)).toEqual(['Bearer bearer-token-2', 'Bearer bearer-token-3']);
  });

  it('does not connect when the callback fails, with RemoteAuthError', async () => {
    fakeRemoteWithAuthServer();

    const connecting = service.connect(
      connectRequest({
        mode: 'wag',
        assertion: async () => {
          throw new Error('provider down');
        },
      }),
    );

    await expect(connecting).rejects.toMatchObject({ originalError: expect.any(RemoteAuthError) });
  });

  it('connects with the corrected remoteAuth after a connect that failed', async () => {
    const { tokenForms } = fakeRemoteWithAuthServer();

    await expect(
      service.connect(connectRequest({ mode: 'wag', assertion: async () => 'wag-1', issuer: 'https://other.example' })),
    ).rejects.toMatchObject({ originalError: expect.any(RemoteAuthError) });
    await service.connect(connectRequest({ mode: 'wag', assertion: async () => 'wag-2', issuer: ISSUER }));

    expect(tokenForms.map((form) => form.get('assertion'))).toEqual(['wag-2']);
  });

  it('sends no WAG token after a failed WAG connect is followed by another auth mode', async () => {
    const { tokenForms } = fakeRemoteWithAuthServer();
    const assertion = jest.fn(async () => {
      throw new Error('provider down');
    });

    await expect(service.connect(connectRequest({ mode: 'wag', assertion }))).rejects.toThrow();
    await expect(service.connect(connectRequest({ mode: 'forward' }))).rejects.toThrow();

    expect(assertion).toHaveBeenCalledTimes(1);
    expect(tokenForms).toHaveLength(0);
  });

  it('forgets the remoteAuth of a connect that failed once it is disconnected', async () => {
    fakeRemoteWithAuthServer();
    const auth: McpRemoteAuthConfig = { mode: 'wag', assertion: async () => 'wag-1', issuer: 'https://other.example' };

    await expect(service.connect(connectRequest(auth))).rejects.toThrow();
    await service.disconnect('status');

    await expect(service.reconnect('status')).rejects.toThrow(RemoteNotConnectedError);
  });

  it("does not open the circuit breaker for other callers when one caller's identity is refused", async () => {
    fakeRemoteWithAuthServer({ stateless: true });
    const assertion = jest.fn(async (request: RemoteWagAssertionRequest) => {
      if (request.identity === 'tenant-refused') throw new Error('no grant for this tenant');
      return { assertion: `wag-${request.identity}`, identity: request.identity };
    });
    await service.connect(
      connectRequest({ mode: 'wag', assertion, identity: (authInfo) => authInfo?.clientId ?? 'gateway' }, '2026-07-28'),
    );

    for (let attempt = 0; attempt < 6; attempt++) {
      await expect(
        service.callTool('status', 'echo', {}, { authInfo: { clientId: 'tenant-refused' } }),
      ).rejects.toThrow(RemoteAuthError);
    }

    await expect(
      service.callTool('status', 'echo', {}, { authInfo: { clientId: 'tenant-ok' } }),
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
    expect(service.getCircuitBreakerStatus('status')?.state).toBe('closed');
  });

  it('serves callers with their own identities over MCP 2026-07-28 found by auto, without a session', async () => {
    const { mcpAuthorizations } = fakeRemoteWithAuthServer({ stateless: true });
    const assertion = async (request: RemoteWagAssertionRequest) => ({
      assertion: `wag-${request.identity}`,
      identity: request.identity,
    });

    await service.connect(
      connectRequest({ mode: 'wag', assertion, identity: (authInfo) => authInfo?.clientId ?? 'gateway' }, 'auto'),
    );
    await service.callTool('status', 'echo', {}, { authInfo: { clientId: 'tenant-a' } });
    await service.callTool('status', 'echo', {}, { authInfo: { clientId: 'tenant-b' } });

    expect(service.getConnectionStatus('status')?.sessionId).toBeUndefined();
    expect(mcpAuthorizations.slice(-2)).toEqual(['Bearer bearer-token-2', 'Bearer bearer-token-3']);
  });

  it.each([undefined, 'legacy'] as const)(
    'refuses remoteAuth.identity on a session transport (protocolVersion %s) before asking for a grant',
    async (protocolVersion) => {
      const { tokenForms, mcpAuthorizations } = fakeRemoteWithAuthServer({ stateless: true });
      const assertion = jest.fn(async () => 'wag-1');

      await expect(
        service.connect(connectRequest({ mode: 'wag', assertion, identity: () => 'tenant-a' }, protocolVersion)),
      ).rejects.toMatchObject({ originalError: { code: 'UNSUPPORTED_REMOTE_AUTH' } });

      expect(assertion).not.toHaveBeenCalled();
      expect(tokenForms).toHaveLength(0);
      expect(mcpAuthorizations).toHaveLength(0);
      expect(service.isConnected('status')).toBe(false);
    },
  );

  it('refuses remoteAuth.identity with auto when the remote does not answer MCP 2026-07-28', async () => {
    fakeRemoteWithAuthServer();

    const connecting = service.connect(
      connectRequest({ mode: 'wag', assertion: async () => 'wag-1', identity: () => 'tenant-a' }, 'auto'),
    );

    await expect(connecting).rejects.toThrow('remoteAuth.identity needs a remote on MCP 2026-07-28');
    expect(service.isConnected('status')).toBe(false);
  });

  it('still opens a session for remoteAuth wag without identity', async () => {
    fakeRemoteWithAuthServer();

    await service.connect(connectRequest({ mode: 'wag', assertion: async () => 'wag-1' }, 'legacy'));

    expect(service.isConnected('status')).toBe(true);
  });
});

describe('remoteAuth wag config', () => {
  const app = { name: 'status', urlType: 'url', url: 'https://status.example/mcp', standalone: false };

  it('keeps the callback and the options', () => {
    const assertion = async () => 'wag-1';
    const remoteAuth = { mode: 'wag', assertion, scope: 'status:read', issuer: ISSUER, requireAdvertisedProfile: true };

    expect(frontMcpRemoteAppMetadataSchema.parse({ ...app, remoteAuth }).remoteAuth).toEqual(remoteAuth);
  });

  it('refuses an assertion that is not a function', () => {
    expect(() =>
      frontMcpRemoteAppMetadataSchema.parse({ ...app, remoteAuth: { mode: 'wag', assertion: 'wag-1' } }),
    ).toThrow('remoteAuth.assertion must be a function');
  });

  it('refuses a dpop option that is neither a boolean nor a key', () => {
    expect(() =>
      frontMcpRemoteAppMetadataSchema.parse({
        ...app,
        remoteAuth: { mode: 'wag', assertion: async () => 'wag-1', dpop: 'yes' },
      }),
    ).toThrow('remoteAuth.dpop must be true, false or a DpopKey');
  });
});
