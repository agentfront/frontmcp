/**
 * Work that outlives a WAG token (event subscriptions, job and workflow runs, task continuations) stops with its
 * Workload Identity Provider entry: a disabled, pending or removed entry refuses it, with the reason `entry_disabled`.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { JWT_BEARER_GRANT_TYPE, type WagRegistry, type WagRegistryActor } from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers, postForm } from '../../__test-utils__/helpers/oauth-flow.helpers';
import {
  App,
  Job,
  JobContext,
  Tool,
  ToolContext,
  Workflow,
  type EventEntry,
  type FrontMcpConfigInput,
  type JobEntry,
} from '../../common';
import { WorkflowKind } from '../../common/records/workflow.record';
import { FrontMcpContextStorage } from '../../context/frontmcp-context-storage';
import { WorkloadEntryDisabledError } from '../../errors';
import { reauthorizeSubscriber, reauthorizeWorkloadOwner } from '../../event/event-reauthorization';
import { eventSubscriberOf } from '../../event/event-subscriber';
import { JobExecutionManager } from '../../job/execution/job-execution.manager';
import { assertRunOwnerLive, registrantOf, runWorkloadOf } from '../../job/job-run-access';
import { type JobRunRecord, type WorkflowRunRecord } from '../../job/store/job-state.interface';
import { MemoryJobStateStore } from '../../job/store/memory-job-state.store';
import { type Scope } from '../../scope/scope.instance';
import { type TaskRecord } from '../../task/task.types';
import { resolveTaskPrincipal } from '../../transport/mcp-20260728/dispatcher';
import { dispatchTasksMethod, resolveTaskOwner } from '../../transport/mcp-20260728/tasks-extension';

@Tool({ name: 'noop', inputSchema: {} })
class NoopTool extends ToolContext {
  async execute() {
    return {};
  }
}

@Tool({ name: 'long_report', inputSchema: {}, execution: { taskSupport: 'optional' } })
class LongReportTool extends ToolContext {
  async execute() {
    return { done: true };
  }
}

/** The attempts and steps of the jobs below that started, in order. */
const started: string[] = [];
/** What an attempt or step does as it starts: the tests remove or disable an entry there. */
let onStart: (label: string) => Promise<void> = async () => undefined;

@Job({ name: 'flaky_report', inputSchema: {}, outputSchema: {}, retry: { maxAttempts: 2, backoffMs: 0 } })
class FlakyReportJob extends JobContext {
  async execute(): Promise<Record<string, never>> {
    started.push(`flaky:${this.attempt}`);
    await onStart(`flaky:${this.attempt}`);
    throw new Error(`attempt ${this.attempt} failed`);
  }
}

@Job({ name: 'report_step', inputSchema: { tag: z.string() }, outputSchema: {} })
class ReportStepJob extends JobContext {
  async execute({ tag }: { tag: string }) {
    started.push(tag);
    await onStart(tag);
    return {};
  }
}

/** Its attempts may take 1.5 s, a wait for the registry included. */
@Job({ name: 'timed_report', inputSchema: {}, outputSchema: {}, timeout: 1_500 })
class TimedReportJob extends JobContext {
  async execute() {
    started.push('timed');
    return {};
  }
}

@Workflow({
  name: 'two_reports',
  steps: [
    { id: 'first', jobName: 'report_step', input: { tag: 'first' } },
    { id: 'second', jobName: 'report_step', input: { tag: 'second' }, dependsOn: ['first'], continueOnError: true },
    { id: 'third', jobName: 'report_step', input: { tag: 'third' }, dependsOn: ['second'] },
  ],
})
class TwoReportsWorkflow {}

@App({
  id: 'work',
  name: 'Work',
  tools: [NoopTool, LongReportTool],
  jobs: [FlakyReportJob, ReportStepJob, TimedReportJob],
  workflows: [TwoReportsWorkflow],
})
class WorkApp {}

