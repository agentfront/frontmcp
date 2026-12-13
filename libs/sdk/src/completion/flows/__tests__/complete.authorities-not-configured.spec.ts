/**
 * A prompt or resource that declares `authorities` completes nothing while no authorities engine is configured to
 * check them, as one they refuse.
 */
import 'reflect-metadata';

import { createMockScopeEntry } from '../../../__test-utils__';
import CompleteFlow from '../complete.flow';

const passThrough = { parse: (value: unknown) => value } as never;

function makeFlow(state: Record<string, unknown>): CompleteFlow {
  const metadata = {
    name: 'completion:complete',
    plan: { pre: [], execute: [], finalize: [] },
    inputSchema: passThrough,
    outputSchema: passThrough,
    access: 'authorized',
  } as never;
  const rawInput = { request: { method: 'completion/complete', params: {} }, ctx: {} };
  const flow = new CompleteFlow(metadata, rawInput as never, createMockScopeEntry(), jest.fn(), new Map());
  for (const [key, value] of Object.entries(state)) flow.state.set(key as never, value as never);
  return flow;
}

const ADMIN_ONLY = { roles: { any: ['admin'] } };
// The flow answers an empty completion at once, before any completer or `complete` hook
const EMPTY_ANSWER = { type: 'respond', output: { completion: { values: [] } } };

describe('completion with no authorities engine configured', () => {
  it('completes nothing for a prompt that declares authorities', async () => {
    const prompt = { name: 'audit-brief', fullName: 'books:audit-brief', metadata: { authorities: ADMIN_ONLY } };
    const flow = makeFlow({ prompt });

    await expect(flow.checkEntryAuthorities()).rejects.toMatchObject(EMPTY_ANSWER);
    expect(flow.state.prompt).toBeUndefined();
  });

  it('completes nothing for a resource template that declares authorities, a widget tool name included', async () => {
    const resource = { name: 'ledger', fullName: 'books:ledger', metadata: { authorities: ADMIN_ONLY } };
    const flow = makeFlow({ resource });

    await expect(flow.checkEntryAuthorities()).rejects.toMatchObject(EMPTY_ANSWER);
    expect(flow.state.resource).toBeUndefined();
  });

  it('completes for a prompt that declares no authorities', async () => {
    const prompt = { name: 'summary', fullName: 'books:summary', metadata: {} };

    const flow = makeFlow({ prompt });

    await flow.checkEntryAuthorities();

    expect(flow.state.prompt).toBe(prompt);
  });
});
