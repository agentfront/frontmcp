import 'reflect-metadata';

import { type ScopeEntry } from '../../common';
import { STATELESS_SESSION_ID } from '../../transport/transport.types';
import { mayAccessRun, mayChangeRuntimeEntry, registrantOf } from '../job-run-access';
import { type JobRunRecord } from '../store/job-state.interface';

const scope = { authoritiesContextBuilder: undefined, jobs: undefined } as unknown as ScopeEntry;

/** A stateless request of a signed-in caller whose token names no subject. */
const statelessCaller = (client: string) => ({ sessionId: STATELESS_SESSION_ID, user: { client } });

describe('job runs started over the stateless transport by a caller without a subject', () => {
  it('are not reachable by another stateless caller', async () => {
    const run = { runId: 'run-1', jobName: 'export', sessionId: STATELESS_SESSION_ID } as JobRunRecord;

    await expect(mayAccessRun(scope, run, 'read', statelessCaller('b'))).resolves.toBe(false);
    await expect(mayAccessRun(scope, run, 'delete', statelessCaller('b'))).resolves.toBe(false);
  });

  it('give a runtime entry no session owner another stateless caller would match', async () => {
    const owner = registrantOf(statelessCaller('a'), undefined);

    expect(owner).toEqual({});
    await expect(
      mayChangeRuntimeEntry(
        scope,
        { owner: { ownerSessionId: STATELESS_SESSION_ID }, permissions: undefined },
        'update',
        statelessCaller('b'),
      ),
    ).resolves.toBe(false);
  });

  it('still match the session of a caller that has one', async () => {
    const run = { runId: 'run-1', jobName: 'export', sessionId: 'session-a' } as JobRunRecord;

    await expect(mayAccessRun(scope, run, 'read', { sessionId: 'session-a' })).resolves.toBe(true);
    await expect(mayAccessRun(scope, run, 'read', { sessionId: 'session-b' })).resolves.toBe(false);
  });
});