const HOST = 'work.example.com';
const ISSUER = `http://${HOST}`;
const WIP = 'https://wip.acme.example';
const STATIC_WIP = 'https://static.wip.example';
const ADMIN: WagRegistryActor = { sub: 'root', kind: 'person', registryAdmin: true, confirm: async () => true };
const TENANT_ADMIN: WagRegistryActor = {
  sub: 'alice',
  kind: 'person',
  tenant: 't1',
  registryAdmin: false,
  confirm: async () => true,
};
const STORED = { entry: 'acme-agents', issuer: WIP };

const servers: TestFetchServer[] = [];
let previousSecret: string | undefined;
let platformJwk: JWK;
let platformKey: CryptoKey;

beforeAll(async () => {
  previousSecret = process.env['JWT_SECRET'];
  process.env['JWT_SECRET'] = 'k'.repeat(64);
  const pair = await generateKeyPair('ES256');
  platformKey = pair.privateKey;
  platformJwk = { ...(await exportJWK(pair.publicKey)), kid: 'wip-1', alg: 'ES256' };
});

afterAll(async () => {
  await disposeServers(servers);
  if (previousSecret === undefined) delete process.env['JWT_SECRET'];
  else process.env['JWT_SECRET'] = previousSecret;
});

interface WorkloadAuth {
  ready: Promise<void>;
  wagRegistryImpl?: WagRegistry;
  isWorkloadOwnerLive(owner: { sub?: string; workload?: { entry: string; issuer: string } }): Promise<boolean>;
}

async function scopeWithRegistry(): Promise<{
  server: TestFetchServer;
  scope: Scope;
  auth: WorkloadAuth;
  registry: WagRegistry;
}> {
  const auth = {
    mode: 'local',
    local: { issuer: ISSUER },
    tenant: 'org',
    // The workload entries here name no tenant
    tenantRequired: false,
    assertionGrants: {
      issuers: [{ profile: 'wag', id: 'deployed', issuer: STATIC_WIP, jwksUri: `${STATIC_WIP}/jwks` }],
      registry: { admins: { roles: { any: ['registry-admin'] } } },
    },
  } as NonNullable<FrontMcpConfigInput['auth']>;
  const server = await createTestFetchServer({
    info: { name: 'wag-work', version: '1.0.0' },
    apps: [WorkApp],
    auth,
    jobs: { enabled: true },
  });
  servers.push(server);
  const scope = server.instance.getScopes()[0] as Scope;
  const scopeAuth = scope.auth as unknown as WorkloadAuth;
  await scopeAuth.ready;
  const registry = scopeAuth.wagRegistryImpl;
  if (!registry) throw new Error('the registry did not start');
  await registry.add(ADMIN, { id: STORED.entry, issuer: WIP, jwks: { keys: [platformJwk] } });
  return { server, scope, auth: scopeAuth, registry };
}

/** The auth info session verification gives a WAG token this server issued for `entry`. */
function workloadAuthInfo(workload: { entry: string; issuer: string } = STORED) {
  const sub = `wag:${workload.entry}:agent-7`;
  return {
    clientId: sub,
    scopes: [],
    user: { sub, iss: ISSUER },
    extra: {
      principal: {
        kind: 'machine',
        sub,
        grantType: 'urn:ietf:params:oauth:grant-profile:wag',
        workload: { issuer: workload.issuer, subject: 'agent-7', entry: workload.entry },
      },
    },
  };
}

const personAuthInfo = {
  clientId: 'ada',
  scopes: [],
  user: { sub: 'ada', iss: ISSUER },
  extra: { principal: { kind: 'person', sub: 'ada' } },
};

/** An event with nothing of its own to check a subscriber against. */
const plainEvent = { getAuthorities: () => undefined, create: () => ({}) } as unknown as EventEntry;

/** A token this server issues for a grant of the stored entry. */
async function workloadToken(server: TestFetchServer): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const assertion = await new SignJWT({
    iss: WIP,
    sub: 'agent-7',
    aud: ISSUER,
    jti: `jti-${Math.random()}`,
    iat: now,
    exp: now + 120,
  })
    .setProtectedHeader({ alg: 'ES256', kid: 'wip-1', typ: 'oauth-wag+jwt' })
    .sign(platformKey);
  const response = await postForm(
    server.handler,
    '/oauth/token',
    { grant_type: JWT_BEARER_GRANT_TYPE, assertion, resource: ISSUER },
    HOST,
  );
  const body = (await response.json()) as Record<string, unknown>;
  if (typeof body['access_token'] !== 'string') throw new Error(`no token: ${JSON.stringify(body)}`);
  return body['access_token'];
}

