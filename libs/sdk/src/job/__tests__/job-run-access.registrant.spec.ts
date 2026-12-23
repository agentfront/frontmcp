/**
 * A job or workflow registered at runtime is its registrant's own: `mayUseEntry` decides who is listed it and runs it,
 * and one caller keeps at most `MAX_RUNTIME_ENTRIES_PER_CALLER` of each kind registered.
 */
import 'reflect-metadata';

import { createTestFetchServer, rpc20260728 } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Job, JobContext, LogLevel, type ScopeEntry } from '../../common';
import { type JobEntry } from '../../common/entries/job.entry';
import { type JobPermission } from '../../common/metadata/job.metadata';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import {
  ANONYMOUS_ENTRY_KEPT_MS,
  makeRoomToRegister,
  MAX_RUNTIME_ENTRIES_PER_CALLER,
  mayUseEntry,
  registrantOf,
  type RuntimeEntryOwner,
} from '../job-run-access';

const ISSUER = 'http://127.0.0.1:9';
const signedIn = (sub: string, roles: string[] = []) => ({ user: { sub, iss: ISSUER, roles } });
const anonymous = (sessionId: string) => ({ sessionId, user: { sub: `anon:${sessionId}`, iss: 'public' } });

function runtimeJob(
  owner: RuntimeEntryOwner & { registeredBy?: string; registeredAt?: number },
  permissions?: JobPermission[],
  isDynamic = true,
): JobEntry {
  return {
    name: `nightly-${owner.registeredAt ?? ''}`,
    metadata: { permissions },
    record: owner,
    isDynamic: () => isDynamic,
  } as never;
}

describe('mayUseEntry', () => {
  const scope = { apps: { getApps: () => [] } } as unknown as ScopeEntry;
  const ada = registrantOf(signedIn('ada'), undefined);
  const mayRun = (job: JobEntry, authInfo: Record<string, unknown>) =>
    mayUseEntry(scope, job, ['create', 'execute'], { authInfo });

  it('admits the registrant of an entry, by subject and issuer', async () => {
    expect(await mayRun(runtimeJob(ada), signedIn('ada'))).toBe(true);
    expect(await mayRun(runtimeJob(ada), signedIn('bob'))).toBe(false);
    expect(await mayRun(runtimeJob(ada), { user: { sub: 'ada', iss: 'http://127.0.0.1:8' } })).toBe(false);
    expect(await mayRun(runtimeJob(ada), anonymous('s-1'))).toBe(false);
  });

  it("admits another caller by the entry's execute rules", async () => {
    const job = runtimeJob(ada, [{ action: 'execute', roles: ['ops'] }]);
    expect(await mayRun(job, signedIn('bob', ['ops']))).toBe(true);
    expect(await mayRun(job, signedIn('bob'))).toBe(false);
    expect(await mayRun(runtimeJob(ada, [{ action: 'read' }]), signedIn('bob'))).toBe(false);
  });

  it('admits every caller to an entry declared in code, or that the host registered, as its rules say', async () => {
    for (const job of [runtimeJob(ada, undefined, false), runtimeJob({}), runtimeJob({ registeredBy: 'host' })]) {
      expect(await mayRun(job, signedIn('bob'))).toBe(true);
    }
    expect(await mayRun(runtimeJob({}, [{ action: 'execute', roles: ['ops'] }]), signedIn('bob'))).toBe(false);
  });

  it('tells anonymous callers apart by a lasting session, and admits all of them without one', async () => {
    const inSession = runtimeJob(registrantOf(anonymous('s-1'), undefined));
    expect(await mayRun(inSession, anonymous('s-1'))).toBe(true);
    expect(await mayRun(inSession, anonymous('s-2'))).toBe(false);
    for (const owner of [registrantOf(anonymous('anon:request-1'), undefined), { registeredBy: 'anonymous' }]) {
      expect(await mayRun(runtimeJob(owner), anonymous('anon:request-2'))).toBe(true);
      expect(await mayRun(runtimeJob(owner), signedIn('ada'))).toBe(false);
    }
  });

  it('reads the caller of a detached run from its stored owner', async () => {
    const caller = (runOwner: RuntimeEntryOwner) => ({ authInfo: {}, runOwner });
    expect(await mayUseEntry(scope, runtimeJob(ada), ['execute'], caller(ada))).toBe(true);
    expect(await mayUseEntry(scope, runtimeJob(ada), ['execute'], caller({ ownerSub: 'bob', ownerIss: ISSUER }))).toBe(
      false,
    );
  });
});

