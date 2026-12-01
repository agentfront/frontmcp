/**
 * A Nest application on Express and on Fastify serves FrontMCP through FrontMcpModule, next to its own controllers.
 */
import { expect, test } from '@frontmcp/testing';

// tsx needs experimentalDecorators for Nest's parameter decorators
const SERVER_COMMAND =
  'npx tsx --tsconfig apps/e2e/demo-e2e-nestjs/tsconfig.tsx.json apps/e2e/demo-e2e-nestjs/src/main.ts';

// Nest's body parser refuses a JSON body over 100kb (main.ts sets the same limit on Fastify)
const TEXT_OVER_NEST_LIMIT = 'x'.repeat(200 * 1024);

const JSON_HEADERS = { 'content-type': 'application/json' };

for (const platform of ['express', 'fastify']) {
  test.describe(`FrontMCP inside a Nest application on ${platform}`, () => {
    test.use({
      server: SERVER_COMMAND,
      project: 'demo-e2e-nestjs',
      publicMode: true,
      entryPath: '/mcp',
      env: { NEST_PLATFORM: platform },
    });

    test('initializes a session and calls a tool that uses a Nest provider', async ({ mcp }) => {
      expect(mcp.serverInfo.name).toBe('Demo E2E NestJS');
      expect(mcp.sessionId).toBeTruthy();

      const result = await mcp.tools.call('greet', { name: 'Ada' });

      expect(result).toBeSuccessful();
      expect(result).toHaveTextContent('Hello, Ada, from a Nest provider');
    });

    test('serves a FrontMCP http.routes fetch route with the body as it was sent', async ({ server }) => {
      const sentBody = '{ "spaced" :   [1,  2] }';

      const response = await fetch(`${server.info.baseUrl}/webhooks/echo`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: sentBody,
      });

      expect(response.status).toBe(200);
      expect(await response.text()).toBe(sentBody);
    });

    test('serves the Nest controllers next to FrontMCP, with their JSON parsed by Nest', async ({ server }) => {
      const greeting = await fetch(`${server.info.baseUrl}/greetings/ada`);
      const parsed = await fetch(`${server.info.baseUrl}/greetings`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ name: 'ada' }),
      });
      const health = await fetch(`${server.info.baseUrl}/health`);

      expect(await greeting.json()).toEqual({ message: 'Hello, ada, from a Nest provider' });
      expect(await parsed.json()).toEqual({ parsedByNest: { name: 'ada' } });
      expect(await health.json()).toEqual({ status: 'ok', servedBy: 'nest' });
    });

    test("reads a tools/call body over Nest's body limit, which Nest's body parser refuses", async ({
      mcp,
      server,
    }) => {
      const result = await mcp.tools.call('measure', { text: TEXT_OVER_NEST_LIMIT });
      const nestResponse = await fetch(`${server.info.baseUrl}/greetings`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ text: TEXT_OVER_NEST_LIMIT }),
      });

      expect(result).toBeSuccessful();
      expect(result).toHaveTextContent(`${TEXT_OVER_NEST_LIMIT.length} characters`);
      expect(nestResponse.ok).toBe(false);
    });
  });
}

test.describe('FrontMCP inside a Nest application, protocol 2026-07-28', () => {
  test.use({
    server: SERVER_COMMAND,
    project: 'demo-e2e-nestjs',
    publicMode: true,
    entryPath: '/mcp',
    protocolVersion: '2026-07-28',
  });

  test('calls a tool statelessly, with no session', async ({ mcp }) => {
    const result = await mcp.tools.call('greet', { name: 'Grace' });

    expect(mcp.protocolVersion).toBe('2026-07-28');
    expect(mcp.sessionId).toBe('');
    expect(result).toHaveTextContent('Hello, Grace, from a Nest provider');
  });
});
