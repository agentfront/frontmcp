/**
 * The request a workflow that an event starts is checked and run in, on Node's AsyncLocalStorage and on the browser
 * async context: its own, of the role `event:<event>`. A channel of the same event handles it too.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { waitFor } from '../../../__test-utils__/helpers/async.helpers';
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

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long the job and the channel work. */
let workMs = { job: 0, channel: 0 };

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
        // Goes on while the call that raised the event does
        await wait(10);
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
    await wait(5);
    return { paidBy: storage.getStore()?.authInfo.user?.sub, trace: this.context.traceContext.traceId };
  }
}

@Channel({ name: 'paid', source: { type: 'app-event', event: 'order.paid' } })
class PaidChannel extends ChannelContext {
  async onEvent(): Promise<ChannelNotification> {
    await wait(workMs.channel);
    note('channel');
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
      seen.length = 0;
    });

    afterEach(() => server.dispose());

    const ofWorkflow = () => seen.filter(({ step }) => step !== 'channel');
    const hasShipped = () => seen.some(({ step }) => step === 'job');

    it('is one of its trigger for an event raised outside a request', async () => {
      server.scope.channelEventBus?.emit('order.paid', { order: 'o-1' });
      await waitFor(hasShipped, { interval: 5 });

      expect(new Set(ofWorkflow().map(({ caller }) => caller))).toEqual(new Set(['event:order.paid']));
    });

    it('is checked in the trace of the call that raised the event', async () => {
      const result = await server.callTool('pay', {}, { authContext: { user: { sub: 'ada' } } });
      await waitFor(hasShipped, { interval: 5 });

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
        await waitFor(() => hasShipped() && seen.some(({ step }) => step === 'channel'), { interval: 5 });
      },
    );

    it('is run for each event raised outside a request, also one raised while a channel handles another', async () => {
      workMs = { job: 0, channel: 5 };
      const timesOf = (which: string) => seen.filter(({ step }) => step === which).length;

      server.scope.channelEventBus?.emit('order.paid', { order: 'o-1' });
      await wait(2);
      server.scope.channelEventBus?.emit('order.paid', { order: 'o-2' });

      await waitFor(() => timesOf('channel') === 2 && timesOf('job') === 2, { interval: 5 });
    });
  });
}