const plainJob = { name: 'report', metadata: {}, isDynamic: () => false } as unknown as JobEntry;

function taskRecord(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    taskId: 'task-1',
    sessionId: `principal:${ISSUER}#wag:acme-agents:agent-7`,
    status: 'input_required',
    createdAt: '2026-12-15T00:00:00.000Z',
    lastUpdatedAt: '2026-12-15T00:00:00.000Z',
    ttlMs: 60_000,
    expiresAt: Date.now() + 60_000,
    request: { method: 'tools/call', params: { name: 'noop' } },
    inputRequests: { confirm: { method: 'elicitation/create', params: {} } },
    ...overrides,
  };
}

async function continueTask(scope: Scope, record: TaskRecord, authInfo: Record<string, unknown>) {
  const store = scope.taskStore;
  if (!store) throw new Error('the scope has no task store');
  const update = jest.fn(async () => ({ ...record, status: 'working' as const }));
  const resume = jest.fn(async () => undefined);
  const storedGet = jest.spyOn(store, 'get').mockImplementation(async () => record);
  const storedUpdate = jest.spyOn(store, 'update').mockImplementation(update);
  // The 2026-07-28 dispatcher runs inside the request's context
  const contextStorage = scope.providers.get(FrontMcpContextStorage);
  try {
    const outcome = await contextStorage.run({ sessionId: 'wag-request', scopeId: scope.id }, () =>
      dispatchTasksMethod({
        scope,
        method: 'tasks/update',
        params: { taskId: record.taskId, inputResponses: { confirm: { action: 'accept' } } },
        owner: record.sessionId,
        authInfo,
        resume,
      }),
    );
    return { outcome, update, resume };
  } finally {
    storedGet.mockRestore();
    storedUpdate.mockRestore();
  }
}

