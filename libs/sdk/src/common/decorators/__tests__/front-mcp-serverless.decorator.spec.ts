import 'reflect-metadata';

import { getServerlessConfig } from '../../../front-mcp/serverless-handler';
import { FrontMcp } from '../front-mcp.decorator';

const createFetchHandlerMock = jest.fn().mockResolvedValue(() => undefined);
const createHandlerMock = jest.fn().mockResolvedValue(() => undefined);
const bootstrapMock = jest.fn().mockResolvedValue(undefined);

jest.mock('../../../front-mcp/front-mcp', () => ({
  FrontMcpInstance: {
    createFetchHandler: createFetchHandlerMock,
    createHandler: createHandlerMock,
    bootstrap: bootstrapMock,
  },
}));

const FLAGS = ['FRONTMCP_SERVERLESS', 'FRONTMCP_WORKER'];

describe('FrontMcp decorator in serverless mode', () => {
  const saved: Record<string, string | undefined> = {};
  const serverLoaded = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    for (const flag of FLAGS) saved[flag] = process.env[flag];
  });

  afterEach(() => {
    for (const flag of FLAGS) {
      if (saved[flag] === undefined) delete process.env[flag];
      else process.env[flag] = saved[flag];
    }
  });

  it('records no config for a server that is not serverless', async () => {
    for (const flag of FLAGS) delete process.env[flag];

    @FrontMcp({ info: { name: 'node-server', version: '1.0.0' }, apps: [] })
    class NodeServer {}
    void NodeServer;
    await serverLoaded();

    expect(getServerlessConfig()).toBeUndefined();
  });

  it('records the config a worker entry builds its handler and Durable Object from', async () => {
    process.env['FRONTMCP_SERVERLESS'] = '1';
    process.env['FRONTMCP_WORKER'] = '1';

    @FrontMcp({ info: { name: 'worker-server', version: '1.0.0' }, apps: [] })
    class WorkerServer {}
    void WorkerServer;
    await serverLoaded();

    expect(getServerlessConfig()).toMatchObject({ info: { name: 'worker-server', version: '1.0.0' } });
    expect(createFetchHandlerMock).toHaveBeenCalledWith(getServerlessConfig());
  });
});
