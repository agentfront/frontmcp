/**
 * A call that loads a lazy app goes on in its caller's request, and so does a request that runs while a server starts
 * and loads the app. On Node's AsyncLocalStorage and on the browser async context.
 */
import 'reflect-metadata';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpContextStorage } from '../../context';
import { getRunningTool } from '../../context/running-tool';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { buildManifest } from '../../manifest/build-manifest';
import { type ServerManifest } from '../../manifest/server-manifest.schema';
import { lazyServer } from './lazy-app.fixtures';

const storage = new FrontMcpContextStorage();

/** Something one side of a test waits for until the other gives it. */
function signal(): { given: Promise<void>; give: () => void } {
  let give: () => void = () => undefined;
  const given = new Promise<void>((resolve) => (give = resolve));
  return { given, give };
}

const whatRuns = () => ({
  caller: storage.getStore()?.authInfo.user?.sub ?? 'nobody',
  tool: getRunningTool()?.name,
});

@Tool({ name: 'charge', description: 'Charge a customer', inputSchema: {} })
class ChargeTool extends ToolContext {
  async execute() {
    return { chargedBy: this.auth.user.sub, region: this.workerEnv?.['REGION'] };
  }
}

@App({ id: 'billing', name: 'Billing', tools: [ChargeTool] })
class BillingApp {}

/** What the `meanwhile` tool waits for in the middle of its work. */
let meanwhile: () => Promise<void>;

@Tool({ name: 'meanwhile', inputSchema: {} })
class MeanwhileTool extends ToolContext {
  async execute() {
    const before = whatRuns();
    await meanwhile();
    return { before, after: whatRuns() };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [MeanwhileTool] })
class DeskApp {}

export function describeLazyAppRequest(runtime: string): void {
  describe(`a request that loads a lazy app (${runtime})`, () => {
    let manifest: ServerManifest;
    let server: DirectMcpServer | undefined;

    beforeAll(async () => {
      manifest = await buildManifest(lazyServer(async () => ({ BillingApp })));
    });

    afterEach(async () => {
      await server?.dispose();
      server = undefined;
    });

    const chargeFrom = (from: DirectMcpServer, sub: string) =>
      from.callTool('charge', {}, { authContext: { user: { sub } }, workerEnv: { REGION: 'eu' } });

    it('goes on for its own caller, and the app is imported once', async () => {
      const load = jest.fn(async () => ({ BillingApp }));
      const lazyApps = await FrontMcpInstance.createDirect(lazyServer(load, { manifest }) as FrontMcpConfigInput);
      server = lazyApps;

      const results = await Promise.all(['reader', 'publisher'].map((sub) => chargeFrom(lazyApps, sub)));

      expect(results.map(({ structuredContent }) => structuredContent)).toEqual([
        { chargedBy: 'reader', region: 'eu' },
        { chargedBy: 'publisher', region: 'eu' },
      ]);
      expect(load).toHaveBeenCalledTimes(1);
    });

    it('goes on when it is one of another server that runs while a server starts and imports the app', async () => {
      const desk = await FrontMcpInstance.createDirect({
        info: { name: 'desk', version: '1.0.0' },
        apps: [DeskApp],
        logging: { level: LogLevel.Off },
      });
      const toolRuns = signal();
      const importRuns = signal();
      meanwhile = async () => {
        toolRuns.give();
        await importRuns.given;
      };

      const call = desk.callTool('meanwhile', {}, { authContext: { user: { sub: 'reader' } } });
      await toolRuns.given;
      // Without a manifest the app is imported at startup
      const starting = FrontMcpInstance.createDirect(
        lazyServer(async () => {
          importRuns.give();
          // Long enough for the request to end first
          await new Promise((resolve) => setTimeout(resolve, 50));
          return { BillingApp };
        }),
      );
      const { structuredContent } = await call;
      server = await starting;
      await desk.dispose();

      const reader = { caller: 'reader', tool: 'meanwhile' };
      expect(structuredContent).toEqual({ before: reader, after: reader });
      expect((await chargeFrom(server, 'reader')).structuredContent).toMatchObject({ chargedBy: 'reader' });
    });
  });
}
