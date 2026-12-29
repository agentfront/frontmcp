/**
 * A tool or job that runs where it was handed over to may call the tools that the skills active in its caller's session
 * allow, as they were when it was asked for.
 */
import 'reflect-metadata';

import { setWorkerBindings } from '@frontmcp/utils';

import { TestRunHost } from '../../__test-utils__/helpers/background-run-host.helpers';
import { createTestWorkerBindings } from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Job, JobContext, Skill, SkillContext, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { type Scope } from '../../scope/scope.instance';
import { type SkillPolicyMode } from '../../skill/session';

const outcomes: string[] = [];

const close = async (callTool: () => Promise<unknown>) => {
  outcomes.push(
    await callTool().then(
      () => 'closed',
      () => 'left open',
    ),
  );
  return {};
};

@Tool({ name: 'close_ticket', inputSchema: {} })
class CloseTicketTool extends ToolContext {
  async execute() {
    return { closed: true };
  }
}

@Tool({ name: 'triage_ticket', inputSchema: {}, execution: { taskSupport: 'required' } })
class TriageTicketTool extends ToolContext {
  execute() {
    return close(() => this.callTool('close_ticket', {}));
  }
}

@Job({ name: 'triage_all', inputSchema: {}, outputSchema: {} })
class TriageAllJob extends JobContext {
  execute() {
    return close(() => this.callTool('close_ticket', {}));
  }
}

@Skill({ name: 'triage', description: 'Triage', instructions: 'Triage.', tools: ['triage_ticket', 'execute_job'] })
class TriageSkill extends SkillContext {}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [CloseTicketTool, TriageTicketTool],
  jobs: [TriageAllJob],
  skills: [TriageSkill],
})
class DeskApp {}

const CALLS = {
  task: { name: 'triage_ticket', arguments: {}, task: { ttl: 60_000 } },
  job: { name: 'execute_job', arguments: { name: 'triage_all', background: true } },
};

describe.each(Object.entries(CALLS))('the skills active in the session of a background %s', (_, params) => {
  const servers: TestFetchServer[] = [];
  const secretBefore = process.env['MCP_SESSION_SECRET'];
  let runs: TestRunHost;
  let scope: Scope;

  beforeEach(async () => {
    process.env['MCP_SESSION_SECRET'] = 'active-skills-spec-secret-0123456789-01';
    outcomes.length = 0;
    setWorkerBindings(createTestWorkerBindings());
    const objectScopes: Scope[] = [];
    runs = new TestRunHost(() => objectScopes);
    const start = async () => {
      const config = {
        info: { name: 'desk', version: '1.0.0' },
        apps: [DeskApp],
        tasks: { storage: { type: 'cloudflare-d1' } },
        jobs: { enabled: true, store: { type: 'cloudflare-d1' } },
      } as FrontMcpConfigInput;
      const server = await createTestFetchServer(config, { backgroundRuns: runs });
      servers.push(server);
      return server.instance.getScopes()[0] as Scope;
    };
    scope = await start();
    objectScopes.push(await start());
  });

  afterEach(async () => {
    await disposeServers(servers);
    setWorkerBindings({});
    if (secretBefore === undefined) delete process.env['MCP_SESSION_SECRET'];
    else process.env['MCP_SESSION_SECRET'] = secretBefore;
  });

  async function activate(sessionId: string, policyMode: SkillPolicyMode): Promise<void> {
    const loaded = await scope.skills?.loadSkill('triage');
    const manager = scope.skillSession;
    if (!loaded || !manager) throw new Error('expected the skill');
    await manager.runWithSession(sessionId, async () => {
      manager.activateSkill('triage', loaded.skill, loaded, { policyMode });
    });
  }

  it.each([
    ['none', undefined, 'closed'],
    ['permissive ones', 'permissive', 'closed'],
    ['strict ones', 'strict', 'left open'],
  ] as const)('hold its tool calls as they were at the call (%s)', async (_mode, policyMode, outcome) => {
    const sessionId = 'session-1';
    if (policyMode) await activate(sessionId, policyMode);
    await scope.runFlowForOutput('tools:call-tool', {
      request: { method: 'tools/call', params },
      ctx: { authInfo: { sessionId } },
    });
    if (policyMode) await activate(sessionId, policyMode === 'strict' ? 'permissive' : 'strict');

    await runs.start();

    expect(outcomes).toEqual([outcome]);
  });
});
