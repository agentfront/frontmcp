/**
 * With `auth.tenant`, a 2026-07-28 task belongs to the caller's tenant too: the same user (same issuer and `sub`)
 * signed in under another tenant neither sees nor cancels it.
 */
import { expect, test } from '@frontmcp/testing';

import { mcpStatelessFetch } from './helpers/mcp-stateless-client';

const JWT_SECRET = 'protocol-2026-tasks-e2e-secret-0123456789';
const TASKS_EXT = { extensions: { 'io.modelcontextprotocol/tasks': {} } };

test.describe('protocol 2026-07-28 — tasks with auth.tenant', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-protocol-20260728/src/main-tasks.ts',
    project: 'demo-e2e-protocol-20260728',
    env: { JWT_SECRET, TASKS_E2E_TENANT_CLAIM: 'org_id' },
  });

  test('hides a task from the same user in another tenant', async ({ server, auth }) => {
    const acme = await auth.createToken({ sub: 'nour', scopes: ['anonymous'], claims: { org_id: 'acme' } });
    const globex = await auth.createToken({ sub: 'nour', scopes: ['anonymous'], claims: { org_id: 'globex' } });
    const created = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 1,
      params: { name: 'slow-job', arguments: { label: 'acme' } },
      clientCapabilities: TASKS_EXT,
      headers: { authorization: `Bearer ${acme}` },
    });
    const taskId = created.json().result.task.taskId as string;

    for (const method of ['tasks/get', 'tasks/cancel']) {
      const other = await mcpStatelessFetch(server.info.baseUrl, {
        method,
        id: 2,
        params: { taskId },
        clientCapabilities: TASKS_EXT,
        headers: { authorization: `Bearer ${globex}` },
      });
      expect(other.json().error?.message).toBe('Task not found');
    }

    const own = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tasks/get',
      id: 3,
      params: { taskId },
      clientCapabilities: TASKS_EXT,
      headers: { authorization: `Bearer ${acme}` },
    });
    expect(own.json().result.taskId).toBe(taskId);
  });

  test('keeps a task to the user who started it, though another user signed in through the same client', async ({
    server,
    auth,
  }) => {
    const client = { org_id: 'acme', azp: 'shared-desktop-client', client_id: 'shared-desktop-client' };
    const nour = await auth.createToken({ sub: 'nour', scopes: ['anonymous'], claims: client });
    const omar = await auth.createToken({ sub: 'omar', scopes: ['anonymous'], claims: client });
    const created = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 4,
      params: { name: 'slow-job', arguments: { label: 'nour' } },
      clientCapabilities: TASKS_EXT,
      headers: { authorization: `Bearer ${nour}` },
    });
    const taskId = created.json().result.task.taskId as string;

    const other = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tasks/get',
      id: 5,
      params: { taskId },
      clientCapabilities: TASKS_EXT,
      headers: { authorization: `Bearer ${omar}` },
    });
    expect(other.json().error?.message).toBe('Task not found');
  });

  test('refuses a task request whose Mcp-Name header names another task, and needs none', async ({ server, auth }) => {
    const nour = await auth.createToken({ sub: 'nour', scopes: ['anonymous'], claims: { org_id: 'acme' } });
    const poll = (taskId: string, headers: Record<string, string> = {}) =>
      mcpStatelessFetch(server.info.baseUrl, {
        method: 'tasks/get',
        id: 6,
        params: { taskId },
        clientCapabilities: TASKS_EXT,
        headers: { authorization: `Bearer ${nour}`, ...headers },
      });
    const created = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 7,
      params: { name: 'slow-job', arguments: { label: 'nour' } },
      clientCapabilities: TASKS_EXT,
      headers: { authorization: `Bearer ${nour}` },
    });
    const taskId = created.json().result.task.taskId as string;

    expect((await poll(taskId, { 'mcp-name': 'another-task' })).status).toBe(400);
    expect((await poll(taskId, { 'mcp-name': taskId })).json().result.taskId).toBe(taskId);
    expect((await poll(taskId)).json().result.taskId).toBe(taskId);
  });
});
