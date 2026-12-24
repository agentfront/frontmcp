/**
 * A detached task worker holds the calls a tool makes to the skills that were active in the session when the task was
 * created, and leaves the skills of the session as they are.
 */
import 'reflect-metadata';

import * as os from 'node:os';
import * as path from 'node:path';

import { SqliteSessionStore } from '@frontmcp/storage-sqlite';
import { mkdtemp, rm } from '@frontmcp/utils';

import {
  App,
  frontMcpMetadataSchema,
  LogLevel,
  Skill,
  SkillContext,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
} from '../../../common';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import type { Scope } from '../../../scope/scope.instance';
import type { SkillPolicyMode } from '../../../skill/session';
import type { TaskRecord } from '../../task.types';
import { executeTaskWorker } from '../execute-task';

@Tool({ name: 'close_ticket', inputSchema: {} })
class CloseTicketTool extends ToolContext {
  async execute() {
    return { closed: true };
  }
}

@Tool({ name: 'triage_ticket', inputSchema: {}, execution: { taskSupport: 'optional' } })
class TriageTicketTool extends ToolContext {
  async execute() {
    return this.callTool('close_ticket', {}).then(
      () => ({ outcome: 'closed' }),
      () => ({ outcome: 'left open' }),
    );
  }
}

@Skill({ name: 'triage', description: 'Triage', instructions: 'Triage.', tools: ['triage_ticket'] })
class TriageSkill extends SkillContext {}

@App({ id: 'desk', name: 'Desk', tools: [TriageTicketTool, CloseTicketTool], skills: [TriageSkill] })
class DeskApp {}

@App({ id: 'desk', name: 'Desk', tools: [TriageTicketTool, CloseTicketTool] })
class DeskWithoutSkillsApp {}

describe('the active skills of a session in a task worker', () => {
  let dir: string;
  let host: FrontMcpInstance;
  let scope: Scope;
  const previousLogDir = process.env['FRONTMCP_LOG_DIR'];

  const configOf = (app: typeof DeskApp): FrontMcpConfigInput => ({
    info: { name: 'task-skills', version: '1.0.0' },
    apps: [app],
    transport: { persistence: { sqlite: { path: path.join(dir, 'sessions.db') } } },
    // The worker the server starts ends at once: the cases run the task themselves
    tasks: {
      runner: 'cli',
      cliRunnerCommand: { exe: process.execPath, args: ['--eval', ''] },
      sqlite: { path: path.join(dir, 'tasks.db') },
    },
    logging: { level: LogLevel.Off },
  });

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-task-skills-'));
    process.env['FRONTMCP_LOG_DIR'] = path.join(dir, 'logs');
    host = new FrontMcpInstance(frontMcpMetadataSchema.parse(configOf(DeskApp)));
    await host.ready;
    scope = host.getPrimaryScope() as Scope;
  });

  afterAll(async () => {
    await host.shutdown();
    if (previousLogDir === undefined) delete process.env['FRONTMCP_LOG_DIR'];
    else process.env['FRONTMCP_LOG_DIR'] = previousLogDir;
    await rm(dir, { recursive: true, force: true });
  });

  const storeOf = () => {
    if (!scope.taskStore) throw new Error('expected a task store');
    return scope.taskStore;
  };

  /** Creates a task of the tool through the server, and returns its record as a worker finds it. */
  async function createTask(sessionId: string): Promise<TaskRecord> {
    const { task } = (await scope.runFlowForOutput('tools:call-tool', {
      request: { method: 'tools/call', params: { name: 'triage_ticket', arguments: {}, task: { ttl: 60_000 } } },
      ctx: { authInfo: { sessionId } },
    })) as unknown as { task: { taskId: string } };
    const record = await storeOf().get(task.taskId, sessionId);
    if (!record) throw new Error('expected a task record');
    // A record of its own, which the worker the server started does not end
    const own = { ...record, taskId: `${task.taskId}-own`, status: 'working' as const, executor: undefined };
    await storeOf().create(own);
    return own;
  }

  async function runTask(record: TaskRecord, app = DeskApp): Promise<TaskRecord | null> {
    await executeTaskWorker(configOf(app), record.taskId);
    return storeOf().get(record.taskId, record.sessionId);
  }

  const managerOf = () => {
    if (!scope.skillSession) throw new Error('expected a skill session manager');
    return scope.skillSession;
  };

  async function limitedSession(sessionId: string, policyMode: SkillPolicyMode = 'strict'): Promise<string> {
    const manager = managerOf();
    const loaded = await scope.skills?.loadSkill('triage');
    if (!loaded) throw new Error('expected the skill');
    await manager.runWithSession(sessionId, async () => {
      manager.activateSkill('triage', loaded.skill, loaded, { policyMode });
    });
    return sessionId;
  }

  /** Stores a record for a session, as an `initialize` over HTTP does. */
  async function storeSession(id: string): Promise<void> {
    await scope.transportService?.withStoredSession(id, (store) =>
      store.set(id, {
        session: { id, authorizationId: 'auth', protocol: 'streamable-http', createdAt: 1, nodeId: 'node' },
        authorizationId: 'auth',
        createdAt: 1,
        lastAccessedAt: 1,
        skillSession: '',
      }),
    );
  }

  it('limit nothing when no skill is active', async () => {
    const record = await createTask('session-without-skills');

    expect(record.skillSession).toBeUndefined();
    expect(JSON.stringify((await runTask(record))?.outcome)).toContain('"closed"');
  });

  it.each([
    { created: 'strict', now: 'permissive', outcome: 'left open' },
    { created: 'permissive', now: 'strict', outcome: '"closed"' },
  ] as const)('stay $now in the session that created a task under $created', async ({ created, now, outcome }) => {
    const sessionId = `${created}-then-${now}`;
    await storeSession(sessionId);
    const record = await createTask(await limitedSession(sessionId, created));
    await limitedSession(sessionId, now);

    expect(JSON.stringify((await runTask(record))?.outcome)).toContain(outcome);

    const mode = await managerOf().runWithSession(sessionId, async () => managerOf().getActiveSession()?.policyMode);
    expect(mode).toBe(now);
  });

  it('do not need the session store in the worker', async () => {
    const sessionId = 'unreadable-session';
    await storeSession(sessionId);
    const record = await createTask(await limitedSession(sessionId));
    const down = async () => Promise.reject(new Error('the store is down'));
    const reads = jest.spyOn(SqliteSessionStore.prototype, 'get').mockImplementation(down);
    const writes = jest.spyOn(SqliteSessionStore.prototype, 'update').mockImplementation(down);

    const ended = await runTask(record).finally(() => [reads, writes].forEach((spy) => spy.mockRestore()));

    expect(ended?.status).toBe('completed');
    expect(JSON.stringify(ended?.outcome)).toContain('left open');
  });

  it('fail the task when its record does not tell them', async () => {
    const sessionId = 'session-with-unreadable-skills';
    await storeSession(sessionId);
    const record = await createTask(sessionId);
    const unreadable = { ...record, taskId: `${record.taskId}-unreadable`, skillSession: 'x' };
    await storeOf().create(unreadable);

    const ended = await runTask(unreadable);

    expect(ended?.status).toBe('failed');
    expect(ended?.statusMessage).toContain('cannot tell which skills');
  });

  it('fail the task on a server that has no skills', async () => {
    const sessionId = 'session-of-another-server';
    await storeSession(sessionId);

    const ended = await runTask(await createTask(await limitedSession(sessionId)), DeskWithoutSkillsApp);

    expect(ended?.status).toBe('failed');
    expect(ended?.statusMessage).toContain('no longer has the skills');
  });
});
