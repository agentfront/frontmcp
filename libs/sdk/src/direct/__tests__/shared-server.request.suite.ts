/**
 * A call that creates another server, connects to it first or ends it goes on in its caller's request, also beside the
 * build. On Node's AsyncLocalStorage and on the browser async context.
 */
import 'reflect-metadata';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpContextStorage } from '../../context';
import { getRunningTool } from '../../context/running-tool';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { connect, joinInstance } from '../connect';
import { clearCreateCache, create } from '../create';
import { type DirectMcpServer } from '../direct.types';

const storage = new FrontMcpContextStorage();
const whatRuns = () => ({ caller: storage.getStore()?.authInfo.user?.sub, tool: getRunningTool()?.name });

@Tool({ name: 'price', description: 'The price of an item', inputSchema: {} })
class PriceTool extends ToolContext {
  async execute() {
    return { askedBy: this.auth.user.sub };
  }
}

@App({ id: 'prices', name: 'Prices', tools: [PriceTool] })
class PricesApp {}

const PRICES: FrontMcpConfigInput = {
  info: { name: 'prices', version: '1.0.0' },
  apps: [PricesApp],
  logging: { level: LogLevel.Off },
};

const createPrices = () =>
  create({
    info: { name: 'prices', version: '1.0.0' },
    tools: [PriceTool],
    logging: { level: LogLevel.Off },
    cacheKey: 'prices',
  });

/** Ends what the shared server opened. */
const ends: Array<() => Promise<unknown>> = [];

/** Ways to open the shared server, which every later caller then uses. */
const openers = {
  'create()': async () => {
    const server = await createPrices();
    ends.push(() => server.dispose());
  },
  'createDirect()': async () => {
    const server = await FrontMcpInstance.createDirect(PRICES);
    ends.push(() => server.dispose());
  },
  'createRequestListener()': async () => {
    const listener = await FrontMcpInstance.createRequestListener(PRICES);
    ends.push(() => listener.close());
  },
  'connect()': async () => {
    const client = await connect(PRICES);
    ends.push(() => client.close());
  },
  // The build behind connect(), which a tool of a browser build cannot await: its client waits for the tool's turn
  'joinInstance()': async () => {
    const { instancePromise, release } = joinInstance(PRICES);
    ends.push(release);
    await instancePromise;
  },
};

let opener: keyof typeof openers = 'create()';

/** Opens the shared server with `opener`, and works on beside it. */
@Tool({ name: 'open', description: 'Opens the shared server', inputSchema: {} })
class OpenTool extends ToolContext {
  async execute() {
    const beside: unknown[] = [];
    const work = async () => {
      for (let i = 0; i < 3; i++) {
        beside.push(whatRuns());
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    };
    await Promise.all([openers[opener](), work()]);
    beside.push(whatRuns());
    return { beside };
  }
}

async function endAll(): Promise<void> {
  for (const end of ends.splice(0)) await end();
}

/** Ends the shared server. */
@Tool({ name: 'close', description: 'Closes the shared server', inputSchema: {} })
class CloseTool extends ToolContext {
  async execute() {
    await endAll();
    return whatRuns();
  }
}

@App({ id: 'shop', name: 'Shop', tools: [OpenTool, CloseTool] })
class ShopApp {}

export function describeSharedServerRequests(runtime: string, names: Array<keyof typeof openers>): void {
  describe(`a server that a call of another one opens (${runtime})`, () => {
    let shop: DirectMcpServer;

    beforeEach(async () => {
      clearCreateCache();
      shop = await FrontMcpInstance.createDirect({
        info: { name: 'shop', version: '1.0.0' },
        apps: [ShopApp],
        logging: { level: LogLevel.Off },
      });
    });

    afterEach(async () => {
      await endAll();
      await shop.dispose();
    });

    describe.each(names)('with %s', (name) => {
      beforeEach(() => {
        opener = name;
      });

      const callAsAda = (tool: string) => shop.callTool(tool, {}, { authContext: { user: { sub: 'ada' } } });

      it('leaves the call in the request of its caller', async () => {
        const result = await callAsAda('open');

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual({
          beside: Array.from({ length: 4 }, () => ({ caller: 'ada', tool: 'open' })),
        });
      });

      it('leaves a call that ends the server in the request of its caller', async () => {
        await callAsAda('open');

        const result = await callAsAda('close');

        expect(result.structuredContent).toEqual({ caller: 'ada', tool: 'close' });
      });
    });
  });
}
