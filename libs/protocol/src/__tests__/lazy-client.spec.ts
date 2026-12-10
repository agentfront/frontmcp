const CLIENT_EXPORTS = [
  'Client',
  'StreamableHTTPClientTransport',
  'SSEClientTransport',
  'StdioClientTransport',
] as const;
// The compat Client, which loads `@modelcontextprotocol/client`
const MCP_CLIENT_MODULE = '../compat-client';

describe('lazy-client', () => {
  afterEach(() => {
    jest.dontMock(MCP_CLIENT_MODULE);
    jest.resetModules();
  });

  it('loads the MCP SDK client the first time Client is read', () => {
    const loadClientModule = jest.fn(() => ({ Client: class Client {} }));
    jest.doMock(MCP_CLIENT_MODULE, loadClientModule);

    jest.isolateModules(() => {
      const lazyClient = require('../lazy-client');
      expect(loadClientModule).not.toHaveBeenCalled();

      expect(lazyClient.Client.name).toBe('Client');
      expect(loadClientModule).toHaveBeenCalledTimes(1);
    });
  });

  it('names the package to install when @modelcontextprotocol/client is missing', () => {
    const missing = Object.assign(new Error("Cannot find module '@modelcontextprotocol/client'"), {
      code: 'MODULE_NOT_FOUND',
    });
    jest.doMock(MCP_CLIENT_MODULE, () => {
      throw missing;
    });

    jest.isolateModules(() => {
      const lazyClient = require('../lazy-client');
      let thrown: unknown;
      try {
        void lazyClient.Client;
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe(
        'The MCP client needs the @modelcontextprotocol/client package: install it with npm i @modelcontextprotocol/client',
      );
      expect((thrown as Error).cause).toBe(missing);
    });
  });

  it('names the package when a resolve hook reports it missing as an ES module would', () => {
    jest.doMock(MCP_CLIENT_MODULE, () => {
      throw Object.assign(new Error("Cannot find package '@modelcontextprotocol/client' imported from x.js"), {
        code: 'ERR_MODULE_NOT_FOUND',
      });
    });

    jest.isolateModules(() => {
      const lazyClient = require('../lazy-client');
      expect(() => lazyClient.Client).toThrow('install it with npm i @modelcontextprotocol/client');
    });
  });

  it('rethrows a failure that is not the missing client package', () => {
    const otherMissing = Object.assign(new Error("Cannot find module 'eventsource'"), { code: 'MODULE_NOT_FOUND' });
    jest.doMock(MCP_CLIENT_MODULE, () => {
      throw otherMissing;
    });

    jest.isolateModules(() => {
      const lazyClient = require('../lazy-client');
      expect(() => lazyClient.StreamableHTTPClientTransport).toThrow(otherMissing);
    });
  });

  it('exports the classes the eager client module exports', () => {
    const lazyClient = require('../lazy-client');
    const eagerClient = require('../client');

    expect(Object.keys(lazyClient).sort()).toEqual([...CLIENT_EXPORTS].sort());
    for (const name of CLIENT_EXPORTS) {
      expect(lazyClient[name]).toBe(eagerClient[name]);
    }
    expect(typeof lazyClient.Client.prototype.connect).toBe('function');
  });
});