describe('makeRoomToRegister', () => {
  const NOW = Date.UTC(2026, 0, 1);
  const ada = registrantOf(signedIn('ada'), undefined);
  const visitor = registrantOf(anonymous('s-new'), undefined);
  /** `count` entries of the owner, the first registered `age` ago and each other one a millisecond after the last. */
  const entriesOf = (owner: RuntimeEntryOwner & { registeredBy?: string }, count: number, age = 0) =>
    Array.from({ length: count }, (_, index) => runtimeJob({ ...owner, registeredAt: NOW - age + index }));
  const removeDynamic = jest.fn(() => true);
  const register = (entries: JobEntry[], registrant: RuntimeEntryOwner, kind: 'job' | 'workflow' = 'job') =>
    makeRoomToRegister(entries, { removeDynamic }, registrant, kind);

  beforeEach(() => {
    removeDynamic.mockClear();
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
  });
  afterEach(() => jest.restoreAllMocks());

  it('counts the entries of one registrant', () => {
    const others = entriesOf(registrantOf(signedIn('bob'), undefined), MAX_RUNTIME_ENTRIES_PER_CALLER);
    const oneLeft = [...others, ...entriesOf(ada, MAX_RUNTIME_ENTRIES_PER_CALLER - 1, 2 * ANONYMOUS_ENTRY_KEPT_MS)];

    expect(() => register(oneLeft, ada)).not.toThrow();
    expect(() => register([...oneLeft, runtimeJob(ada)], ada)).toThrow(
      'A caller keeps at most 100 jobs registered at runtime',
    );
    expect(() => register([...oneLeft, runtimeJob(ada, undefined, false)], ada)).not.toThrow();
    expect(removeDynamic).not.toHaveBeenCalled();
  });

  it('counts the entries of all anonymous callers together', () => {
    const entries = Array.from({ length: MAX_RUNTIME_ENTRIES_PER_CALLER }, (_, index) =>
      runtimeJob(registrantOf(anonymous(`s-${index}`), undefined)),
    );

    expect(() => register(entries, visitor, 'workflow')).toThrow(
      'Anonymous callers together keep at most 100 workflows registered at runtime',
    );
    expect(() => register(entries, ada, 'workflow')).not.toThrow();
  });

  it("gives an anonymous caller the place of the anonymous callers' oldest entry once it is an hour old", () => {
    const kept = [
      ...entriesOf(ada, 1, 3 * ANONYMOUS_ENTRY_KEPT_MS),
      ...entriesOf({ registeredBy: 'host' }, 1, 3 * ANONYMOUS_ENTRY_KEPT_MS),
    ];
    const young = entriesOf(visitor, MAX_RUNTIME_ENTRIES_PER_CALLER - 1);
    const almost = runtimeJob({ registeredBy: 'anonymous', registeredAt: NOW - ANONYMOUS_ENTRY_KEPT_MS + 1 });
    const old = runtimeJob({ registeredBy: 'anonymous', registeredAt: NOW - ANONYMOUS_ENTRY_KEPT_MS });

    expect(() => register([...kept, ...young, almost], visitor)).toThrow('Anonymous callers together');
    expect(removeDynamic).not.toHaveBeenCalled();
    register([...kept, ...young, old], visitor);
    expect(removeDynamic.mock.calls).toEqual([[old.name]]);
  });

  it('does not count the entries of the host among those of anonymous callers', () => {
    expect(() => register(entriesOf({}, 2 * MAX_RUNTIME_ENTRIES_PER_CALLER), visitor)).not.toThrow();
  });
});

describe('a workflow registered at runtime', () => {
  @Job({ name: 'open', inputSchema: {}, outputSchema: {} })
  class OpenJob extends JobContext {
    async execute() {
      return {};
    }
  }
  @App({ id: 'desk', name: 'Desk', jobs: [OpenJob] })
  class DeskApp {}
  const config = {
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    jobs: { enabled: true, allowDynamicRegistration: true },
  };
  const definition = { name: 'tidy', steps: [{ id: 'open', jobName: 'open' }] };

  it('is listed for its registrant, and runs for them', async () => {
    const server: DirectMcpServer = await FrontMcpInstance.createDirect(config);
    try {
      const authContext = { user: { sub: 'ada', iss: ISSUER } };
      await server.callTool('register_workflow', definition, { authContext });

      const listed = await server.callTool('list_workflows', {}, { authContext });
      expect(listed.structuredContent).toMatchObject({ workflows: [{ name: 'tidy' }], count: 1 });
      const run = await server.callTool('execute_workflow', { name: 'tidy' }, { authContext });
      expect(run.structuredContent).toMatchObject({ state: 'completed' });
    } finally {
      await server.dispose();
    }
  });

  it('runs on a public server whose requests have no session', async () => {
    const server = await createTestFetchServer({ ...config, auth: { mode: 'public' } });
    try {
      const call = async (name: string, args: Record<string, unknown>) =>
        (await rpc20260728(server.handler, 'tools/call', { name, arguments: args })).message.result;
      await call('register_workflow', definition);

      expect(await call('list_workflows', {})).toMatchObject({ structuredContent: { count: 1 } });
      expect(await call('execute_workflow', { name: 'tidy' })).toMatchObject({
        structuredContent: { state: 'completed' },
      });
    } finally {
      await disposeServers([server]);
    }
  });
});
