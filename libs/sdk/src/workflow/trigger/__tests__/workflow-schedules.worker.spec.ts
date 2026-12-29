/**
 * Scheduled workflows of a Cloudflare Worker: the ticks of its clock start their runs, which are handed over to a Durable
 * Object each. Each server here is one isolate, and only the bindings connect them.
 */
import 'reflect-metadata';

import { setWorkerBindings } from '@frontmcp/utils';

import { TestRunHost } from '../../../__test-utils__/helpers/background-run-host.helpers';
import { createTestWorkerBindings } from '../../../__test-utils__/helpers/cloudflare-stores.helpers';
import { ServerClock } from '../../../clock/server-clock';
import {
  App,
  Job,
  JobContext,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Workflow,
  type FrontMcpConfigInput,
  type LogRecord,
} from '../../../common';
import { FrontMcpContextStorage } from '../../../context/frontmcp-context-storage';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import { JobExecutionManager } from '../../../job/execution/job-execution.manager';
import { jobExecutionManagerOf } from '../../../job/job-run-access';
import { type Scope } from '../../../scope/scope.instance';

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  const getRuntimeContext = () => ({ ...actual.getRuntimeContext(), runtime: 'edge', deployment: 'serverless' });
  return { ...actual, getRuntimeContext, isEdgeRuntime: () => true };
});

// The first case starts a server whose code is not compiled yet
jest.setTimeout(30_000);

const MINUTE_MS = 60_000;
const NINE = Date.parse('2027-03-01T09:00:00Z');

const sent: Array<Record<string, unknown>> = [];
const askedWith: unknown[] = [];
const warnings: string[] = [];
let mayStart = true;

@LogTransport({ name: 'warnings', description: 'Keeps the warnings about schedules' })
class WarningsTransport extends LogTransportInterface {
  log({ level, message }: LogRecord): void {
    if (level === LogLevel.Warn && /schedule/i.test(message)) warnings.push(message);
  }
}

@Job({
  name: 'send-digest',
  inputSchema: {},
  outputSchema: {},
  permissions: [{ action: 'execute', roles: ['schedule:digest'] }],
})
class SendDigestJob extends JobContext {
  async execute() {
    sent.push({ user: this.context.authInfo.user?.sub, extra: this.context.authInfo.extra });
    return {};
  }
}

const mayStartNow = async () => {
  const running = new FrontMcpContextStorage().getStore();
  askedWith.push({ env: running?.platformEnv, trigger: running?.authInfo.extra?.['workflowTrigger'] });
  return mayStart;
};

@Workflow({
  name: 'digest',
  trigger: 'schedule',
  schedule: { cron: '0 9 * * *', timezone: 'UTC' },
  steps: [{ id: 'send', jobName: 'send-digest' }],
  permissions: [{ action: 'execute', custom: mayStartNow }],
})
class DigestWorkflow {}

@App({ id: 'desk', name: 'Desk', jobs: [SendDigestJob], workflows: [DigestWorkflow] })
class DeskApp {}

@Workflow({
  name: 'pulse',
  trigger: 'schedule',
  schedule: { cron: '* * * * *', timezone: 'UTC' },
  steps: [{ id: 'send', jobName: 'send-digest' }],
})
class PulseWorkflow {}

@App({ id: 'pulse', name: 'Pulse', jobs: [SendDigestJob], workflows: [PulseWorkflow] })
class PulseApp {}

@App({ id: 'shop', name: 'Shop', jobs: [SendDigestJob], workflows: [DigestWorkflow] })
class ShopApp {}

