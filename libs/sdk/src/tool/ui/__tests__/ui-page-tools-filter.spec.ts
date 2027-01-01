/** The page of a tool goes by the `tools:filter` flow: a tool a plugin's hook leaves out has no page for that caller. */
import 'reflect-metadata';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, FlowHooksOf, Plugin, Tool, ToolContext, type EnabledSource, type FlowCtxOf } from '../../../common';

const withdrawn = new Set<string>();
const asked: string[] = [];

@Plugin({ name: 'withdrawals' })
class WithdrawalsPlugin {
  @(FlowHooksOf('tools:filter').Did('filterTools'))
  leaveOut(ctx: FlowCtxOf<'tools:filter'>) {
    asked.push(...ctx.state.required.tools.map(({ name }) => name));
    ctx.state.set(
      'tools',
      ctx.state.required.tools.filter(({ name }) => !withdrawn.has(name)),
    );
  }
}

function toolWithPage(name: string, servingMode: 'static' | 'direct-url', extra: Record<string, unknown> = {}) {
  @Tool({ name, inputSchema: {}, ui: { template: `<div>${name} widget</div>`, servingMode }, ...extra })
  class ToolWithPage extends ToolContext {
    async execute() {
      return { ran: name };
    }
  }
  return ToolWithPage;
}

const askedWith: unknown[] = [];
const forFramesToo: EnabledSource = {
  get: (context) => {
    askedWith.push(context);
    return true;
  },
  subscribe: () => () => undefined,
  remedy: { say: 'Turn on the chart in the settings.' },
};

@App({
  id: 'charts',
  name: 'Charts',
  plugins: [WithdrawalsPlugin],
  tools: [
    toolWithPage('sales_chart', 'static'),
    toolWithPage('stock_chart', 'direct-url'),
    toolWithPage('switched_chart', 'direct-url', { enabled: forFramesToo }),
  ],
})
class ChartsApp {}

describe('the page of a tool and tools:filter', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({ info: { name: 'charts', version: '1.0.0' }, apps: [ChartsApp] });
  });

  afterEach(() => withdrawn.clear());
  afterAll(() => server.instance.disposeScopes());

  const read = async (tool: string) =>
    (await rpc20260728(server.handler, 'resources/read', { uri: `ui://widget/${tool}.html` })).message;
  /** Runs `check` with the clock this many seconds ahead. */
  const secondsLater = async (seconds: number, check: () => Promise<void>) => {
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + seconds * 1000);
    await check().finally(() => clock.mockRestore());
  };
  const open = (path: string) => server.handler(new Request(`http://localhost${path}`));

  it('is read while the hook keeps the tool, and answers as for an unknown tool while it leaves it out', async () => {
    expect(JSON.stringify((await read('sales_chart')).result)).toContain('sales_chart widget');

    withdrawn.add('sales_chart');

    const answer = await read('sales_chart');
    const unknown = await read('no_such_chart');
    expect(answer.error).toMatchObject({ code: unknown.error?.code, message: expect.stringContaining('not found') });
  });

  it("is served on a 'direct-url' route while the hook keeps the tool, and is a 404 while it leaves it out", async () => {
    expect((await open('/widgets/stock_chart')).status).toBe(200);

    withdrawn.add('stock_chart');

    await secondsLater(1, async () => expect((await open('/widgets/stock_chart')).status).toBe(404));
  });

  it("asks the hook once a second at most for the requests of a 'direct-url' route", async () => {
    await secondsLater(10, async () => {
      asked.length = 0;
      const answers = await Promise.all(Array.from({ length: 5 }, () => open('/widgets/stock_chart')));
      answers.push(await open('/widgets/stock_chart'));

      expect(answers.map(({ status }) => status)).toEqual([200, 200, 200, 200, 200, 200]);
      expect(asked).toEqual(['stock_chart']);
    });
  });

  it("asks an `enabled` source about a 'direct-url' route without a caller only", async () => {
    askedWith.length = 0;

    expect((await open('/widgets/switched_chart')).status).toBe(200);

    expect(askedWith).toEqual([undefined]);
  });

  it('leaves a tool publicAccess does not list to the public access check, which names it', async () => {
    const publicServer = await createTestFetchServer({
      info: { name: 'charts', version: '1.0.0' },
      apps: [ChartsApp],
      auth: { mode: 'public', publicAccess: { tools: ['stock_chart'] } },
    });
    const { message } = await rpc20260728(publicServer.handler, 'resources/read', {
      uri: 'ui://widget/sales_chart.html',
    });
    const route = await publicServer.handler(new Request('http://localhost/widgets/switched_chart'));
    await publicServer.instance.disposeScopes();

    expect(message.error?.data).toMatchObject({ code: 'PUBLIC_ACCESS_DENIED' });
    expect(route.status).toBe(200);
  });
});
