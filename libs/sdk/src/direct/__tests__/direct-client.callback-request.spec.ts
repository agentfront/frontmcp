/**
 * The callbacks of a `connect()` client: each is called once for each message, in the request of the client's own call
 * when the client is made outside a request, or in work every caller shares.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { runSharedWork } from '@frontmcp/utils';

import { App, LogLevel, Resource, ResourceContext, Tool, ToolContext } from '../../common';
import { FrontMcpContextStorage } from '../../context';
import { getRunningTool } from '../../context/running-tool';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type DirectClient } from '../client.types';
import { type DirectMcpServer } from '../direct.types';

const DRAFT_URI = 'desk://draft';
const storage = new FrontMcpContextStorage();

const whatRuns = () => ({ caller: storage.getStore()?.authInfo.user?.sub, tool: getRunningTool()?.name });

/** What each callback saw, in order. */
const seen: Array<{ callback: string; caller?: string; tool?: string }> = [];
const note = (callback: string) => void seen.push({ callback, ...whatRuns() });

let server: DirectMcpServer;
/** What `use_client` does with its client. */
let use: (client: DirectClient) => Promise<void>;

@Resource({ name: 'draft', uri: DRAFT_URI, mimeType: 'text/plain' })
class DraftResource extends ResourceContext {
  async execute(uri: string) {
    return { contents: [{ uri, text: 'draft' }] };
  }
}

/** Sends its client one message of each kind that a callback takes. */
@Tool({ name: 'report', inputSchema: {} })
class ReportTool extends ToolContext {
  async execute() {
    await this.progress(1, 2);
    this.scope.notifications.notifyResourceUpdated(DRAFT_URI);
    const { status } = await this.elicit('Go on?', z.object({}));
    return { status };
  }
}

/** Calls the server through a client of its own, as the caller `service`. */
@Tool({ name: 'use_client', inputSchema: {} })
class UseClientTool extends ToolContext {
  async execute() {
    const client = await server.connect({
      session: { user: { sub: 'service' } },
      onElicitation: async () => {
        note('onElicitation option');
        return { action: 'accept', content: {} };
      },
    });
    await use(client);
    await client.close();
    return {};
  }
}

@App({ id: 'desk', name: 'Desk', tools: [UseClientTool, ReportTool], resources: [DraftResource] })
class DeskApp {}

describe('a callback given to a connect() client', () => {
  const useClient = () => server.callTool('use_client', {}, { authContext: { user: { sub: 'reader' } } });

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'callbacks', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
      elicitation: { enabled: true },
    });
  });

  afterAll(() => server.dispose());

  beforeEach(() => {
    seen.length = 0;
  });

  it('is called for the messages of its kind', async () => {
    let report: unknown;
    use = async (client) => {
      await client.subscribeResource(DRAFT_URI);
      client.onResourceUpdated(() => note('onResourceUpdated'));
      client.onNotification(({ method }) => note(`onNotification ${method}`));
      report = await client.callTool('report', {}, { onProgress: () => note('onProgress') });
    };

    await useClient();

    expect(report).toMatchObject({ structuredContent: { status: 'accept' } });
    expect(seen.map(({ callback }) => callback)).toEqual(
      expect.arrayContaining([
        'onProgress',
        'onResourceUpdated',
        'onNotification notifications/resources/updated',
        'onElicitation option',
      ]),
    );
  });

  it("runs in the request of the client's own call when it is given outside a request, or in work every caller shares", async () => {
    const report = async () => {
      const client = await server.connect({
        session: { user: { sub: 'service' } },
        onElicitation: async () => ({ action: 'accept', content: {} }),
      });
      await client.callTool('report', {}, { onProgress: () => note('onProgress') });
      await client.close();
    };
    const request = { sessionId: 'reader-session', scopeId: 'desk', platformEnv: { REGION: 'eu' } };

    await report();
    await storage.run(request, () => runSharedWork(report));

    const inTheCall = { callback: 'onProgress', caller: 'service', tool: 'report' };
    expect(seen).toEqual([inTheCall, inTheCall]);
  });

  it('is called once for each message, and no more once it is taken back', async () => {
    use = async (client) => {
      await client.subscribeResource(DRAFT_URI);
      const listener = () => note('onResourceUpdated');
      client.onResourceUpdated(listener);
      const stop = client.onResourceUpdated(listener);
      await client.callTool('report', {});
      stop();
      await client.callTool('report', {});
    };

    await useClient();

    expect(seen.filter(({ callback }) => callback === 'onResourceUpdated')).toHaveLength(1);
  });
});
