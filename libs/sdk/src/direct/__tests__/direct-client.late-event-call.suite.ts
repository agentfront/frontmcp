/**
 * Whose request a tool runs in that an event calls late, for the event of a `connect()` client that signs nobody in: the
 * client's. On Node's AsyncLocalStorage and on the browser async context.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { waitFor } from '../../__test-utils__/helpers/async.helpers';
import { App, event, LogLevel, Tool, ToolContext } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type DirectClient } from '../client.types';
import { type DirectMcpServer } from '../direct.types';

/** Calls that wait until somebody opens the desk, and the requests they ran in. */
const waiting: Array<() => Promise<void>> = [];
const seenLate: unknown[] = [];

const openNow = () => Promise.all(waiting.splice(0).map((late) => late()));

@Tool({ name: 'whose_request', inputSchema: {} })
class WhoseRequestTool extends ToolContext {
  async execute() {
    const { authInfo, sessionId } = this.context;
    return { sub: authInfo.user?.sub ?? 'nobody', token: authInfo.token ?? 'none', sessionId };
  }
}

@Tool({ name: 'open_desk', inputSchema: {} })
class OpenDeskTool extends ToolContext {
  async execute() {
    await openNow();
    return { open: true };
  }
}

const deskOpened = event({
  name: 'desk.opened',
  payloadSchema: z.object({}),
  async onSubscribe() {
    waiting.push(async () => void seenLate.push((await this.callTool('whose_request', {})).structuredContent));
  },
});

@App({ id: 'desk', name: 'Desk', tools: [WhoseRequestTool, OpenDeskTool], events: [deskOpened] })
class DeskApp {}

export function describeLateEventCall(runtime: string): void {
  describe(`a late callTool() of an event of a connect() client that signs nobody in (${runtime})`, () => {
    let server: DirectMcpServer;
    let client: DirectClient;

    beforeAll(async () => {
      server = await FrontMcpInstance.createDirect({
        info: { name: 'desk', version: '1.0.0' },
        apps: [DeskApp],
        logging: { level: LogLevel.Off },
      });
    });

    beforeEach(async () => {
      seenLate.length = 0;
      client = await server.connect({ session: { id: 'page' } });
      await client.events.subscribe('desk.opened');
      await waitFor(() => waiting.length > 0, { interval: 2 });
    });

    afterEach(() => client.close());

    afterAll(() => server.dispose());

    const ofPage = { sub: 'nobody', token: 'none', sessionId: 'page' };

    it("runs in the client's session when no request runs", async () => {
      await openNow();

      expect(seenLate).toEqual([ofPage]);
    });

    it('runs in the request of the client itself when that awaits it', async () => {
      await client.callTool('open_desk', {});

      expect(seenLate).toEqual([ofPage]);
    });
  });
}
