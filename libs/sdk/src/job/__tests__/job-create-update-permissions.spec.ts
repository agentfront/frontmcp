/**
 * Permission rules for `create` and `update`. `create` gates submitting a run (`execute_job`, `execute_workflow`, a
 * webhook or an event), checked once with `execute` before the run exists, and not on a workflow step, which submits
 * no run of its job. `update` gates `update_workflow`, which changes a workflow registered at runtime.
 */
import 'reflect-metadata';

import { rejectOnToolError } from '../../__test-utils__/helpers/direct-call.helpers';
import { App, Job, JobContext, LogLevel, Workflow, type FrontMcpConfigInput } from '../../common';
import { type WorkflowMetadata } from '../../common/metadata/workflow.metadata';
import { WorkflowKind, type WorkflowDynamicRecord } from '../../common/records/workflow.record';
import { type DirectAuthContext, type DirectMcpServer } from '../../direct/direct.types';
import { JobNotAuthorizedError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { jobExecutionManagerOf } from '../job-run-access';

const ran: string[] = [];
const admin = { user: { sub: 'ada', roles: ['admin'] } };
const member = { user: { sub: 'bob', roles: ['member'] } };

@Job({
  name: 'step-only',
  inputSchema: {},
  outputSchema: {},
  permissions: [{ action: 'create', roles: ['admin'] }],
})
class StepOnlyJob extends JobContext {
  async execute() {
    ran.push('step-only');
    return {};
  }
}

@Job({ name: 'open', inputSchema: {}, outputSchema: {} })
class OpenJob extends JobContext {
  async execute() {
    ran.push('open');
    return {};
  }
}

@Workflow({ name: 'uses-step-only', steps: [{ id: 'step', jobName: 'step-only' }] })
class UsesStepOnlyWorkflow {}

@Workflow({
  name: 'ci-only',
  permissions: [{ action: 'create', roles: ['ci'] }],
  steps: [{ id: 'open', jobName: 'open' }],
})
class CiOnlyWorkflow {}

@App({
  id: 'rules',
  name: 'Rules',
  jobs: [StepOnlyJob, OpenJob],
  workflows: [UsesStepOnlyWorkflow, CiOnlyWorkflow],
})
class RulesApp {}

const CONFIG: FrontMcpConfigInput = {
  info: { name: 'create-update-rules', version: '1.0.0' },
  apps: [RulesApp],
  logging: { level: LogLevel.Off },
  jobs: { enabled: true, allowDynamicRegistration: true },
};

describe('create and update permission rules', () => {
  let server: DirectMcpServer;
  let scope: Scope;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect(CONFIG);
    scope = (server as unknown as { scope: Scope }).scope;
  });

  afterAll(async () => {
    await server.dispose();
  });

  beforeEach(() => {
    ran.length = 0;
  });

  function manager() {
    const executionManager = jobExecutionManagerOf(scope);
    if (!executionManager) throw new Error('jobs are not enabled');
    return executionManager;
  }

  function entries() {
    const jobs = scope.jobs;
    const workflows = scope.workflows;
    if (!jobs || !workflows) throw new Error('jobs are not enabled');
    return { jobs, workflows };
  }

  describe('create', () => {
    it('refuses a run of a job to a caller its create rules deny, before the run exists', async () => {
      const job = entries().jobs.findByName('step-only');
      if (!job) throw new Error('step-only is not registered');
      const runsBefore = (await manager().listRuns()).length;

      await expect(manager().executeJob(job, {}, { authInfo: member })).rejects.toThrow(JobNotAuthorizedError);
      expect((await manager().listRuns()).length).toBe(runsBefore);
      expect(ran).toEqual([]);
      await expect(manager().executeJob(job, {}, { authInfo: admin })).resolves.toEqual(
        expect.objectContaining({ state: 'completed' }),
      );
      expect(ran).toEqual(['step-only']);
    });

    it("doesn't check a step job's create rules: a workflow step submits no run of its job", async () => {
      const { jobs, workflows } = entries();
      const workflow = workflows.findByName('uses-step-only');
      if (!workflow) throw new Error('uses-step-only is not registered');

      const run = await manager().executeWorkflow(workflow, jobs, { authInfo: member });

      expect(run.state).toBe('completed');
      expect(ran).toEqual(['step-only']);
    });

    it('refuses a run of a workflow to a caller its create rules deny', async () => {
      const { jobs, workflows } = entries();
      const workflow = workflows.findByName('ci-only');
      if (!workflow) throw new Error('ci-only is not registered');

      await expect(manager().executeWorkflow(workflow, jobs, { authInfo: member })).rejects.toThrow(
        JobNotAuthorizedError,
      );
      await expect(
        manager().executeWorkflow(workflow, jobs, { authInfo: { user: { roles: ['ci'] } } }),
      ).resolves.toEqual(expect.objectContaining({ state: 'completed' }));
    });

    it('leaves an entry a caller may not submit out of list_jobs and list_workflows', async () => {
      const listed = async (tool: 'list_jobs' | 'list_workflows', authContext: DirectAuthContext) => {
        const result = await server.callTool(tool, {}, { authContext });
        const content = result.structuredContent as { jobs?: { name: string }[]; workflows?: { name: string }[] };
        return (content.jobs ?? content.workflows ?? []).map((entry) => entry.name);
      };

      expect(await listed('list_jobs', member)).not.toContain('step-only');
      expect(await listed('list_jobs', member)).toContain('open');
      expect(await listed('list_jobs', admin)).toContain('step-only');
      expect(await listed('list_workflows', member)).not.toContain('ci-only');
      expect(await listed('list_workflows', member)).toContain('uses-step-only');
    });
  });

  describe('update', () => {
    const steps = [{ id: 'open', jobName: 'open' }];

    it('updates a workflow registered at runtime, whose next run takes the new steps', async () => {
      await server.callTool('register_workflow', { name: 'nightly', steps: [{ id: 'step', jobName: 'step-only' }] });

      await server.callTool('update_workflow', { name: 'nightly', steps });
      const run = await server.callTool('execute_workflow', { name: 'nightly' });

      expect((run.structuredContent as { state: string }).state).toBe('completed');
      expect(ran).toEqual(['open']);
    });

    it('takes startStepsWhenReady from register_workflow and update_workflow, and keeps it when not given', async () => {
      await server.callTool('register_workflow', { name: 'batched', steps, startStepsWhenReady: false });
      expect(entries().workflows.findByName('batched')?.metadata.startStepsWhenReady).toBe(false);

      await server.callTool('update_workflow', { name: 'batched', tags: ['t'] });
      expect(entries().workflows.findByName('batched')?.metadata.startStepsWhenReady).toBe(false);

      await server.callTool('update_workflow', { name: 'batched', startStepsWhenReady: true });
      expect(entries().workflows.findByName('batched')?.metadata.startStepsWhenReady).toBe(true);

      await server.callTool('register_workflow', { name: 'eager', steps });
      expect(entries().workflows.findByName('eager')?.metadata).not.toHaveProperty('startStepsWhenReady');
    });

    it('refuses a workflow registered or updated at runtime with more than 100 steps', async () => {
      const stepsOf = (count: number) =>
        Array.from({ length: count }, (_, index) => ({ id: `s${index}`, jobName: 'open' }));

      await expect(
        rejectOnToolError(server.callTool('register_workflow', { name: 'too-wide', steps: stepsOf(101) })),
      ).rejects.toThrow();
      expect(entries().workflows.findByName('too-wide')).toBeUndefined();
      await server.callTool('register_workflow', { name: 'wide', steps: stepsOf(100) });
      await expect(
        rejectOnToolError(server.callTool('update_workflow', { name: 'wide', steps: stepsOf(101) })),
      ).rejects.toThrow();
      expect(entries().workflows.findByName('wide')?.metadata.steps).toHaveLength(100);
    });

    it('takes a definition up to each maximum, and refuses one past it', async () => {
      const send = (tool: string, definition: object) =>
        rejectOnToolError(server.callTool(tool, { steps, ...definition } as Record<string, unknown>));
      const noted = (bytes: number) => ({
        steps: [{ id: 'run', jobName: 'open', input: { note: 'n'.repeat(bytes) } }],
      });

      const longest = { description: 'd'.repeat(4096), tags: Array.from({ length: 50 }, () => 't'.repeat(128)) };
      await send('register_workflow', { name: 'n'.repeat(128), ...longest });
      await send('register_workflow', { name: 'noted', ...noted(60_000) });

      const tooLong = [{ description: 'd'.repeat(4097) }, { tags: ['t'.repeat(129)] }, noted(65_536)];
      for (const definition of [...tooLong, { name: 'n'.repeat(129) }]) {
        await expect(send('register_workflow', { name: 'too-long', ...definition })).rejects.toThrow();
      }
      for (const definition of tooLong) {
        await expect(send('update_workflow', { name: 'noted', ...definition })).rejects.toThrow();
      }
      await expect(
        rejectOnToolError(server.callTool('update_workflow', { name: 'noted', tags: longest.tags })),
      ).rejects.toThrow('65536 bytes');
      expect(entries().workflows.findByName('too-long')).toBeUndefined();
    });

    it('records the caller who registers a workflow at runtime as its owner', async () => {
      const authContext = { user: { sub: 'ada', iss: 'https://idp.example.com', roles: ['admin'] } };
      await server.callTool('register_workflow', { name: 'owned-flow', steps }, { authContext });

      const owner = { ownerSub: 'ada', ownerIss: 'https://idp.example.com', registeredBy: 'ada' };
      expect(entries().workflows.findByName('owned-flow')?.record).toEqual(expect.objectContaining(owner));
    });

    it('lets only the caller who registered a workflow change or remove it', async () => {
      const call = (tool: string, args: Record<string, unknown>, authContext: DirectAuthContext) =>
        rejectOnToolError(server.callTool(tool, args, { authContext }));
      await call('register_workflow', { name: 'bobs-flow', steps }, member);
      const other = { user: { sub: 'cleo', roles: ['member'] } };

      for (const [tool, args] of [
        ['update_workflow', { name: 'bobs-flow', steps: [{ id: 'step', jobName: 'step-only' }] }],
        ['remove_workflow', { name: 'bobs-flow' }],
      ] as const) {
        await expect(call(tool, args, other)).rejects.toThrow(new JobNotAuthorizedError(args.name).message);
      }
      expect(entries().workflows.findByName('bobs-flow')?.metadata.steps).toEqual(steps);

      await expect(call('update_workflow', { name: 'bobs-flow', tags: ['v2'] }, member)).resolves.toEqual(
        expect.objectContaining({ structuredContent: { success: true, workflowId: 'bobs-flow' } }),
      );
      await call('remove_workflow', { name: 'bobs-flow' }, member);
      expect(entries().workflows.findByName('bobs-flow')).toBeUndefined();
    });

    it('refuses to update a workflow declared in code', async () => {
      await expect(
        rejectOnToolError(server.callTool('update_workflow', { name: 'uses-step-only', steps })),
      ).rejects.toThrow('Workflow "uses-step-only" is declared in code and cannot be updated');
    });

    it('answers for a workflow declared in code that the caller cannot list as if it were unknown', async () => {
      const authContext = member;
      const unknownWorkflow = new JobNotAuthorizedError('no-such-flow').message;

      for (const [tool, name] of [
        ['update_workflow', 'ci-only'],
        ['remove_workflow', 'ci-only'],
      ] as const) {
        const input = tool === 'update_workflow' ? { name, steps } : { name };
        await expect(rejectOnToolError(server.callTool(tool, input, { authContext }))).rejects.toThrow(
          new JobNotAuthorizedError(name).message,
        );
        await expect(
          rejectOnToolError(server.callTool(tool, { ...input, name: 'no-such-flow' }, { authContext })),
        ).rejects.toThrow(unknownWorkflow);
      }
    });

    it("refuses a caller the workflow's update rules deny as if it were unknown", async () => {
      const { workflows } = entries();
      workflows.registerDynamic({
        kind: WorkflowKind.DYNAMIC,
        provide: 'guarded-flow',
        metadata: { name: 'guarded-flow', steps, permissions: [{ action: 'update', roles: ['admin'] }] },
        registeredAt: Date.now(),
      });
      const call = (tool: string, args: Record<string, unknown>, authContext: DirectAuthContext) =>
        rejectOnToolError(server.callTool(tool, args, { authContext }));

      await expect(call('update_workflow', { name: 'missing', steps }, member)).rejects.toThrow(
        new JobNotAuthorizedError('missing').message,
      );
      await expect(call('update_workflow', { name: 'guarded-flow', steps }, member)).rejects.toThrow(
        new JobNotAuthorizedError('guarded-flow').message,
      );
      await expect(call('update_workflow', { name: 'guarded-flow', steps }, admin)).resolves.toEqual(
        expect.objectContaining({ structuredContent: { success: true, workflowId: 'guarded-flow' } }),
      );
    });

    it('changes nothing when the workflow it checked is replaced while its rules are checked', async () => {
      const { workflows } = entries();
      const swappedFlow = (metadata: Partial<WorkflowMetadata>, ownerSub?: string): WorkflowDynamicRecord => ({
        kind: WorkflowKind.DYNAMIC,
        provide: 'swapped-flow',
        metadata: { name: 'swapped-flow', steps, ...metadata },
        ownerSub,
        registeredAt: Date.now(),
      });
      for (const tool of ['update_workflow', 'remove_workflow'] as const) {
        let swapped = false;
        const custom = async () => {
          if (!swapped) {
            swapped = true;
            workflows.removeDynamic('swapped-flow');
            workflows.registerDynamic(swappedFlow({ description: "cleo's" }, 'cleo'));
          }
          return true;
        };
        const action = tool === 'update_workflow' ? 'update' : 'delete';
        workflows.registerDynamic(swappedFlow({ permissions: [{ action, custom }] }));

        const args = tool === 'update_workflow' ? { name: 'swapped-flow', tags: ['v2'] } : { name: 'swapped-flow' };
        await expect(rejectOnToolError(server.callTool(tool, args, { authContext: member }))).rejects.toThrow(
          new JobNotAuthorizedError('swapped-flow').message,
        );
        expect(workflows.findByName('swapped-flow')?.metadata.description).toBe("cleo's");
        workflows.removeDynamic('swapped-flow');
      }
    });

    it('keeps the first of two overlapping updates of a workflow and refuses the second', async () => {
      const { workflows } = entries();
      workflows.registerDynamic({
        kind: WorkflowKind.DYNAMIC,
        provide: 'overlapping-flow',
        metadata: {
          name: 'overlapping-flow',
          description: 'Original',
          steps,
          permissions: [
            {
              action: 'update',
              custom: async () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 5)),
            },
          ],
        },
        registeredAt: Date.now(),
      });
      const call = (args: Record<string, unknown>) =>
        rejectOnToolError(
          server.callTool('update_workflow', { name: 'overlapping-flow', ...args }, { authContext: member }),
        );

      const results = await Promise.allSettled([call({ description: 'Renamed' }), call({ tags: ['nightly'] })]);

      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
      expect(workflows.findByName('overlapping-flow')?.metadata.description).toBe('Renamed');
    });
  });
});

describe('without jobs.allowDynamicRegistration', () => {
  it('serves no register_job, register_workflow or update_workflow', async () => {
    const server = await FrontMcpInstance.createDirect({ ...CONFIG, jobs: { enabled: true } });
    try {
      for (const name of ['register_job', 'register_workflow', 'update_workflow']) {
        await expect(rejectOnToolError(server.callTool(name, { name: 'w', steps: [] }))).rejects.toThrow(name);
      }
    } finally {
      await server.dispose();
    }
  });
});
