/**
 * E2E: a session's Remember memory ends with the session.
 *
 * After DELETE, an initialize that presents the same session id still opens it again by default
 * (#474), but the session memory the ended session kept is gone.
 */
import { expect, test } from '@frontmcp/testing';

import { callTool, endSession, initialize } from './remember-http-session.helpers';

test.describe('Remember memory when a session ends', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remember/src/main.ts',
    project: 'demo-e2e-remember',
    publicMode: true,
  });

  test('a session id opened again after DELETE does not recall the memory of the ended session', async ({ server }) => {
    const base = server.info.baseUrl;
    const { sessionId } = await initialize(base);
    const stored = await callTool(base, sessionId, 'remember-value', { key: 'draft', value: 'first draft' });
    expect(stored.output?.['success']).toBe(true);

    expect(await endSession(base, sessionId)).toBe(204);
    const reopened = await initialize(base, sessionId);
    const recalled = await callTool(base, sessionId, 'recall-value', { key: 'draft' });

    expect(reopened.status).toBe(200);
    expect(reopened.sessionId).toBe(sessionId);
    expect(recalled.status).toBe(200);
    expect(recalled.output?.['found']).toBe(false);
  });

  test("ending one session keeps another session's memory", async ({ server }) => {
    const base = server.info.baseUrl;
    const ending = await initialize(base);
    const staying = await initialize(base);
    await callTool(base, ending.sessionId, 'remember-value', { key: 'note', value: 'ending' });
    await callTool(base, staying.sessionId, 'remember-value', { key: 'note', value: 'staying' });

    expect(await endSession(base, ending.sessionId)).toBe(204);
    const recalled = await callTool(base, staying.sessionId, 'recall-value', { key: 'note' });

    expect(recalled.output?.['found']).toBe(true);
    expect(recalled.output?.['value']).toBe('staying');
  });

  test('a session recalls its memory until it ends', async ({ server }) => {
    const base = server.info.baseUrl;
    const { sessionId } = await initialize(base);
    await callTool(base, sessionId, 'remember-value', { key: 'theme', value: 'dark' });

    const recalled = await callTool(base, sessionId, 'recall-value', { key: 'theme' });

    expect(recalled.output?.['found']).toBe(true);
    expect(recalled.output?.['value']).toBe('dark');
  });
});
