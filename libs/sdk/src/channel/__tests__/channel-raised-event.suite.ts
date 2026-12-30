/**
 * The request of an event that a call raises and does not wait for (an app event, the end of a job or of an agent), on
 * Node's AsyncLocalStorage and on the browser async context: the call's, whose answer never depends on the channel.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { createDeferred, waitFor } from '../../__test-utils__/helpers/async.helpers';
import {
  Agent,
  AgentContext,
  App,
  Channel,
  ChannelContext,
  DynamicPlugin,
  Job,
  JobContext,
  LogLevel,
  Plugin,
  Tool,
  ToolContext,
  Workflow,
  type ChannelNotification,
} from '../../common';
import { FrontMcpContextStorage } from '../../context';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { ChannelSendHook } from '../../index';
import { jobExecutionManagerOf } from '../../job/job-run-access';
import { MemoryJobStateStore } from '../../job/store/memory-job-state.store';

jest.setTimeout(60_000);

const SOON = { interval: 5, timeout: 50_000 };
const storage = new FrontMcpContextStorage();
const callerNow = () => storage.getStore()?.authInfo.user?.sub;

/** What the channels wait for while they handle an event. */
let goOn = Promise.resolve();
/** Whose request each event was handled in, before and after that wait, and whose its notification was sent in. */
const handled: Array<{ before?: string; after?: string; channel: string }> = [];
const sentFor: Array<string | undefined> = [];

type RaisingCall = [event: string, tool: string, args: Record<string, unknown>];
const BACKGROUND_WORKFLOW_CASE: RaisingCall = [
  'the end of a background workflow',
  'execute_workflow',
  { name: 'count_all', background: true },
];

abstract class NotingChannel extends ChannelContext {
  async onEvent(): Promise<ChannelNotification> {
    const before = callerNow();
    await goOn;
    handled.push({ before, after: callerNow(), channel: this.auth.user.sub });
    return { content: 'done' };
  }
}

@Channel({ name: 'paid', source: { type: 'app-event', event: 'order.paid' } })
class PaidChannel extends NotingChannel {}

@Channel({ name: 'counted', source: { type: 'job-completion', jobNames: ['count', 'count_all'] } })
class CountedChannel extends NotingChannel {}

@Channel({ name: 'reviewed', source: { type: 'agent-completion', agentIds: ['reviewer'] } })
class ReviewedChannel extends NotingChannel {}

@Job({ name: 'count', inputSchema: {}, outputSchema: {} })
class CountJob extends JobContext {
  async execute() {
    return {};
  }
}

@Workflow({ name: 'count_all', steps: [{ id: 'count', jobName: 'count' }] })
class CountAllWorkflow {}

const model = { completion: async () => ({ content: 'fine', finishReason: 'stop' as const }) };

@Agent({ name: 'reviewer', inputSchema: {}, llm: { adapter: model } })
class ReviewerAgent extends AgentContext {}

@Tool({ name: 'pay', inputSchema: {} })
class PayTool extends ToolContext {
  async execute() {
    this.scope.channelEventBus?.emit('order.paid', {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { caller: callerNow() };
  }
}

/** Raises an event and then waits for an answer of its client. */
@Tool({ name: 'pay_and_ask', inputSchema: {} })
class PayAndAskTool extends ToolContext {
  async execute() {
    this.scope.channelEventBus?.emit('order.paid', {});
    const { status } = await this.elicit('Send a receipt?', z.object({}));
    return { caller: callerNow(), status, handled: handled.length };
  }
}

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { caller: callerNow() };
  }
}

@Plugin({ name: 'sent-notifications' })
class SentNotificationsPlugin extends DynamicPlugin<object> {
  @ChannelSendHook.Will('send')
  noteCaller() {
    sentFor.push(callerNow());
  }
}

@App({
  id: 'orders',
  name: 'Orders',
  tools: [PayTool, PayAndAskTool, WhoAmITool],
  jobs: [CountJob],
  workflows: [CountAllWorkflow],
  agents: [ReviewerAgent],
  channels: [PaidChannel, CountedChannel, ReviewedChannel],
})
class OrdersApp {}

