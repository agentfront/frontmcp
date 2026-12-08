import { McpTestClient } from '../mcp-test-client';

const BASE_URL = 'http://localhost:3005';

describe('McpTestClient files helpers', () => {
  afterEach(() => jest.restoreAllMocks());

  it('gives a file without an id one that no other file of the call uses', async () => {
    const client = McpTestClient.create({ baseUrl: BASE_URL, publicMode: true }).build();
    const call = jest
      .spyOn(client.tools, 'call')
      .mockResolvedValue({ raw: { content: [] } } as unknown as Awaited<ReturnType<typeof client.tools.call>>);

    await client.tools.callWithFiles(
      'bundle',
      {},
      {
        files: [
          { id: 'file-2', data: 'a', inline: true },
          { data: 'b', inline: true },
          { data: 'c', inline: true },
        ],
      },
    );

    const ids = (call.mock.calls[0][1] as { files: Array<{ id: string }> }).files.map((file) => file.id);
    expect(ids).toEqual(['file-2', 'file-1', 'file-3']);
  });

  it('resolves a path target under the MCP address with the client queryParams', async () => {
    const client = McpTestClient.create({ baseUrl: BASE_URL, publicMode: true, entryPath: '/mcp' })
      .withQueryParams({ mode: 'x' })
      .build();
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));

    await client.files.download({ mimeType: 'text/plain', size: 2, path: '/files/d/t', credentials: 'omit' });

    expect(fetchSpy).toHaveBeenCalledWith('http://localhost:3005/mcp/files/d/t?mode=x', expect.anything());
  });

  it('sends no file request to an origin outside fileTargetOrigins', async () => {
    const client = new McpTestClient({ baseUrl: BASE_URL, publicMode: true, fileTargetOrigins: [] });
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(
      client.files.download({ mimeType: 'a/b', size: 1, url: 'https://elsewhere.example/d', credentials: 'omit' }),
    ).rejects.toThrow('not in fileTargetOrigins');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