describe.each(['cloudflare-d1', 'cloudflare-durable-object'] as const)(
  'scheduled workflows with a clock on %s',
  (type) => {
    const servers: FrontMcpInstance[] = [];
    let now: number;
    let runs: TestRunHost;

    const secretBefore = process.env['MCP_SESSION_SECRET'];

    beforeAll(() => {
      process.env['MCP_SESSION_SECRET'] = 'scheduled-workflows-spec-secret-0123456789';
    });

    afterAll(() => {
      if (secretBefore === undefined) delete process.env['MCP_SESSION_SECRET'];
      else process.env['MCP_SESSION_SECRET'] = secretBefore;
    });

    beforeEach(() => {
      setWorkerBindings(createTestWorkerBindings());
      for (const noted of [sent, askedWith, warnings]) noted.length = 0;
      mayStart = true;
      now = NINE - MINUTE_MS;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      const objects: Scope[] = [];
      runs = new TestRunHost(() => objects);
    });

    afterEach(async () => {
      jest.restoreAllMocks();
      for (const server of servers.splice(0)) await server.shutdown();
      setWorkerBindings({});
    });

    async function startIsolate({ name = 'desk', hasRuns = true, hasClock = true, config = {} } = {}) {
      const clock = new ServerClock({ store: { type } });
      const server = await FrontMcpInstance.createForGraph(
        {
          info: { name, version: '1.0.0' },
          apps: [DeskApp],
          jobs: { enabled: true, store: { type } },
          logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningsTransport] },
          ...config,
        } as unknown as FrontMcpConfigInput,
        { ...(hasClock && { clock }), ...(hasRuns && { backgroundRuns: runs }) },
      );
      servers.push(server);
      await server.emitProvidersReady();
      return { clock, server };
    }

    const at = (clock: ServerClock, time: number, env: unknown = {}) => {
      now = time;
      return clock.tick(env);
    };
    const startedRuns = () =>
      runs.handedOver.map(({ kind, runId }) => `${kind} ${runId.split('-').slice(0, 2).join('-')}`);

    it('starts one run for a time that comes, whichever isolates tick, how often, and how late', async () => {
      const [first, second] = [(await startIsolate()).clock, (await startIsolate()).clock];
      await at(first, NINE - MINUTE_MS);
      expect(startedRuns()).toEqual([]);

      await Promise.all([at(first, NINE + 5_000), at(second, NINE + 5_000)]);
      await at(second, NINE + MINUTE_MS);
      expect(startedRuns()).toEqual([`workflow schedule-${NINE}`]);

      const threeDaysLater = NINE + 3 * 24 * 60 * MINUTE_MS;
      await at(second, threeDaysLater);
      await at(first, threeDaysLater + MINUTE_MS);
      expect(startedRuns()).toEqual([`workflow schedule-${NINE}`, `workflow schedule-${NINE + 24 * 60 * MINUTE_MS}`]);
    });

    it('starts the run of a time that an isolate took when that one stopped before its run existed', async () => {
      const [first, second] = [(await startIsolate()).clock, (await startIsolate()).clock];
      await at(first, NINE - MINUTE_MS);
      let goOn: (started: boolean) => void = () => undefined;
      const start = jest.spyOn(JobExecutionManager.prototype, 'startWorkflowRunOnce');
      start.mockImplementationOnce(() => new Promise((resolve) => (goOn = resolve)));

      const stopped = at(first, NINE);
      while (start.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
      await at(second, NINE + 2 * MINUTE_MS);
      await at(second, NINE + 3 * MINUTE_MS);

      expect(startedRuns()).toEqual([`workflow schedule-${NINE}`]);
      goOn(false);
      await stopped;
    });

    it('starts the runs of each app with an endpoint of its own, also where two schedules have one name', async () => {
      const { clock } = await startIsolate({ config: { splitByApp: true, apps: [DeskApp, ShopApp] } });

      await at(clock, NINE - MINUTE_MS);
      await at(clock, NINE);
      await at(clock, NINE + MINUTE_MS);

      expect(runs.handedOver.map(({ scopeId }) => scopeId).sort()).toEqual(['desk', 'shop']);
    });

    it('starts the runs of each server that shares the store', async () => {
      const [desk, shop] = [(await startIsolate()).clock, (await startIsolate({ name: 'shop' })).clock];
      await Promise.all([at(desk, NINE - MINUTE_MS), at(shop, NINE - MINUTE_MS)]);

      await Promise.all([at(desk, NINE), at(shop, NINE)]);

      expect(runs.handedOver.map(({ server }) => server).sort()).toEqual(['desk', 'shop']);
      expect(new Set(runs.handedOver.map(({ runId }) => runId)).size).toBe(2);
    });

    it('runs it in its Durable Object as the role of the schedule, which its rules are asked about in both places', async () => {
      const objects: Scope[] = [];
      runs = new TestRunHost(() => objects);
      const { clock } = await startIsolate();
      objects.push(...((await startIsolate()).server.getScopes() as Scope[]));
      await at(clock, NINE - MINUTE_MS);

      await at(clock, NINE, { name: 'the env of the tick' });
      await runs.start();

      const trigger = expect.objectContaining({ kind: 'schedule', name: 'digest', role: 'schedule:digest' });
      expect(askedWith).toEqual([
        { env: { name: 'the env of the tick' }, trigger },
        { env: { name: 'the env of the object' }, trigger },
      ]);
      expect(sent).toEqual([{ user: undefined, extra: expect.objectContaining({ workflowTrigger: trigger }) }]);
    });

    it('starts nothing more for a server that was shut down', async () => {
      const { clock, server } = await startIsolate();
      await at(clock, NINE - MINUTE_MS);
      await server.shutdown();

      await at(clock, NINE);

      expect(startedRuns()).toEqual([]);
      expect(warnings).toEqual([]);
    });

    it('starts a run at the next tick when the job store kept it from starting, and counts the tick as failed', async () => {
      const { clock } = await startIsolate();
      await at(clock, NINE - MINUTE_MS);
      const start = jest.spyOn(JobExecutionManager.prototype, 'startWorkflowRunOnce');
      start.mockRejectedValueOnce(new Error('the database is locked'));

      await expect(at(clock, NINE)).rejects.toThrow('The schedule of workflow "digest"');
      expect(startedRuns()).toEqual([]);
      await at(clock, NINE + MINUTE_MS);
      await at(clock, NINE + 2 * MINUTE_MS);

      expect(startedRuns()).toEqual([`workflow schedule-${NINE}`]);
      expect(warnings).toEqual(['The schedule did not start workflow "digest": the database is locked']);
    });

    it('starts a run above the number that may be unfinished once another one ended', async () => {
      const jobs = { enabled: true, store: { type }, background: { maxRunsPerCaller: 1 } };
      const { clock, server } = await startIsolate({ config: { apps: [PulseApp], jobs } });
      await at(clock, NINE);
      await at(clock, NINE + MINUTE_MS);
      const first = runs.handedOver[0]?.runId ?? '';

      await expect(at(clock, NINE + 2 * MINUTE_MS)).rejects.toThrow('The schedule of workflow "pulse"');
      expect(warnings).toEqual([expect.stringContaining('1 background runs of this caller have not ended')]);
      await jobExecutionManagerOf(server.getPrimaryScope() as Scope)?.cancel(first);
      await at(clock, NINE + 3 * MINUTE_MS);

      expect(startedRuns()).toEqual([
        `workflow schedule-${NINE + MINUTE_MS}`,
        `workflow schedule-${NINE + 2 * MINUTE_MS}`,
      ]);
    });

    it('says why a run was refused, counts that tick as failed, and does not try it again', async () => {
      const { clock } = await startIsolate();
      await at(clock, NINE - MINUTE_MS);
      mayStart = false;

      await expect(at(clock, NINE)).rejects.toThrow('The schedule of workflow "digest"');
      mayStart = true;
      await at(clock, NINE + MINUTE_MS);

      expect(startedRuns()).toEqual([]);
      expect(warnings).toEqual([
        expect.stringMatching(/^The schedule did not start workflow "digest": its create or execute rules don't allow/),
      ]);
    });

    it('says at the start that no run starts without `runs` or a shared job store, and what is missing', async () => {
      const { clock } = await startIsolate({ hasRuns: false });
      // Tasks share a store here, and jobs do not
      await startIsolate({ config: { jobs: { enabled: true }, tasks: { enabled: true, storage: { type } } } });
      await at(clock, NINE - MINUTE_MS);
      await at(clock, NINE);

      const notHere = 'Scheduled workflows ("digest") do not run here: ';
      const remedy =
        'Set deployments[].runs (or runs of createEdgeMcp()), and keep jobs.store in D1 or a Durable Object';
      expect(warnings).toEqual([expect.stringContaining(notHere), expect.stringContaining(notHere)]);
      for (const warning of warnings) expect(warning).toContain(remedy);
      expect(startedRuns()).toEqual([]);
    });

    it('names the clock where a Worker has none', async () => {
      await startIsolate({ hasClock: false });

      expect(warnings).toEqual([
        'Scheduled workflows ("digest") do not run in a serverless or edge deployment: they need a long-lived process, ' +
          'or deployments[].clock and deployments[].runs on a Cloudflare Worker',
      ]);
    });
  },
);
