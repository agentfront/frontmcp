/**
 * E2E tests for `NotificationService.listRoots()` over Streamable HTTP: the server asks `roots/list` on the stream of
 * the call that needs them, and the client answers with a POST of its own.
 */
import { ListRootsRequestSchema } from '@frontmcp/protocol';
import { Client, StreamableHTTPClientTransport } from '@frontmcp/protocol/client';
import { expect, TestServer } from '@frontmcp/testing';

const FIRST = 'file:///workspace/first';
const SECOND = 'file:///workspace/second';

describe('the roots of a client over Streamable HTTP', () => {
  let server: TestServer;
  const clients: Client[] = [];

  beforeAll(async () => {
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-notifications/src/main.ts',
      project: 'demo-e2e-notifications',
    });
  });

  afterAll(async () => {
    for (const client of clients) await client.close();
    await server?.stop();
  });

  /** A client that declares `roots`. */
  async function connect(answer: () => Promise<string[]>, request = fetch): Promise<Client> {
    const client = new Client({ name: 'editor', version: '1.0.0' }, { capabilities: { roots: { listChanged: true } } });
    client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: (await answer()).map((uri) => ({ uri })) }));
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.info.port}/`), { fetch: request }),
    );
    return client;
  }

  const readRoots = async (client: Client) => client.callTool({ name: 'read-client-roots', arguments: {} });

  it('reach the tool a client calls, each client its own, and again once they changed', async () => {
    let folders = [FIRST];
    const editor = await connect(async () => folders);
    const other = await connect(async () => [FIRST, SECOND]);

    expect((await readRoots(editor)).structuredContent).toEqual({ uris: [FIRST] });
    expect((await readRoots(other)).structuredContent).toEqual({ uris: [FIRST, SECOND] });

    folders = [SECOND];
    await editor.sendRootsListChanged();
    expect((await readRoots(editor)).structuredContent).toEqual({ uris: [SECOND] });
  });

  it('reach the tool of a client that opens no stream with GET', async () => {
    const methods: Array<string | undefined> = [];
    const postsOnly = await connect(
      async () => [SECOND],
      async (input, init) => {
        methods.push(init?.method);
        return init?.method === 'GET' ? new Response(null, { status: 405 }) : fetch(input, init);
      },
    );

    expect((await readRoots(postsOnly)).structuredContent).toEqual({ uris: [SECOND] });
    expect(methods).toContain('POST');
  });

  it('do not keep a call open past its timeout when the client does not answer', async () => {
    const silent = await connect(() => new Promise<string[]>(() => undefined));

    const result = await readRoots(silent);

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/timed out|timeout/i);
    expect((await silent.listTools()).tools.length).toBeGreaterThan(0);
  });
});
