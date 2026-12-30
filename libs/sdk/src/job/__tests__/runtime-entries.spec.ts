/** Entries registered at runtime (`jobs.allowDynamicRegistration`): whose they are, how many, and what is refused. */
import 'reflect-metadata';

import { serveWithWarnings } from '../../__test-utils__/helpers/logged-warnings.helpers';
import { App, Job, JobContext, LogLevel, type FrontMcpConfigInput } from '../../common';
import { WorkflowKind, type WorkflowDynamicRecord } from '../../common/records/workflow.record';
import { type DirectAuthContext, type DirectMcpServer } from '../../direct/direct.types';
import {
  InvalidInputError,
  JobNotAuthorizedError,
  JobRunNotFoundError,
  ScriptJobNotSupportedError,
  WorkflowAlreadyExistsError,
  WorkflowRegistrationLimitError,
} from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { makeRoomToRegister } from '../job-run-access';

@Job({ name: 'open', inputSchema: {}, outputSchema: {} })
class OpenJob extends JobContext {
  async execute() {
    return {};
  }
}

@App({ id: 'desk', name: 'Desk', jobs: [OpenJob] })
class DeskApp {}

const steps = [{ id: 'open', jobName: 'open' }];
const ada = { user: { sub: 'ada', iss: 'https://idp.example.com' } };
const adaWithSlash = { user: { sub: 'ada', iss: 'https://idp.example.com/' } };
const bob = { user: { sub: 'bob', iss: 'https://idp.example.com' } };

/** The record of a workflow registered at runtime. */
function recordOf(
  name: string,
  metadata: Partial<WorkflowDynamicRecord['metadata']> = {},
  registrant: Partial<WorkflowDynamicRecord> = {},
): WorkflowDynamicRecord {
  return {
    kind: WorkflowKind.DYNAMIC,
    provide: name,
    metadata: { id: name, name, steps, trigger: 'manual', ...metadata } as WorkflowDynamicRecord['metadata'],
    registeredAt: Date.now(),
    ...registrant,
  } as WorkflowDynamicRecord;
}

