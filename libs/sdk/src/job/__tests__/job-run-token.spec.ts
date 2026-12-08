/**
 * A caller without a signed-in user gets a run token when it starts a job or workflow: a 2026-07-28 request is a new
 * anonymous caller each time, so the token is its proof of starting the run. Owner-only reads stay the rule otherwise.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { sha256Base64url } from '@frontmcp/utils';

import { App, Job, JobContext, LogLevel, Workflow, type ScopeEntry } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { issueRunToken, mayAccessRun } from '../job-run-access';
import { type JobRunRecord } from '../store/job-state.interface';

@Job({ name: 'tally', inputSchema: { n: z.number() }, outputSchema: { total: z.number() } })
class TallyJob extends JobContext {
  async execute({ n }: { n: number }) {
    return { total: n * 2 };
  }
}

@Job({ name: 'hold', inputSchema: {}, outputSchema: {} })
class HoldJob extends JobContext {
  async execute() {
    await new Promise((resolve) => this.signal?.addEventListener('abort', resolve));
    return {};
  }
}

@Workflow({ name: 'tally-flow', steps: [{ id: 'tally', jobName: 'tally', input: { n: 2 } }] })
class TallyWorkflow {}

@App({ id: 'ledger', name: 'ledger', jobs: [TallyJob, HoldJob], workflows: [TallyWorkflow] })
class LedgerApp {}

const NOT_FOUND = { isError: true, _meta: { code: 'JOB_RUN_NOT_FOUND' } };
const anon = (sessionId: string) => ({ authContext: { sessionId, user: { sub: `anon:${sessionId}` } } });

describe('run tokens', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'job-run-token', version: '1.0.0' },
      apps: [LedgerApp],
      jobs: { enabled: true },
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await server.dispose();
  });

  const start = async (
    tool: 'execute_job' | 'execute_workflow',
    name: string,
    input?: Record<string, unknown>,
    background = false,
  ) =>
    (await server.callTool(tool, { name, input, background }, anon('start'))).structuredContent as {
      runId: string;
      runToken?: string;
    };

  it('answers an anonymous start with a token that reads the run from a new anonymous caller', async () => {
    const { runId, runToken } = await start('execute_job', 'tally', { n: 3 });

    expect(runToken).toMatch(/^frun_[\w-]{43}$/);
    const read = await server.callTool('get_job_status', { runId, runToken }, anon('later'));
    expect(read.structuredContent).toMatchObject({ runId, state: 'completed', result: { total: 6 } });
  });

  it('cancels a background run with its token, and not without it', async () => {
    const { runId, runToken } = await start('execute_job', 'hold', {}, true);

    await expect(server.callTool('cancel_job', { runId }, anon('stranger'))).resolves.toMatchObject(NOT_FOUND);
    const cancel = await server.callTool('cancel_job', { runId, runToken }, anon('later'));
    expect(cancel.structuredContent).toEqual({ runId, state: 'cancelled' });
  });

  it('reads a run as not found without the token, or with another run token', async () => {
    const { runId } = await start('execute_job', 'tally', { n: 1 });
    const other = await start('execute_job', 'tally', { n: 1 });

    for (const args of [{ runId }, { runId, runToken: other.runToken }, { runId, runToken: 'frun_guess' }]) {
      await expect(server.callTool('get_job_status', args, anon('stranger'))).resolves.toMatchObject(NOT_FOUND);
    }
  });

  it('gives a workflow run a token that get_workflow_status reads with', async () => {
    const { runId, runToken } = await start('execute_workflow', 'tally-flow');

    const read = await server.callTool('get_workflow_status', { runId, runToken }, anon('later'));
    expect(read.structuredContent).toMatchObject({ runId, workflowName: 'tally-flow' });
    await expect(server.callTool('get_workflow_status', { runId }, anon('later'))).resolves.toMatchObject(NOT_FOUND);
  });

  it('gives a signed-in caller no token: its subject proves the run is its own', async () => {
    const result = await server.callTool(
      'execute_job',
      { name: 'tally', input: { n: 1 } },
      { authContext: { sessionId: 'signed-in', user: { sub: 'user-1' } } },
    );

    expect(result.structuredContent).not.toHaveProperty('runToken');
  });
});

describe('issueRunToken', () => {
  it('issues a token only to an anonymous caller, and keeps only its hash for the run', () => {
    const issued = issueRunToken({ user: { sub: 'anon:1' } }, undefined);

    expect(issued?.runTokenHash).toBe(sha256Base64url(issued?.runToken ?? ''));
    expect(issueRunToken({ user: { sub: 'user-1' } }, undefined)).toBeUndefined();
    expect(issueRunToken({}, undefined)?.runToken).not.toBe(issued?.runToken);
  });

  it("lets the token's holder read a run it started, and nobody with another value", async () => {
    const { runToken, runTokenHash } = issueRunToken({}, undefined)!;
    const run = { runId: 'run-1', jobName: 'tally', runTokenHash } as JobRunRecord;
    const scope = { id: 's', jobs: { findByName: () => ({ metadata: {} }) } } as unknown as ScopeEntry;

    await expect(mayAccessRun(scope, run, 'read', {}, runToken)).resolves.toBe(true);
    await expect(mayAccessRun(scope, run, 'read', {}, `${runToken}x`)).resolves.toBe(false);
    await expect(mayAccessRun(scope, run, 'read', {}, runTokenHash)).resolves.toBe(false);
    await expect(mayAccessRun(scope, run, 'read', {})).resolves.toBe(false);
  });
});
