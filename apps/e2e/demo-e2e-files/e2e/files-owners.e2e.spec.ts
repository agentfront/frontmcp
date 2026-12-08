/**
 * E2E: uploads of the MCP files extension (#1833) belong to the signed-in user who started them, and expire. A
 * server with a two-second upload lifetime behind a mock IdP; alice and bob are two users.
 */
import type { UploadTarget } from '@frontmcp/protocol';
import { expect, McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

const FILES = 'io.modelcontextprotocol/files';
const PDF = new TextEncoder().encode('%PDF-1.7\nowned by alice\n%%EOF\n');
const ALICE_PDF = { data: PDF, name: 'alice.pdf', mimeType: 'application/pdf' };

interface UploadRequest {
  uploads: UploadTarget[];
  requestState: string;
}

describe('MCP files extension: owners and expiry E2E', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let server: TestServer;

  beforeAll(async () => {
    tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const probe = await mockOAuth.start();
    await mockOAuth.stop();
    tokenFactory = new TestTokenFactory({ issuer: probe.issuer, audience: probe.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: probe.port });
    const oauth = await mockOAuth.start();

    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-files/src/main.ts',
      project: 'demo-e2e-files',
      env: { IDP_PROVIDER_URL: oauth.baseUrl, IDP_EXPECTED_AUDIENCE: oauth.issuer, FILES_UPLOAD_TTL: '2' },
      startupTimeout: 60_000,
    });
  }, 120_000);

  afterAll(async () => {
    await server?.stop();
    await mockOAuth?.stop();
  });

  async function clientFor(sub: string): Promise<McpTestClient> {
    const token = await tokenFactory.createTestToken({ sub, claims: { sub } });
    return McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
      protocolVersion: '2026-07-28',
      capabilities: { extensions: { [FILES]: { upload: {}, download: {} } } },
    }).buildAndConnect();
  }

  it("refuses bob alice's requestState, and never shows him her bytes", async () => {
    const alice = await clientFor('alice');
    const bob = await clientFor('bob');
    try {
      const input = alice.files.inputOf(ALICE_PDF);
      const asked = (await alice.tools.call('save_document', { folder: 'a', file: input }))
        .raw as unknown as UploadRequest;
      expect(await alice.files.upload(asked.uploads[0], ALICE_PDF)).toBe(201);

      const stolen = await bob.tools.call(
        'save_document',
        { folder: 'a', file: input },
        { requestState: asked.requestState },
      );
      expect(stolen).toBeError(-32602);

      const own = await bob.tools.call('save_document', { folder: 'a', file: input });
      expect(own).toRequireUpload(['file-1']);
      const ownState = (own.raw as unknown as UploadRequest).requestState;
      const withoutBytes = await bob.tools.call(
        'save_document',
        { folder: 'a', file: input },
        { requestState: ownState },
      );
      expect(withoutBytes).toBeError('FILE_NOT_UPLOADED');

      const done = await alice.tools.call(
        'save_document',
        { folder: 'a', file: input },
        { requestState: asked.requestState },
      );
      expect(done).toBeSuccessful();
    } finally {
      await alice.disconnect();
      await bob.disconnect();
    }
  });

  it('closes a target and refuses its requestState once the upload expires', async () => {
    const alice = await clientFor('alice');
    try {
      const input = alice.files.inputOf(ALICE_PDF);
      const asked = (await alice.tools.call('save_document', { folder: 'late', file: input }))
        .raw as unknown as UploadRequest;
      expect(Date.parse(asked.uploads[0].expiresAt ?? '')).toBeLessThanOrEqual(Date.now() + 2_000);

      await new Promise((resolve) => setTimeout(resolve, 2_500));

      expect(await alice.files.upload(asked.uploads[0], ALICE_PDF)).toBe(404);
      const retry = await alice.tools.call(
        'save_document',
        { folder: 'late', file: input },
        { requestState: asked.requestState },
      );
      expect(retry).toBeError(-32602);
    } finally {
      await alice.disconnect();
    }
  });
});
