/**
 * Whose request a tool runs in that an event calls late, for the event of an in-process client that signs nobody in: the
 * client's. On Node's AsyncLocalStorage and on the browser async context.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { waitFor } from '../../__test-utils__/helpers/async.helpers';
import { RawSessionClient } from '../../__test-utils__/helpers/raw-session-client';
import { App, event, LogLevel, Tool, ToolContext } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { createInMemoryServer } from '../in-memory-server';

/** Calls that wait until somebody opens the desk, and the requests they ran in. */
const waiting: Array<() => Promise<void>> = [];
const seenLate: unknown[] = [];

const openNow = () => Promise.all(waiting.splice(0).map((late) => late()));

@Tool({ name: 'whose_request', inputSchema: {} })
class WhoseRequestTool extends ToolContext {
  async execute() {
    const { user } = this.context.authInfo;
    return {
      sub: user && !this.auth.isAnonymous ? user.sub : 'nobody',
      token: this.context.authInfo.token || 'none',
      sessionId: this.context.sessionId,
    };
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
  describe(`a late callTool() of an event of an in-process client that signs nobody in (${runtime})`, () => {
    let instance: FrontMcpInstance;
    let client: RawSessionClient;
    let close: () => Promise<void>;

    beforeAll(async () => {
      instance = await FrontMcpInstance.createForGraph({
        info: { name: 'desk', version: '1.0.0' },
        apps: [DeskApp],
        logging: { level: LogLevel.Off },
      });
    });

    beforeEach(async () => {
      seenLate.length = 0;
      const page = await createInMemoryServer(instance.getScopes()[0] as Scope, { sessionId: 'page' });
      close = page.close;
      client = new RawSessionClient(page.clientTransport);
      await client.initialize();
      void client.request('events/stream', { name: 'desk.opened' });
      await waitFor(() => waiting.length > 0, { interval: 2 });
    });

    afterEach(() => close());

    afterAll(() => instance.shutdown());

    const ofPage = { sub: 'nobody', token: 'none', sessionId: 'page' };

    it("runs in the client's session when no request runs", async () => {
      await openNow();

      expect(seenLate).toEqual([ofPage]);
    });

    it('runs in the request of the client itself when that awaits it', async () => {
      await client.request('tools/call', { name: 'open_desk', arguments: {} });

      expect(seenLate).toEqual([ofPage]);
    });
  });
}