/** @param takesTurns - Whether the runtime runs one request at a time, a call that waits for its client included */
export function describeRaisedEventRequests(runtime: string, takesTurns: boolean): void {
  const itWithoutTurns = takesTurns ? it.skip : it;

  describe(`the request of an event that a call raises (${runtime})`, () => {
    let server: DirectMcpServer;

    beforeEach(async () => {
      goOn = Promise.resolve();
      handled.length = 0;
      sentFor.length = 0;
      server = await FrontMcpInstance.createDirect({
        info: { name: 'orders', version: '1.0.0' },
        apps: [OrdersApp],
        plugins: [SentNotificationsPlugin],
        logging: { level: LogLevel.Off },
        jobs: { enabled: true },
        channels: { enabled: true },
        elicitation: { enabled: true },
      });
    });

    afterEach(async () => {
      jest.restoreAllMocks();
      await server.dispose();
    });

    const callAs = (sub: string, tool: string, args: Record<string, unknown> = {}) =>
      server.callTool(tool, args, { authContext: { user: { sub }, sessionId: `${sub}-session` } });

    it.each<RaisingCall>([
      ['an app event of a tool', 'pay', {}],
      ['the end of a job', 'execute_job', { name: 'count' }],
      ['the end of a background job', 'execute_job', { name: 'count', background: true }],
      // (Where requests take turns, the background run of a workflow is one of nobody)
      ...(takesTurns ? [] : [BACKGROUND_WORKFLOW_CASE]),
      ['the end of an agent', 'invoke_reviewer', {}],
    ])('is that of the call for %s, which is answered before the channel is done', async (_event, tool, args) => {
      const answered = createDeferred<void>();
      goOn = answered.promise;

      const result = await callAs('ada', tool, args);
      answered.resolve();
      const later = callAs('bob', 'whoami');
      await waitFor(() => sentFor.length > 0, SOON);

      expect(result.isError ?? false).toBe(false);
      expect(handled).toEqual([{ before: 'ada', after: 'ada', channel: 'ada' }]);
      expect(sentFor).toEqual(['ada']);
      expect((await later).structuredContent).toEqual({ caller: 'bob' });
    });

    it.each(['job', 'workflow'])('is one of nobody for a background %s the server itself starts', async (kind) => {
      const { scope } = server;
      const manager = jobExecutionManagerOf(scope);
      const job = scope.jobs?.findByName('count');
      const workflow = scope.workflows?.findByName('count_all');
      if (!manager || !scope.jobs || !job || !workflow) throw new Error('jobs are not enabled');
      const requestsOfWrites: unknown[] = [];
      const write = MemoryJobStateStore.prototype.updateUnfinishedRun;
      jest.spyOn(MemoryJobStateStore.prototype, 'updateUnfinishedRun').mockImplementation(function (
        this: MemoryJobStateStore,
        ...args
      ) {
        requestsOfWrites.push(storage.getStore());
        return write.apply(this, args);
      });

      const call = callAs('bob', 'whoami');
      // The session is the one a channel tells of the end, and names no caller
      const options = { background: true, sessionId: 'ada-session' };
      if (kind === 'job') await manager.executeJob(job, {}, options);
      else await manager.executeWorkflow(workflow, scope.jobs, options);
      await waitFor(() => sentFor.length > 0, SOON);

      expect(handled).toEqual([{ before: undefined, after: undefined, channel: '' }]);
      expect(sentFor).toEqual([undefined]);
      // The run is marked running before its job is, outside every request
      expect(requestsOfWrites[0]).toBeUndefined();
      expect((await call).structuredContent).toEqual({ caller: 'bob' });
    });

    itWithoutTurns('is that of the call for an event handled while the call waits for its client', async () => {
      const client = await server.connect({
        session: { user: { sub: 'ada' } },
        onElicitation: async () => {
          await waitFor(() => sentFor.length > 0, SOON);
          return { action: 'accept', content: {} };
        },
      });

      const result = (await client.callTool('pay_and_ask', {})) as { structuredContent?: unknown };
      await client.close();

      expect(result.structuredContent).toEqual({ caller: 'ada', status: 'accept', handled: 1 });
      expect(handled).toEqual([{ before: 'ada', after: 'ada', channel: 'ada' }]);
      expect(sentFor).toEqual(['ada']);
    });

    it('leaves the tool that raises the event its own request', async () => {
      const result = await callAs('ada', 'pay');

      expect(result.structuredContent).toEqual({ caller: 'ada' });
      await waitFor(() => sentFor.length > 0, SOON);
    });
  });
}