describe('work a WAG principal owns', () => {
  let server: TestFetchServer;
  let scope: Scope;
  let auth: WorkloadAuth;
  let registry: WagRegistry;

  beforeAll(async () => {
    ({ server, scope, auth, registry } = await scopeWithRegistry());
  });

  afterEach(async () => {
    if ((await registry.get(ADMIN, STORED.entry))?.status === 'disabled') await registry.approve(ADMIN, STORED.entry);
  });

  describe('event subscriptions', () => {
    it("store the entry id of the subscriber's token", () => {
      expect(eventSubscriberOf(workloadAuthInfo())?.subscriber.workload).toEqual(STORED);
    });

    it('are re-authorized while the entry is active, and refused with entry_disabled once it is disabled', async () => {
      const subscriber = eventSubscriberOf(workloadAuthInfo())?.subscriber;
      if (!subscriber) throw new Error('no subscriber');
      const check = () => reauthorizeSubscriber({ scope, event: plainEvent, subscriber, arguments: {} });

      await expect(check()).resolves.toEqual({ outcome: 'granted' });
      await registry.disable(ADMIN, STORED.entry);
      await expect(check()).resolves.toEqual({ outcome: 'refused', reason: 'entry_disabled' });
    });

    it('refuse a wag: owner stored without an entry id, as owned by a removed entry', async () => {
      const subscriber = eventSubscriberOf(workloadAuthInfo())?.subscriber;
      if (!subscriber) throw new Error('no subscriber');
      const { workload: _workload, ...legacy } = subscriber;

      await expect(reauthorizeWorkloadOwner(scope, legacy)).resolves.toEqual({
        outcome: 'refused',
        reason: 'entry_disabled',
      });
    });

    it('leave a person-owned subscription alone, with no registry read', async () => {
      const isLive = jest.spyOn(registry, 'isLive');
      const subscriber = eventSubscriberOf(personAuthInfo)?.subscriber;
      if (!subscriber) throw new Error('no subscriber');

      await expect(reauthorizeSubscriber({ scope, event: plainEvent, subscriber, arguments: {} })).resolves.toEqual({
        outcome: 'granted',
      });
      expect(isLive).not.toHaveBeenCalled();
      isLive.mockRestore();
    });
  });

  describe('job and workflow runs', () => {
    it("record the owner's entry id", () => {
      expect(runWorkloadOf(workloadAuthInfo())).toEqual({ ownerWorkload: STORED });
      expect(runWorkloadOf(personAuthInfo)).toEqual({});
    });

    it('do not start once the entry is removed', async () => {
      await registry.add(ADMIN, {
        id: 'gone-agents',
        issuer: 'https://gone.wip.example',
        jwks: { keys: [platformJwk] },
      });
      await registry.remove(ADMIN, 'gone-agents');
      const manager = new JobExecutionManager(new MemoryJobStateStore(), scope.logger, undefined, scope);

      const start = manager.executeJob(
        plainJob,
        {},
        {
          authInfo: workloadAuthInfo({ entry: 'gone-agents', issuer: 'https://gone.wip.example' }),
        },
      );

      await expect(start).rejects.toBeInstanceOf(WorkloadEntryDisabledError);
      await expect(start).rejects.toThrow('entry_disabled');
    });

    it('refuse a stored run of a wag: owner without an entry id, and leave a person-owned run alone', async () => {
      const run = { runId: 'r-1', ownerSub: 'wag:acme-agents:agent-7', ownerIss: ISSUER } as JobRunRecord;

      await expect(assertRunOwnerLive(scope.auth, run)).rejects.toBeInstanceOf(WorkloadEntryDisabledError);
      await expect(assertRunOwnerLive(scope.auth, { ...run, ownerWorkload: STORED })).resolves.toBeUndefined();
      await expect(assertRunOwnerLive(scope.auth, { ...run, ownerSub: 'ada' })).resolves.toBeUndefined();
    });
  });

  describe('detached runs, which run with no caller credentials', () => {
    const runner = { kind: 'detached' as const, id: 'runner-1', pid: 0, hostname: 'spec-host' };

    beforeEach(() => {
      started.length = 0;
      onStart = async () => undefined;
    });

    function storedRun(jobName: string, overrides: Partial<JobRunRecord> = {}): JobRunRecord {
      return {
        runId: `run-${Math.random()}`,
        jobId: jobName,
        jobName,
        ownerSub: 'wag:acme-agents:agent-7',
        ownerIss: ISSUER,
        ownerWorkload: STORED,
        state: 'pending',
        input: {},
        startedAt: Date.now(),
        attempt: 1,
        maxAttempts: 2,
        logs: [],
        background: true,
        runner,
        ...overrides,
      };
    }

    function managerFor(store: MemoryJobStateStore, managerScope: Scope | undefined = scope) {
      const jobs = scope.jobs;
      const workflows = scope.workflows;
      if (!jobs || !workflows) throw new Error('jobs are not enabled');
      return new JobExecutionManager(store, scope.logger, undefined, managerScope, {
        findJob: (name) => jobs.findByName(name),
        workflows: { find: (name) => workflows.findByName(name), jobs },
      });
    }

    it('do not run the next attempt of a job once the entry is removed between attempts', async () => {
      await registry.add(ADMIN, {
        id: 'retry-agents',
        issuer: 'https://retry.wip.example',
        jwks: { keys: [platformJwk] },
      });
      const workload = { entry: 'retry-agents', issuer: 'https://retry.wip.example' };
      onStart = async () => void (await registry.remove(ADMIN, 'retry-agents'));
      const store = new MemoryJobStateStore();
      const run = storedRun('flaky_report', { ownerSub: 'wag:retry-agents:agent-7', ownerWorkload: workload });
      await store.createRun(run);

      await managerFor(store).runDetached(run.runId);

      expect(started).toEqual(['flaky:1']);
      await expect(store.getRun(run.runId)).resolves.toMatchObject({
        state: 'failed',
        attempt: 2,
        error: { name: 'WorkloadEntryDisabledError', message: expect.stringContaining('entry_disabled') },
      });
    });

    it('do not run the next step of a workflow once the entry is disabled, whatever continueOnError says', async () => {
      onStart = async (tag) => {
        if (tag === 'first') await registry.disable(ADMIN, STORED.entry);
      };
      const store = new MemoryJobStateStore();
      const run: WorkflowRunRecord = {
        ...storedRun('two_reports', { maxAttempts: 1 }),
        workflowName: 'two_reports',
        stepResults: {},
      };
      await store.createRun(run);

      await managerFor(store).runDetached(run.runId);

      expect(started).toEqual(['first']);
      const ended = (await store.getRun(run.runId)) as WorkflowRunRecord;
      expect(ended).toMatchObject({ state: 'failed', error: { name: 'WorkloadEntryDisabledError' } });
      expect(ended.stepResults['second']).toMatchObject({
        state: 'failed',
        error: { name: 'WorkloadEntryDisabledError' },
      });
      expect(ended.stepResults['third']).toBeUndefined();
    });

    it('wait, pending, while the registry cannot be read as the run starts, and start the run once it can', async () => {
      const isLive = jest.spyOn(registry, 'isLive').mockRejectedValueOnce(new Error('store down'));
      try {
        const store = new MemoryJobStateStore();
        const run = storedRun('report_step', { input: { tag: 'after-wait' } });
        await store.createRun(run);

        const running = managerFor(store).runDetached(run.runId);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(started).toEqual([]);
        await expect(store.getRun(run.runId)).resolves.toMatchObject({ state: 'pending' });

        await running;
        expect(started).toEqual(['after-wait']);
        await expect(store.getRun(run.runId)).resolves.toMatchObject({ state: 'completed' });
      } finally {
        isLive.mockRestore();
      }
    });

    it('wait, without using an attempt, while the registry cannot be read before a retry, and run it once it can', async () => {
      const isLive = jest.spyOn(registry, 'isLive');
      onStart = async (label) => {
        if (label === 'flaky:1') isLive.mockRejectedValueOnce(new Error('store down'));
      };
      try {
        const store = new MemoryJobStateStore();
        const run = storedRun('flaky_report');
        await store.createRun(run);

        await managerFor(store).runDetached(run.runId);

        expect(started).toEqual(['flaky:1', 'flaky:2']);
        await expect(store.getRun(run.runId)).resolves.toMatchObject({
          state: 'failed',
          attempt: 2,
          error: { message: 'attempt 2 failed' },
        });
      } finally {
        isLive.mockRestore();
      }
    });

    it('wait while the registry cannot be read before a workflow step, and run the step once it can', async () => {
      const isLive = jest.spyOn(registry, 'isLive');
      onStart = async (tag) => {
        if (tag === 'first') isLive.mockRejectedValueOnce(new Error('store down'));
      };
      try {
        const store = new MemoryJobStateStore();
        const run: WorkflowRunRecord = {
          ...storedRun('two_reports', { maxAttempts: 1 }),
          workflowName: 'two_reports',
          stepResults: {},
        };
        await store.createRun(run);

        await managerFor(store).runDetached(run.runId);

        expect(started).toEqual(['first', 'second', 'third']);
        await expect(store.getRun(run.runId)).resolves.toMatchObject({ state: 'completed' });
      } finally {
        isLive.mockRestore();
      }
    });

    it('time out an attempt that waits for the registry past its timeout, its job never started', async () => {
      const isLive = jest
        .spyOn(registry, 'isLive')
        .mockResolvedValueOnce(true)
        .mockRejectedValue(new Error('store down'));
      try {
        const store = new MemoryJobStateStore();
        const run = storedRun('timed_report', { maxAttempts: 1 });
        await store.createRun(run);

        await managerFor(store).runDetached(run.runId);

        expect(started).toEqual([]);
        await expect(store.getRun(run.runId)).resolves.toMatchObject({
          state: 'timed_out',
          attempt: 1,
          error: { name: 'JobTimeoutError' },
        });
      } finally {
        isLive.mockRestore();
      }
    });

    it('time out an attempt whose registry read settles only after its timeout, its job never started', async () => {
      const isLive = jest
        .spyOn(registry, 'isLive')
        .mockResolvedValueOnce(true)
        .mockImplementation(() => new Promise((live) => setTimeout(() => live(true), 2_500)));
      try {
        const store = new MemoryJobStateStore();
        const run = storedRun('timed_report', { maxAttempts: 1 });
        await store.createRun(run);

        await managerFor(store).runDetached(run.runId);

        expect(started).toEqual([]);
        await expect(store.getRun(run.runId)).resolves.toMatchObject({
          state: 'timed_out',
          error: { name: 'JobTimeoutError' },
        });
      } finally {
        isLive.mockRestore();
      }
    });

    it('end a run that waits for the registry once the entry is refused, without starting it', async () => {
      const isLive = jest.spyOn(registry, 'isLive').mockImplementationOnce(async () => {
        await registry.disable(ADMIN, STORED.entry);
        throw new Error('store down');
      });
      try {
        const store = new MemoryJobStateStore();
        const run = storedRun('flaky_report');
        await store.createRun(run);

        await managerFor(store).runDetached(run.runId);

        expect(started).toEqual([]);
        await expect(store.getRun(run.runId)).resolves.toMatchObject({
          state: 'failed',
          error: { name: 'WorkloadEntryDisabledError' },
        });
      } finally {
        isLive.mockRestore();
      }
    });

    it('do not start a run whose manager is disposed while its entry is read, though the entry is live', async () => {
      let answerRead: (live: boolean) => void = () => undefined;
      const isLive = jest
        .spyOn(registry, 'isLive')
        .mockImplementationOnce(() => new Promise<boolean>((resolve) => (answerRead = resolve)));
      try {
        const store = new MemoryJobStateStore();
        const run = storedRun('report_step', { input: { tag: 'after-dispose' } });
        await store.createRun(run);
        const manager = managerFor(store);

        const running = manager.runDetached(run.runId);
        await new Promise((resolve) => setTimeout(resolve, 50));
        await manager.dispose();
        answerRead(true);
        await running;

        expect(started).toEqual([]);
        await expect(store.getRun(run.runId)).resolves.toMatchObject({ state: 'pending' });
      } finally {
        isLive.mockRestore();
      }
    });

    it('stop waiting for the registry once the run is cancelled, or the manager is disposed', async () => {
      const isLive = jest.spyOn(registry, 'isLive').mockRejectedValue(new Error('store down'));
      try {
        const store = new MemoryJobStateStore();
        const cancelled = storedRun('flaky_report');
        const disposed = storedRun('flaky_report');
        await store.createRun(cancelled);
        await store.createRun(disposed);
        const manager = managerFor(store);
        const disposedManager = managerFor(store);

        const runs = [manager.runDetached(cancelled.runId), disposedManager.runDetached(disposed.runId)];
        await new Promise((resolve) => setTimeout(resolve, 100));
        await manager.cancel(cancelled.runId);
        await disposedManager.dispose();
        await Promise.all(runs);

        expect(started).toEqual([]);
        await expect(store.getRun(cancelled.runId)).resolves.toMatchObject({ state: 'cancelled' });
        await expect(store.getRun(disposed.runId)).resolves.toMatchObject({ state: 'pending' });
      } finally {
        isLive.mockRestore();
      }
    });

    it("check the run's own scope when the manager has none, so a live WAG caller is not refused", async () => {
      const jobs = scope.jobs;
      if (!jobs) throw new Error('jobs are not enabled');
      const job = jobs.findByName('report_step');
      if (!job) throw new Error('no job');
      const manager = new JobExecutionManager(new MemoryJobStateStore(), scope.logger);

      await expect(
        manager.executeJob(job, { tag: 'unscoped' }, { authInfo: workloadAuthInfo() }),
      ).resolves.toMatchObject({ state: 'completed' });
      await registry.disable(ADMIN, STORED.entry);
      await expect(
        manager.executeJob(job, { tag: 'unscoped-disabled' }, { authInfo: workloadAuthInfo() }),
      ).rejects.toBeInstanceOf(WorkloadEntryDisabledError);
      expect(started).toEqual(['unscoped']);
    });
  });

  describe('workflows a WAG principal registers at runtime', () => {
    const registrant = { ownerSub: 'wag:acme-agents:agent-7', ownerIss: ISSUER, ownerWorkload: STORED };

    beforeEach(() => {
      started.length = 0;
      onStart = async () => undefined;
    });

    afterEach(() => {
      scope.workflows?.removeDynamic('agent_reports');
    });

    /** `execute` rules every caller passes: the entry is not its registrant's alone. */
    const OPEN_TO_ALL = [{ action: 'execute' as const }];

    function registerAgentWorkflow(owner: Record<string, unknown> = registrant) {
      scope.workflows?.registerDynamic({
        kind: WorkflowKind.DYNAMIC,
        provide: 'agent_reports',
        metadata: {
          id: 'agent_reports',
          name: 'agent_reports',
          permissions: OPEN_TO_ALL,
          steps: [{ id: 'first', jobName: 'report_step', input: { tag: 'one' } }],
        },
        registeredAt: Date.now(),
        ...owner,
      });
      const workflow = scope.workflows?.findByName('agent_reports');
      if (!workflow || !scope.jobs) throw new Error('the workflow was not registered');
      return { workflow, jobs: scope.jobs };
    }

    it("record the registrant's entry, and none for a person", () => {
      expect(registrantOf(workloadAuthInfo(), undefined)).toEqual({ ...registrant, ownerIss: ISSUER });
      expect(registrantOf(personAuthInfo, undefined)).toEqual({ ownerSub: 'ada', ownerIss: ISSUER });
    });

    it("are run by others their rules admit while the registrant's entry is live, and refused once it is disabled", async () => {
      const { workflow, jobs } = registerAgentWorkflow();
      const manager = new JobExecutionManager(new MemoryJobStateStore(), scope.logger, undefined, scope);
      const runAsAda = () => manager.executeWorkflow(workflow, jobs, { authInfo: personAuthInfo, background: true });

      await expect(runAsAda()).resolves.toMatchObject({ state: 'pending' });
      await registry.disable(ADMIN, STORED.entry);
      await expect(runAsAda()).rejects.toBeInstanceOf(WorkloadEntryDisabledError);
    });

    it('refuse a stored definition of a wag: registrant without an entry id, as owned by a removed entry', async () => {
      const { ownerWorkload: _ownerWorkload, ...legacy } = registrant;
      const { workflow, jobs } = registerAgentWorkflow(legacy);
      const manager = new JobExecutionManager(new MemoryJobStateStore(), scope.logger, undefined, scope);

      await expect(manager.executeWorkflow(workflow, jobs, { authInfo: personAuthInfo })).rejects.toBeInstanceOf(
        WorkloadEntryDisabledError,
      );
    });

    it("stop a runtime workflow at its next step once the registrant's entry is disabled", async () => {
      scope.workflows?.registerDynamic({
        kind: WorkflowKind.DYNAMIC,
        provide: 'agent_reports',
        metadata: {
          id: 'agent_reports',
          name: 'agent_reports',
          trigger: 'manual',
          permissions: OPEN_TO_ALL,
          steps: [
            { id: 'first', jobName: 'report_step', input: { tag: 'first' } },
            { id: 'second', jobName: 'report_step', input: { tag: 'second' }, dependsOn: ['first'] },
          ],
        },
        registeredAt: Date.now(),
        ...registrant,
      });
      const workflow = scope.workflows?.findByName('agent_reports');
      const jobs = scope.jobs;
      if (!workflow || !jobs) throw new Error('the workflow was not registered');
      onStart = async (tag) => {
        if (tag === 'first') await registry.disable(ADMIN, STORED.entry);
      };
      const manager = new JobExecutionManager(new MemoryJobStateStore(), scope.logger, undefined, scope);

      await expect(manager.executeWorkflow(workflow, jobs, { authInfo: personAuthInfo })).rejects.toBeInstanceOf(
        WorkloadEntryDisabledError,
      );
      expect(started).toEqual(['first']);
    });
  });

  describe('task continuations', () => {
    it("record the entry id of the owner's token", async () => {
      const token = await workloadToken(server);
      const created = await rpc20260728(
        server.handler,
        'tools/call',
        { name: 'long_report', arguments: {} },
        {
          capabilities: { extensions: { 'io.modelcontextprotocol/tasks': {} } },
          headers: { host: HOST, authorization: `Bearer ${token}` },
        },
      );
      const taskId = (created.message?.result as { taskId?: string } | undefined)?.taskId;
      if (!taskId) throw new Error(`no task: ${JSON.stringify(created.message)}`);
      const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as Record<string, string>;
      const principal = resolveTaskPrincipal({ clientId: claims['sub'], user: { iss: claims['iss'] } });
      const ownership = resolveTaskOwner(principal, scope.metadata.info.name);
      if (!ownership.ok) throw new Error(ownership.reason);

      const record = await scope.taskStore?.get(taskId, ownership.owner);
      expect(record?.workload).toEqual(STORED);
    });

    it('resume while the entry is active, and are refused once it is removed', async () => {
      await registry.add(ADMIN, {
        id: 'task-agents',
        issuer: 'https://task.wip.example',
        jwks: { keys: [platformJwk] },
      });
      const workload = { entry: 'task-agents', issuer: 'https://task.wip.example' };
      const record = taskRecord({ workload });

      const resumed = await continueTask(scope, record, workloadAuthInfo(workload));
      expect(resumed.outcome).toEqual({ kind: 'result', result: {} });

      await registry.remove(ADMIN, 'task-agents');
      const refused = await continueTask(scope, record, workloadAuthInfo(workload));
      expect(refused.outcome).toEqual({
        kind: 'error',
        status: 200,
        error: { code: -32003, message: expect.stringContaining('entry_disabled'), data: { reason: 'entry_disabled' } },
      });
      expect(refused.update).not.toHaveBeenCalled();
      expect(refused.resume).not.toHaveBeenCalled();
    });

    it('refuse a task of a wag: owner stored without an entry id', async () => {
      const { outcome, resume } = await continueTask(scope, taskRecord(), workloadAuthInfo());

      expect(outcome).toMatchObject({ kind: 'error', error: { data: { reason: 'entry_disabled' } } });
      expect(resume).not.toHaveBeenCalled();
    });
  });

  describe('the entry state', () => {
    it('counts a pending entry as disabled', async () => {
      await registry.add(TENANT_ADMIN, {
        id: 'pending-agents',
        issuer: 'https://pending.wip.example',
        discovery: true,
      });

      await expect(
        auth.isWorkloadOwnerLive({
          sub: 'wag:pending-agents:agent-7',
          workload: { entry: 'pending-agents', issuer: 'https://pending.wip.example' },
        }),
      ).resolves.toBe(false);
    });

    it('keeps a static entry live, and refuses an entry id that is no longer configured', async () => {
      await expect(auth.isWorkloadOwnerLive({ workload: { entry: 'deployed', issuer: STATIC_WIP } })).resolves.toBe(
        true,
      );
      await expect(
        auth.isWorkloadOwnerLive({ workload: { entry: 'removed-from-config', issuer: STATIC_WIP } }),
      ).resolves.toBe(false);
    });

    it('throws when the registry cannot be read, so a subscription is neither delivered to nor ended', async () => {
      const isLive = jest.spyOn(registry, 'isLive').mockRejectedValueOnce(new Error('store down'));
      const subscriber = eventSubscriberOf(workloadAuthInfo())?.subscriber;
      if (!subscriber) throw new Error('no subscriber');

      await expect(reauthorizeWorkloadOwner(scope, subscriber)).resolves.toMatchObject({ outcome: 'failed' });
      isLive.mockRestore();
    });
  });
});
