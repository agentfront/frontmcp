/**
 * An adapter's `init({ name })` name is unique per server, not per process: a second server (a test, a hot reload)
 * may build an adapter of the same class and name, and one server with two of them still fails to start.
 */
import 'reflect-metadata';

import {
  Adapter,
  App,
  DynamicAdapter,
  LogLevel,
  Tool,
  ToolContext,
  type AdapterType,
  type FrontMcpAdapterResponse,
} from '../../common';
import { DynamicAdapterNameError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

interface PingOptions {
  name: string;
}

@Adapter({ name: 'ping-api', description: 'One tool from a fake API' })
class PingAdapter extends DynamicAdapter<PingOptions> {
  options: PingOptions;

  constructor(options: PingOptions) {
    super();
    this.options = options;
  }

  async fetch(): Promise<FrontMcpAdapterResponse> {
    @Tool({ name: `ping_${this.options.name}`, inputSchema: {} })
    class PingTool extends ToolContext {
      async execute() {
        return 'pong';
      }
    }
    return { tools: [PingTool] };
  }
}

@App({ id: 'desk', name: 'Desk' })
class DeskApp {}

function serverWith(adapters: AdapterType[]) {
  return FrontMcpInstance.createDirect({
    info: { name: 'adapter-names', version: '1.0.0' },
    apps: [DeskApp],
    adapters: adapters as never,
    logging: { level: LogLevel.Off },
  });
}

describe('adapter names per server', () => {
  it('builds a second server with an adapter of the same class and name', async () => {
    const first = await serverWith([PingAdapter.init({ name: 'same' })]);
    try {
      const second = await serverWith([PingAdapter.init({ name: 'same' })]);
      try {
        expect((await second.listTools()).tools.map((tool) => tool.name)).toEqual(['ping_same']);
      } finally {
        await second.dispose();
      }
    } finally {
      await first.dispose();
    }
  });

  it('refuses two adapters of the same class and name in one server', async () => {
    const failure = serverWith([PingAdapter.init({ name: 'twice' }), PingAdapter.init({ name: 'twice' })]);

    await expect(failure).rejects.toThrow(DynamicAdapterNameError);
    await expect(failure).rejects.toThrow("Duplicate adapter name 'twice' for PingAdapter");
  });

  it('builds one adapter from the same init() record listed twice, as before', async () => {
    const record = PingAdapter.init({ name: 'listed-twice' });
    const server = await serverWith([record, record]);
    try {
      expect((await server.listTools()).tools.map((tool) => tool.name)).toEqual(['ping_listed-twice']);
    } finally {
      await server.dispose();
    }
  });
});
