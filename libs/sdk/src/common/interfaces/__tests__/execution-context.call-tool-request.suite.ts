/**
 * The request `this.callTool()` runs a tool in, on Node's AsyncLocalStorage and on the browser async context: the one
 * `this` belongs to, also when its code runs late, in a timer or in a listener.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  App,
  Channel,
  ChannelContext,
  event,
  FlowHooksOf,
  Plugin,
  Tool,
  ToolContext,
  type ChannelNotification,
} from '../..';
import { waitFor } from '../../../__test-utils__/helpers/async.helpers';
import {
  createTestCallers,
  RequestCounter,
  seenRequest,
  SeenRequestTool,
  type SeenRequest,
  type TestCallers,
} from '../../../__test-utils__/helpers/callers.helpers';
import {
  createTestFetchServer,
  rpc20260728,
  type JsonRpcMessage,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { openRpcStream } from '../../../__test-utils__/helpers/open-rpc-stream.helpers';
import { type OpenSseStream } from '../../../__test-utils__/helpers/open-sse-stream.helpers';
import { type ChannelInstance } from '../../../channel/channel.instance';
import { getRunningTool } from '../../../context/running-tool';
import { type Scope } from '../../../scope/scope.instance';

/** Work that was left for later. */
type LateWork = () => Promise<void>;

/** What waits until somebody opens the desk. */
const waiting = new Set<LateWork>();
/** The requests late calls ran in, in the order they came back. */
const seenLate: SeenRequest[] = [];
/** The running tool as each call of `seen_request` starts. */
const calledFrom: Array<string | undefined> = [];

/** Calls a tool later: `soon`, in a timer, or once somebody `opens` the desk. */
function callLater(context: Pick<ToolContext, 'callTool'>, when: 'soon' | 'opens' = 'opens'): void {
  const work = async () => void seenLate.push(await seenRequest(context));
  if (when === 'soon') setTimeout(() => void work(), 10);
  else waiting.add(work);
}

/** Runs what waits for the desk, for whoever opens it. */
function openNow(): Promise<unknown> {
  const work = [...waiting].map((late) => late());
  waiting.clear();
  return Promise.all(work);
}

/** Asks for the request it runs in through a call of its own, after the one that called it had time to go on. */
@Tool({ name: 'ask_on', inputSchema: {} })
class AskOnTool extends ToolContext {
  async execute() {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return seenRequest(this);
  }
}

async function askOn(context: Pick<ToolContext, 'callTool'>): Promise<void> {
  const { structuredContent } = await context.callTool('ask_on', {});
  seenLate.push(structuredContent as unknown as SeenRequest);
}

/** Answers while the call it made still runs. */
@Tool({ name: 'leave_running', inputSchema: {} })
class LeaveRunningTool extends ToolContext {
  async execute() {
    void askOn(this);
    return { left: true };
  }
}

@Tool({ name: 'call_later', inputSchema: { when: z.enum(['soon', 'opens']) } })
class CallLaterTool extends ToolContext {
  async execute({ when }: { when: 'soon' | 'opens' }) {
    callLater(this, when);
    return seenRequest(this);
  }
}

const deskOpened = event({
  name: 'desk.opened',
  payloadSchema: z.object({}),
  async onSubscribe() {
    waiting.add(() => askOn(this));
  },
});

/** Opens the desk, which runs what waits for it in this request, and says whose request this is. */
@Tool({ name: 'open_desk', inputSchema: {} })
class OpenDeskTool extends ToolContext {
  async execute() {
    await openNow();
    return seenRequest(this);
  }
}

@Channel({ name: 'helpdesk', source: { type: 'manual' }, twoWay: true })
class HelpdeskChannel extends ChannelContext {
  async onEvent(): Promise<ChannelNotification> {
    return { content: '' };
  }

  override async onReply() {
    seenLate.push(await seenRequest(this));
  }
}

const helpdeskOf = (scope: Scope) =>
  scope.channels?.getChannelInstances().find(({ name }) => name === 'helpdesk') as ChannelInstance;

/** Hands the channel a reply, as the `channel-reply` tool does. */
@Tool({ name: 'reply', inputSchema: {} })
class ReplyTool extends ToolContext {
  async execute() {
    await helpdeskOf(this.scope as Scope).handleReply('Thanks');
    return seenRequest(this);
  }
}

const { Will } = FlowHooksOf('tools:call-tool');

