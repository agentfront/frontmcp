/**
 * A credential a tool resolved through `this.authProviders` never reaches the client (#1673, BC2-072): its value is
 * replaced with `[REDACTED]` in the result text (escaped JSON text included), `structuredContent` and the error, also
 * on a cache hit, and the server logs one warning per request naming the provider, never the value.
 */
import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

import { SIGNER_KEY } from '../src/apps/credential-redaction';

const TOKEN = 'github-e2e-redaction-placeholder';
const WARNING = 'replaced with [REDACTED]';

describe('credential values in tool results', () => {
  let server: TestServer;
  let client: McpTestClient;

  beforeAll(async () => {
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-providers/src/credential-redaction.main.ts',
      project: 'demo-e2e-providers',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
    });
    client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
    }).buildAndConnect();
  }, 90000);

  afterAll(async () => {
    await client?.disconnect();
    await server?.stop();
  });

  const warnings = () => server.getLogs().filter((line) => line.includes(WARNING));

  /** Call a tool and answer its result with the warnings the call logged, which can reach the logs after its answer. */
  async function call(tool: string, warningsExpected = 1) {
    const before = warnings().length;
    const result = await client.tools.call(tool, {});
    const deadline = Date.now() + (warningsExpected > 0 ? 5_000 : 300);
    while (warnings().length - before < Math.max(warningsExpected, 1) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return { result, logged: warnings().slice(before) };
  }

  it('replaces the token in the result text and logs one warning naming the provider', async () => {
    const { result, logged } = await call('answer-credential-text');

    expect(result).toBeSuccessful();
    expect(result).toHaveTextContent('GitHub token: [REDACTED]');
    expect(JSON.stringify(result.raw)).not.toContain(TOKEN);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('Tool "answer-credential-text" answered with');
    expect(logged[0]).toContain('provider "github"');
    expect(server.getLogs().join('\n')).not.toContain(TOKEN);
  });

  it('replaces it in structuredContent, its Authorization header included, with one warning', async () => {
    const { result, logged } = await call('answer-credential-structured');

    expect(result).toBeSuccessful();
    expect(result.raw.structuredContent).toEqual({
      token: '[REDACTED]',
      authorization: 'Bearer [REDACTED]',
      note: 'kept',
    });
    expect(JSON.stringify(result.raw)).not.toContain(TOKEN);
    expect(logged).toHaveLength(1);
  });

  it('replaces it in the error a tool fails with, its remedy included', async () => {
    const { result, logged } = await call('fail-with-credential');

    expect(result).toBeError();
    expect(result).toHaveTextContent('GitHub refused [REDACTED]');
    expect(result).toHaveTextContent('Connect GitHub again: [REDACTED] expired');
    expect(JSON.stringify(result.raw)).not.toContain(TOKEN);
    expect(logged).toEqual([expect.stringContaining('Tool "fail-with-credential" threw an error carrying')]);
  });

  it('serializes what get() returned redacted, so there is nothing left to replace', async () => {
    const { result, logged } = await call('serialize-credential', 0);

    expect(result).toBeSuccessful();
    expect(result).toHaveTextContent('[REDACTED]');
    expect(JSON.stringify(result.raw)).not.toContain(TOKEN);
    expect(logged).toEqual([]);
  });

  it('replaces a multiline key in JSON text, where its newlines are escaped', async () => {
    const { result, logged } = await call('answer-signing-key');

    expect(result).toBeSuccessful();
    expect(result).toHaveTextContent('{"key":"[REDACTED]"}');
    expect(JSON.stringify(result.raw)).not.toContain('signer-e2e-key-placeholder');
    expect(JSON.stringify(result.raw)).not.toContain(JSON.stringify(SIGNER_KEY).slice(1, -1));
    expect(logged).toHaveLength(1);
  });

  it('keeps the token out of a cached answer, on the call that caches it and on the hit', async () => {
    const first = await call('cached-credential');
    const hit = await call('cached-credential');

    for (const { result } of [first, hit]) {
      expect(result).toBeSuccessful();
      expect(result).toHaveTextContent('[REDACTED]');
      expect(JSON.stringify(result.raw)).not.toContain(TOKEN);
    }
    expect(hit.result).toHaveTextContent('"runs":1');
  });
});
