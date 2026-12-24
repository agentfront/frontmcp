/**
 * The request the page's tools are listed in, and called in by its agent, on Node's AsyncLocalStorage and on the browser
 * async context: one of the page's caller.
 */
import 'reflect-metadata';

import {
  create,
  FrontMcpContextStorage,
  ListToolsHook,
  LogLevel,
  Plugin,
  Tool,
  ToolContext,
  type DirectMcpServer,
} from '@frontmcp/sdk';

import WebMcpPlugin from '../webmcp.plugin';
import { FakeModelContext, settle } from './helpers/fake-model-context';

const storage = new FrontMcpContextStorage();

/** Whose request each part of listing the page's tools ran in, in order. */
const seen: Array<{ step: string; caller?: string }> = [];
const note = (step: string) => void seen.push({ step, caller: storage.getStore()?.authInfo.user?.sub });

@Plugin({ name: 'list-recorder' })
class ListRecorderPlugin {
  @ListToolsHook.Will('findTools')
  record() {
    note('list');
  }
}

let server: DirectMcpServer;
let modelContext: FakeModelContext;

@Tool({ name: 'look', description: 'Looks around the shop', inputSchema: {} })
class LookTool extends ToolContext {
  async execute() {
    note('look');
    return { seenBy: this.auth.user.sub };
  }
}

export function describeWebMcpRequests(runtime: string): void {
  describe(`the request the page's tools are listed and called in (${runtime})`, () => {
    beforeEach(async () => {
      modelContext = new FakeModelContext();
      server = await create({
        info: { name: 'shop', version: '1.0.0' },
        tools: [LookTool],
        plugins: [
          ListRecorderPlugin,
          WebMcpPlugin.init({
            modelContext,
            authContext: () => ({ user: { sub: 'visitor' } }),
          }),
        ],
        logging: { level: LogLevel.Off },
      });
      await settle();
      seen.length = 0;
    });

    afterEach(() => server.dispose());

    it("is the page's own when the page adds a tool", async () => {
      await server.registerTool({ name: 'sale', execute: () => ({ content: [] }) });
      await settle();

      expect(modelContext.names()).toEqual(['look', 'sale']);
      expect(seen).toEqual([{ step: 'list', caller: 'visitor' }]);
    });

    it("is the page's own when its agent calls a tool", async () => {
      expect(await modelContext.execute('look')).toEqual({ seenBy: 'visitor' });

      expect(seen).toEqual([{ step: 'look', caller: 'visitor' }]);
    });
  });
}
