import * as client from '@frontmcp/protocol/client';

describe('#protocol-client', () => {
  it.each([
    ['the static variant', '../protocol-client'],
    ['the import variant', '../import-protocol-client'],
  ])('%s loads the MCP client and its transports from @frontmcp/protocol/client', async (_variant, path) => {
    const { loadProtocolClient } = await import(path);
    const loaded = await loadProtocolClient();

    expect(loaded.Client).toBe(client.Client);
    expect(loaded.StreamableHTTPClientTransport).toBe(client.StreamableHTTPClientTransport);
    expect(loaded.SSEClientTransport).toBe(client.SSEClientTransport);
  });
});

describe('#protocol-client without @modelcontextprotocol/client', () => {
  const missingClient = (): Error =>
    Object.assign(new Error("Cannot find module '@modelcontextprotocol/client'"), { code: 'MODULE_NOT_FOUND' });

  afterEach(() => {
    jest.dontMock('@frontmcp/protocol/client');
    jest.resetModules();
  });

  it('the import variant names the package to install', async () => {
    jest.doMock('@frontmcp/protocol/client', () => {
      throw missingClient();
    });
    const { loadProtocolClient } = await import('../import-protocol-client');
    const { MissingPackageError } = await import('../../errors/sdk.errors');

    const loading = loadProtocolClient();
    await expect(loading).rejects.toBeInstanceOf(MissingPackageError);
    await expect(loading).rejects.toThrow(
      'The MCP client (connect() and remote apps) needs the @modelcontextprotocol/client package: install it with npm i @modelcontextprotocol/client',
    );
  });

  it('the static variant fails when it loads, with the error reading Client gives', async () => {
    const named = new Error('The MCP client needs the @modelcontextprotocol/client package');
    jest.doMock('@frontmcp/protocol/client', () => ({
      get Client() {
        throw named;
      },
    }));
    const { loadProtocolClient } = await import('../protocol-client');

    await expect(loadProtocolClient()).rejects.toBe(named);
  });
});
