/**
 * E2E: an in-process client sees what an HTTP client of the same server sees (#1705).
 *
 * - `create()`, `createDirect()` and `connect()` give a tool the HTTP `authInfo` keys, and an anonymous caller when
 *   they name none, as an HTTP request without a token is served.
 * - `DirectMcpServer.callTool()` answers a tool error with the `isError` result an MCP client gets.
 * - The LLM adapters return one result shape each, and give a namespaced tool a name the model takes.
 */
import {
  connect,
  connectLangChain,
  connectOpenAI,
  connectVercelAI,
  create,
  FrontMcpInstance,
  type DirectMcpServer,
  type OpenAITool,
} from '@frontmcp/sdk';
import { McpTestClient, TestServer } from '@frontmcp/testing';

import { callerConfig, callerCreateConfig } from '../src/caller-config';

interface CallerShape {
  keys: string[];
  extraKeys: string[];
  principal: string | null;
  anonymous: boolean;
  anonymousSubject: boolean;
}

function structured<T>(result: unknown): T {
  return (result as { structuredContent: T }).structuredContent;
}

describe('In-process clients behave like an HTTP client (#1705)', () => {
  let httpServer: TestServer;
  let overHttp: McpTestClient;

  beforeAll(async () => {
    httpServer = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-direct/src/caller-server.ts',
      project: 'demo-e2e-direct',
      startupTimeout: 60000,
    });
    overHttp = await McpTestClient.create({ baseUrl: httpServer.info.baseUrl }).buildAndConnect();
  }, 90000);

  afterAll(async () => {
    await overHttp?.disconnect();
    await httpServer?.stop();
  });

  async function httpCaller(): Promise<CallerShape> {
    const result = await overHttp.tools.call('describe_caller', {});
    return structured<CallerShape>(result.raw);
  }

  it('an HTTP request without a token runs as an anonymous caller', async () => {
    expect(await httpCaller()).toMatchObject({ principal: 'anonymous', anonymous: true, anonymousSubject: true });
  });

  it('create() and createDirect() without authContext give the same authInfo keys and an anonymous caller', async () => {
    const expected = await httpCaller();
    const created = await create(callerCreateConfig);
    const direct = await FrontMcpInstance.createDirect(callerConfig);
    try {
      expect(structured(await created.callTool('describe_caller', {}))).toEqual(expected);
      expect(structured(await direct.callTool('describe_caller', {}))).toEqual(expected);
    } finally {
      await created.dispose();
      await direct.dispose();
    }
  });

  it('connect() without a token gives the same authInfo keys and an anonymous caller', async () => {
    const expected = await httpCaller();
    const client = await connect(callerConfig);
    try {
      expect(structured(await client.callTool('describe_caller', {}))).toEqual(expected);
    } finally {
      await client.close();
    }
  });

  it('a named caller is not anonymous, with the same keys', async () => {
    const expected = await httpCaller();
    const server = await create(callerCreateConfig);
    try {
      const named = structured<CallerShape>(
        await server.callTool('describe_caller', {}, { authContext: { user: { sub: 'service' } } }),
      );
      expect(named).toEqual({ ...expected, principal: 'person', anonymous: false, anonymousSubject: false });
    } finally {
      await server.dispose();
    }
  });

  describe('DirectMcpServer.callTool()', () => {
    let server: DirectMcpServer;

    beforeAll(async () => {
      server = await create(callerCreateConfig);
    });

    afterAll(async () => {
      await server.dispose();
    });

    it('answers a tool error with the isError result an MCP client gets', async () => {
      const httpResult = (await overHttp.tools.call('find_city', {})).raw;
      const directResult = await server.callTool('find_city', {});

      expect(directResult).toMatchObject({ isError: true, _meta: { code: 'CITY_NOT_FOUND' } });
      expect(directResult.content).toEqual(httpResult.content);
      expect(directResult._meta?.['code']).toBe(httpResult._meta?.['code']);
    });

    it('still rejects an unknown tool with -32602', async () => {
      await expect(server.callTool('no_such_tool', {})).rejects.toMatchObject({
        code: -32602,
        data: { code: 'TOOL_NOT_FOUND' },
      });
    });
  });

  describe('the LLM adapters', () => {
    it('OpenAI and LangChain return the text the tool sent, a JSON object included', async () => {
      for (const connectAs of [connectOpenAI, connectLangChain]) {
        const client = await connectAs(callerConfig);
        try {
          await expect(client.callTool('weather.today', {})).resolves.toBe('{"text":"Sunny"}');
        } finally {
          await client.close();
        }
      }
    });

    it('the Vercel AI SDK client returns one JSON value', async () => {
      const client = await connectVercelAI(callerConfig);
      try {
        await expect(client.callTool('weather.today', {})).resolves.toEqual({ text: 'Sunny' });
      } finally {
        await client.close();
      }
    });

    it('lists a namespaced tool under a name the model takes, and calls it by that name', async () => {
      const client = await connectOpenAI(callerConfig);
      try {
        const names = ((await client.listTools()) as OpenAITool[]).map((tool) => tool.function.name);

        expect(names).toContain('weather_today');
        expect(names.every((name) => /^[\w-]{1,64}$/.test(name))).toBe(true);
        await expect(client.callTool('weather_today', {})).resolves.toBe('{"text":"Sunny"}');
      } finally {
        await client.close();
      }
    });
  });
});