@Plugin({ name: 'called-from' })
class CalledFromPlugin {
  @Will('parseInput')
  note({ rawInput }: { rawInput: { request?: { params?: { name?: string } } } }) {
    if (rawInput.request?.params?.name === 'seen_request') calledFrom.push(getRunningTool()?.name);
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [SeenRequestTool, CallLaterTool, LeaveRunningTool, OpenDeskTool, AskOnTool, ReplyTool],
  events: [deskOpened],
  channels: [HelpdeskChannel],
  providers: [RequestCounter],
  plugins: [CalledFromPlugin],
})
class DeskApp {}

export function describeCallToolRequest(runtime: string): void {
  describe(`the request callTool() runs a tool in (${runtime})`, () => {
    let callers: TestCallers;
    let server: TestFetchServer;
    const streams: Array<OpenSseStream<JsonRpcMessage>> = [];

    beforeAll(async () => {
      callers = await createTestCallers(['reader', 'colleague']);
      server = await createTestFetchServer({
        info: { name: 'desk', version: '1.0.0' },
        apps: [DeskApp],
        auth: { ...(callers.auth as object), allowAnonymous: true, publicAccess: { tools: 'all' } } as never,
        channels: { enabled: true },
      });
    });

    beforeEach(() => {
      waiting.clear();
      seenLate.length = 0;
      calledFrom.length = 0;
    });

    afterEach(async () => {
      for (const stream of streams.splice(0)) await stream.close();
    });

    afterAll(() => disposeServers([server]));

    async function send(method: string, params: Record<string, unknown>, caller: string) {
      const headers = callers.headersOf(caller);
      const { message } = await rpc20260728(server.handler, method, params, { headers });
      if (!message.result || message.result['isError']) throw new Error(JSON.stringify(message));
      return message.result;
    }

    async function call(name: string, args: Record<string, unknown>, caller: string): Promise<SeenRequest> {
      const { structuredContent } = await send('tools/call', { name, arguments: args }, caller);
      return structuredContent as SeenRequest;
    }

    async function followDesk(caller: string): Promise<void> {
      const stream = await openRpcStream(server, 'events/stream', { name: 'desk.opened' }, callers.headersOf(caller));
      streams.push(stream);
      await waitFor(() => waiting.size > 0, { interval: 2 });
    }

    it("is the caller's while the caller runs", async () => {
      const own = await call('call_later', { when: 'opens' }, 'reader');

      expect(own).toMatchObject({ caller: 'reader', client: 'reader-app/1.0' });
      expect(calledFrom).toEqual(['call_later']);
    });

    it("is the tool's own in a timer that goes off after its answer", async () => {
      const own = await call('call_later', { when: 'soon' }, 'reader');

      await waitFor(() => seenLate.length > 0, { interval: 2 });

      expect(seenLate).toEqual([own]);
    });

    it("is the tool's own for a call that goes on after its answer, and the next request gets its turn", async () => {
      // Where requests take turns, the answer may be that the two overlapped
      await call('leave_running', {}, 'reader').catch(() => undefined);
      await waitFor(() => seenLate.length > 0, { interval: 2 });

      const next = await call('seen_request', {}, 'colleague');

      expect(seenLate).toEqual([expect.objectContaining({ caller: 'reader', client: 'reader-app/1.0' })]);
      expect(next.caller).toBe('colleague');
    });

    it.each([
      ['a tool', () => call('call_later', { when: 'opens' }, 'reader')],
      ['an event', () => followDesk('reader')],
    ])('is not one that starts while a late call of %s runs', async (_kind, leave) => {
      await leave();

      const [other] = await Promise.all([call('ask_on', {}, 'colleague'), openNow()]);

      expect(other).toMatchObject({ caller: 'colleague', client: 'colleague-app/1.0' });
      expect(seenLate).toEqual([expect.objectContaining({ caller: 'reader' })]);
      expect(seenLate[0].requestId).not.toBe(other.requestId);
    });

    it('is one of the caller of its event for a call an event leaves, when no request runs', async () => {
      await followDesk('reader');

      await openNow();

      expect(seenLate).toEqual([expect.objectContaining({ caller: 'reader' })]);
    });

    it('is the running one for a call an event leaves, while that one is of the same caller', async () => {
      await followDesk('reader');

      const opening = await call('open_desk', {}, 'reader');

      expect(seenLate).toEqual([opening]);
    });

    it('is the one of whoever replies for a call a channel makes in onReply()', async () => {
      const own = await call('reply', {}, 'colleague');

      expect(own).toMatchObject({ caller: 'colleague', client: 'colleague-app/1.0' });
      expect(seenLate).toEqual([own]);
    });
  });
}
