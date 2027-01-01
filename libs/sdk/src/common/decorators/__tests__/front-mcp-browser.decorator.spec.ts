/**
 * @FrontMcp decorator in a browser or web worker: a page can't listen, so importing a decorated server module there
 * must not start an HTTP server. Up to 1.13 it called bootstrap(), which failed with "ExpressHostAdapter is not
 * available in browser environments" and logged "[FrontMCP] server failed to start".
 */
import 'reflect-metadata';

import { getRuntimeContext, type RuntimeContext } from '@frontmcp/utils';

import { FrontMcp } from '../front-mcp.decorator';

const bootstrapMock = jest.fn().mockResolvedValue(undefined);
const otherEntryPoint = jest.fn().mockResolvedValue(undefined);

jest.mock('../../../front-mcp/front-mcp', () => ({
  get FrontMcpInstance() {
    return {
      bootstrap: bootstrapMock,
      runStdio: otherEntryPoint,
      createHandler: otherEntryPoint,
      createFetchHandler: otherEntryPoint,
    };
  },
}));
jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  return { ...actual, getRuntimeContext: jest.fn(actual.getRuntimeContext) };
});

const runtimeContext = getRuntimeContext as jest.MockedFunction<typeof getRuntimeContext>;
const realRuntimeContext = jest.requireActual('@frontmcp/utils').getRuntimeContext as () => RuntimeContext;
const config = { info: { name: 'browser-dec-test', version: '1.0.0' }, apps: [] };
const serverLoaded = () => new Promise((resolve) => setImmediate(resolve));

describe('FrontMcp decorator in a browser', () => {
  afterEach(() => {
    jest.clearAllMocks();
    runtimeContext.mockImplementation(realRuntimeContext);
  });

  it('does not start an HTTP server in a page or web worker', async () => {
    runtimeContext.mockImplementation(() => ({ ...realRuntimeContext(), runtime: 'browser' }));
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    @FrontMcp(config as never)
    class PageServer {}
    void PageServer;
    await serverLoaded();

    expect(bootstrapMock).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  // Vercel's edge runtime gets the browser build and shares its variables with the project's Node functions
  it.each(['FRONTMCP_SERVERLESS', 'FRONTMCP_STDIO'])('starts nothing with %s set on an edge runtime', async (flag) => {
    runtimeContext.mockImplementation(() => ({ ...realRuntimeContext(), runtime: 'browser' }));
    const saved = process.env[flag];
    process.env[flag] = '1';
    try {
      @FrontMcp(config as never)
      class EdgeServer {}
      void EdgeServer;
      await serverLoaded();
    } finally {
      if (saved === undefined) delete process.env[flag];
      else process.env[flag] = saved;
    }

    expect(otherEntryPoint).not.toHaveBeenCalled();
    expect(bootstrapMock).not.toHaveBeenCalled();
  });

  it('still starts the HTTP server on Node', async () => {
    @FrontMcp(config as never)
    class NodeServer {}
    void NodeServer;
    await serverLoaded();

    expect(bootstrapMock).toHaveBeenCalledTimes(1);
  });
});
