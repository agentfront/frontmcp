/**
 * The request a message of a service connection is handled in, on Node's AsyncLocalStorage and on the browser async
 * context: a new one for each message, with a trace of its own, which names nobody.
 */
import 'reflect-metadata';

import { waitFor } from '../../__test-utils__/helpers/async.helpers';
import {
  RequestCounter,
  seenRequest,
  SeenRequestTool,
  type SeenRequest,
} from '../../__test-utils__/helpers/callers.helpers';
import { App, Channel, ChannelContext, LogLevel, type ChannelNotification } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

/** The service sends a message over the connection. */
let receive: (text: string) => void;

/** `this.auth` of the channel, and the request a tool of the channel runs in, for each message. */
const handled: Array<{ caller: string; tool: SeenRequest }> = [];

@Channel({ name: 'chat', source: { type: 'service', service: 'chat' } })
class ChatChannel extends ChannelContext {
  override async onConnect(): Promise<void> {
    receive = (text) => this.pushIncoming(text);
  }

  async onEvent(payload: unknown): Promise<ChannelNotification> {
    const caller = this.auth.isAnonymous ? 'nobody' : this.auth.user.sub;
    handled.push({ caller, tool: await seenRequest(this) });
    return { content: String(payload) };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [SeenRequestTool], providers: [RequestCounter], channels: [ChatChannel] })
class DeskApp {}

export function describeServiceMessageRequests(runtime: string): void {
  describe(`the request a message of a service connection is handled in (${runtime})`, () => {
    let server: DirectMcpServer;

    beforeEach(async () => {
      handled.length = 0;
      server = await FrontMcpInstance.createDirect({
        info: { name: 'service-messages', version: '1.0.0' },
        apps: [DeskApp],
        logging: { level: LogLevel.Off },
        channels: { enabled: true },
      });
    });

    afterEach(() => server.dispose());

    it('names nobody', async () => {
      receive('hello');
      await waitFor(() => handled.length === 1, { interval: 2 });

      expect([handled[0].caller, handled[0].tool.caller]).toEqual(['nobody', 'nobody']);
    });

    it('is another one for each message, with a trace of its own', async () => {
      receive('hello');
      receive('are you there?');
      await waitFor(() => handled.length === 2, { interval: 2 });

      const [first, second] = handled.map(({ tool }) => tool);
      expect(second.requestId).not.toBe(first.requestId);
      expect(second.traceId).not.toBe(first.traceId);
    });
  });
}