function configOf(overrides: Partial<FrontMcpConfigInput> = {}): FrontMcpConfigInput {
  return {
    info: { name: 'runtime-entries', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    jobs: { enabled: true, allowDynamicRegistration: true },
    ...overrides,
  };
}

describe('entries registered at runtime', () => {
  let server: DirectMcpServer | undefined;

  afterEach(async () => {
    await server?.dispose();
    server = undefined;
  });

  async function serve(overrides: Partial<FrontMcpConfigInput> = {}) {
    const direct = await FrontMcpInstance.createDirect(configOf(overrides));
    server = direct;
    const call = async (tool: string, args: Record<string, unknown>, authContext: DirectAuthContext = {}) =>
      (await direct.callTool(tool, args, { authContext })).structuredContent as Record<string, unknown>;
    const workflowsOf = async (authContext: DirectAuthContext) =>
      ((await call('list_workflows', {}, authContext))['workflows'] as Array<{ name: string }>).map(({ name }) => name);
    return { call, workflowsOf, scope: (direct as unknown as { scope: Scope }).scope };
  }

  const privateEntries = { future: { privateRuntimeEntries: true } };

  it('are listed to and run by every caller without the option', async () => {
    const { call, workflowsOf } = await serve();
    await call('register_workflow', { name: 'nightly', steps }, ada);

    expect(await workflowsOf(bob)).toEqual(['nightly']);
    await expect(call('execute_workflow', { name: 'nightly' }, bob)).resolves.toMatchObject({ state: 'completed' });
  });

  it('are listed to and run by their registrant only, under the option', async () => {
    const { call, workflowsOf } = await serve(privateEntries);
    await call('register_workflow', { name: 'nightly', steps }, ada);

    expect(await workflowsOf(ada)).toEqual(['nightly']);
    expect(await workflowsOf(adaWithSlash)).toEqual(['nightly']);
    expect(await workflowsOf(bob)).toEqual([]);
    await expect(call('execute_workflow', { name: 'nightly' }, bob)).rejects.toThrow(
      new JobNotAuthorizedError('nightly').message,
    );
    await expect(call('execute_workflow', { name: 'nightly' }, ada)).resolves.toMatchObject({ state: 'completed' });
  });

  it("are everybody's under the option when the host registered them, or when their execute rules admit the caller", async () => {
    const { call, workflowsOf, scope } = await serve(privateEntries);
    scope.workflows?.registerDynamic(recordOf('hosts'));
    const permissions = [{ action: 'execute' as const, custom: () => true }];
    const owner = { registeredBy: 'ada', ownerSub: 'ada', ownerIss: 'https://idp.example.com' };
    scope.workflows?.registerDynamic(recordOf('shared', { permissions }, owner));

    expect((await workflowsOf(bob)).sort()).toEqual(['hosts', 'shared']);
    await expect(call('execute_workflow', { name: 'shared' }, bob)).resolves.toMatchObject({ state: 'completed' });
  });

  it('stay within the number one caller may keep, for each caller', async () => {
    const jobs = { enabled: true, allowDynamicRegistration: true, maxRuntimeWorkflowsPerCaller: 2 };
    const { call } = await serve({ jobs });
    for (const name of ['one', 'two']) await call('register_workflow', { name, steps }, ada);

    await expect(call('register_workflow', { name: 'three', steps }, ada)).rejects.toThrow(
      WorkflowRegistrationLimitError,
    );
    await call('register_workflow', { name: 'of-bob', steps }, bob);
    await call('remove_workflow', { name: 'one' }, ada);
    await expect(call('register_workflow', { name: 'three', steps }, ada)).resolves.toMatchObject({ success: true });
  });

  it('of anonymous callers make room for a new one once the oldest is an hour old', async () => {
    const jobs = { enabled: true, allowDynamicRegistration: true, maxRuntimeWorkflowsPerCaller: 1 };
    const { scope } = await serve({ jobs });
    const registry = scope.workflows!;
    const registerAt = (name: string, registeredAt: number) =>
      registry.registerDynamic(recordOf(name, {}, { registeredBy: 'anonymous', registeredAt }));
    registerAt('first', Date.now() - 30 * 60_000);

    expect(() => makeRoomToRegister(registry, {}, 1)).toThrow(WorkflowRegistrationLimitError);
    registry.removeDynamic('first');
    registerAt('first', Date.now() - 61 * 60_000);
    makeRoomToRegister(registry, {}, 1);

    expect(registry.findByName('first')).toBeUndefined();
  });

  it('are never a script: register_job says so and registers nothing', async () => {
    const { call, scope } = await serve();

    await expect(call('register_job', { name: 'greet', script: 'return {};' })).rejects.toThrow(
      ScriptJobNotSupportedError,
    );
    expect(scope.jobs?.findByName('greet')).toBeUndefined();
  });

  it('are refused with an error a client can read', async () => {
    const { call } = await serve();
    await call('register_workflow', { name: 'nightly', steps });

    await expect(call('register_workflow', { name: 'nightly', steps })).rejects.toThrow(WorkflowAlreadyExistsError);
    await expect(call('get_workflow_status', { runId: 'none' })).rejects.toThrow(JobRunNotFoundError);
    await expect(call('remove_job', { name: 'open' })).rejects.toThrow(InvalidInputError);
  });

  it.each([
    [undefined, 1],
    [{ privateRuntimeEntries: true }, 0],
  ])('with future: %p, are named in %i startup warnings as open to every caller', async (future, count) => {
    const { server: started, warnings } = await serveWithWarnings({
      apps: [DeskApp],
      jobs: { enabled: true, allowDynamicRegistration: true },
      future,
    });
    server = started;

    expect(warnings.filter((line) => line.includes('privateRuntimeEntries: true'))).toHaveLength(count);
  });
});
