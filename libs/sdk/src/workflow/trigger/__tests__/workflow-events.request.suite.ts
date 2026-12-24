/**
 * The request a workflow that an event starts is checked and run in, on Node's AsyncLocalStorage and on the browser
 * async context: its own, of the role `event:<event>`. A channel of the same event handles it too.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { createDeferred, waitFor } from '../../../__test-utils__/helpers/async.helpers';
import {
  App,
  Channel,
  ChannelContext,
  Job,
  JobContext,
  LogLevel,
  Tool,
  ToolContext,
  Workflow,
  type ChannelNotification,
} from '../../../common';
import { workflowTriggerOf } from '../../../common/utils/principal.utils';
import { FrontMcpContextStorage } from '../../../context';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

const storage = new FrontMcpContextStorage();

/** What each part of the workflow's start and run saw, in order. */
const seen: Array<{ step: string; caller?: string; trace?: string }> = [];

function note(step: string): void {
  const context = storage.getStore();
  const authInfo = context?.authInfo;
  seen.push({
    step,
    caller: authInfo?.user?.sub ?? workflowTriggerOf(authInfo as Record<string, unknown> | undefined)?.role,
    trace: context?.traceContext.traceId,
  });
}

jest.setTimeout(60_000);

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** How long a run that takes turns with others may take, on a busy machine too. */
const SOON = { interval: 5, timeout: 50_000 };

/** What the workflow's rule and the channel wait for before they go on. */
let goOn = Promise.resolve();
/** How long the job and the channel work. */
let workMs = { job: 0, channel: 0 };
/** The orders the channel raises an event for itself, one while it handles each event. */
let ordersOfChannel: string[] = [];

@Job({ name: 'ship', inputSchema: {}, outputSchema: {} })
class ShipJob extends JobContext {
  async execute() {
    await wait(workMs.job);
    note('job');
    return {};
  }
}

@Workflow({
  name: 'ship-order',
  trigger: 'event',
  event: 'order.paid',
  inputSchema: {
    order: z.string().transform((order) => {
      note('input');
      return order;
    }),
  },
  permissions: [
    {
      action: 'execute',
      custom: async () => {
        note('rule');
        await goOn;
        return true;
      },
    },
  ],
  steps: [{ id: 'ship', jobName: 'ship' }],
})
class ShipOrderWorkflow {}

@Tool({ name: 'pay', description: 'Pays an order', inputSchema: {} })
class PayTool extends ToolContext {
  async execute() {
    this.scope.channelEventBus?.emit('order.paid', { order: 'o-1' });
    await wait(0);
    return { paidBy: storage.getStore()?.authInfo.user?.sub, trace: this.context.traceContext.traceId };
  }
}

@Channel({ name: 'paid', source: { type: 'app-event', event: 'order.paid' } })
class PaidChannel extends ChannelContext {
  async onEvent(): Promise<ChannelNotification> {
    await goOn;
    await wait(workMs.channel);
    note('channel');
    const order = ordersOfChannel.shift();
    if (order) this.scope.channelEventBus?.emit('order.paid', { order });
    await wait(1);
    return { content: 'paid' };
  }
}

@App({
  id: 'orders',
  name: 'Orders',
  tools: [PayTool],
  jobs: [ShipJob],
  workflows: [ShipOrderWorkflow],
  channels: [PaidChannel],
})
class OrdersApp {}

export function describeWorkflowEventRequests(runtime: string): void {
  describe(`the request of a workflow that an event starts (${runtime})`, () => {
    let server: DirectMcpServer;

    beforeEach(async () => {
      server = await FrontMcpInstance.createDirect({
        info: { name: 'orders', version: '1.0.0' },
        apps: [OrdersApp],
        logging: { level: LogLevel.Off },
        channels: { enabled: true },
      });
      workMs = { job: 0, channel: 0 };
      goOn = Promise.resolve();
      ordersOfChannel = [];
      seen.length = 0;
    });

    afterEach(() => server.dispose());

    const ofWorkflow = () => seen.filter(({ step }) => step !== 'channel');
    const hasShipped = () => seen.some(({ step }) => step === 'job');
    const handledAndRun = (times: number) => () =>
      ['channel', 'job'].every((which) => seen.filter(({ step }) => step === which).length === times);

    it('is one of its trigger for an event raised outside a request', async () => {
      server.scope.channelEventBus?.emit('order.paid', { order: 'o-1' });
      await waitFor(hasShipped, SOON);

      expect(new Set(ofWorkflow().map(({ caller }) => caller))).toEqual(new Set(['event:order.paid']));
    });

    it('is checked in the trace of the call that raised the event, which ends before the check and a channel do', async () => {
      const answered = createDeferred<void>();
      goOn = answered.promise;

      const result = await server.callTool('pay', {}, { authContext: { user: { sub: 'ada' } } });
      answered.resolve();
      await waitFor(handledAndRun(1), SOON);

      const { paidBy, trace } = result.structuredContent as { paidBy: string; trace: string };
      expect(paidBy).toBe('ada');
      const checks = ofWorkflow().filter(({ step }) => step !== 'job');
      expect([...new Set(checks.map(({ step }) => step))]).toEqual(['rule', 'input']);
      expect(new Set(checks.map((check) => check.trace))).toEqual(new Set([trace]));
    });

    it.each([
      ['the channel', { job: 3, channel: 5 }],
      ['the workflow', { job: 5, channel: 3 }],
    ])(
      'is run beside a channel of the event, for one raised outside a request, when %s takes longer',
      async (_who, work) => {
        workMs = work;

        server.scope.channelEventBus?.emit('order.paid', { order: 'o-1' });
        await waitFor(() => hasShipped() && seen.some(({ step }) => step === 'channel'), SOON);
      },
    );

    it.each([
      ['at once', 0],
      ['while a channel handles the first', 2],
    ])('is run for each of three events raised outside a request, the last two %s', async (_when, pause) => {
      workMs = { job: 0, channel: 5 };

      server.scope.channelEventBus?.emit('order.paid', { order: 'o-1' });
      if (pause) await wait(pause);
      for (const order of ['o-2', 'o-3']) server.scope.channelEventBus?.emit('order.paid', { order });

      await waitFor(handledAndRun(3), SOON);
    });

    it('is run for each event that a channel raises while it handles the one before', async () => {
      ordersOfChannel = ['o-2', 'o-3'];

      server.scope.channelEventBus?.emit('order.paid', { order: 'o-1' });

      await waitFor(handledAndRun(3), SOON);
    });
  });
}
