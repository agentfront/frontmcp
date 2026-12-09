/**
 * E2E: `auth.reopenEndedSessions: false` in public mode.
 *
 * An initialize that presents the id of a session ended with DELETE gets a new session, and the
 * ended id keeps answering 404. The server reads the option from REMEMBER_E2E_REOPEN_ENDED.
 */
import { expect, test } from '@frontmcp/testing';

import { callTool, endSession, initialize } from './remember-http-session.helpers';

test.describe('Public mode with reopenEndedSessions false', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remember/src/main.ts',
    project: 'demo-e2e-remember',
    publicMode: true,
    env: { REMEMBER_E2E_REOPEN_ENDED: 'false' },
  });

  test('an initialize with an ended session id gets a new session, and the ended id stays refused', async ({
    server,
  }) => {
    const base = server.info.baseUrl;
    const { sessionId } = await initialize(base);
    await callTool(base, sessionId, 'remember-value', { key: 'draft', value: 'first draft' });
    expect(await endSession(base, sessionId)).toBe(204);

    const next = await initialize(base, sessionId);
    const endedAfterwards = await callTool(base, sessionId, 'recall-value', { key: 'draft' });
    const recalledInNew = await callTool(base, next.sessionId, 'recall-value', { key: 'draft' });

    expect(next.status).toBe(200);
    expect(next.sessionId).toBeTruthy();
    expect(next.sessionId).not.toBe(sessionId);
    expect(endedAfterwards.status).toBe(404);
    expect(recalledInNew.output?.['found']).toBe(false);
  });

  test('a repeated initialize of a session that was not ended keeps it', async ({ server }) => {
    const base = server.info.baseUrl;
    const { sessionId } = await initialize(base);
    await callTool(base, sessionId, 'remember-value', { key: 'theme', value: 'dark' });

    const again = await initialize(base, sessionId);
    const recalled = await callTool(base, sessionId, 'recall-value', { key: 'theme' });

    expect(again.sessionId).toBe(sessionId);
    expect(recalled.output?.['value']).toBe('dark');
  });
});
