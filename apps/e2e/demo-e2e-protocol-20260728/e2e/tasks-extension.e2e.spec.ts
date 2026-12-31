/**
 * `io.modelcontextprotocol/tasks` extension — SEP-2663.
 *
 * Tasks left the core protocol and were redesigned: polling `tasks/get`
 * replaces the blocking `tasks/result`, `tasks/update` feeds a paused task,
 * `tasks/list` is gone, and a task handle is returned unsolicited whenever the
 * CLIENT declares the extension.
 */
import { expect, test } from '@frontmcp/testing';

import {
  HEADER_MISMATCH,
  mcpStatelessFetch,
  METHOD_NOT_FOUND,
  MISSING_REQUIRED_CLIENT_CAPABILITY,
  openMcpStatelessStream,
  type InputRequest,
  type TaskWire,
} from './helpers/mcp-stateless-client';

const JWT_SECRET = 'protocol-2026-tasks-e2e-secret-0123456789';
const TASKS_EXT = { extensions: { 'io.modelcontextprotocol/tasks': {} } };

/** Poll `tasks/get` until the task leaves `working`, or time out. */
async function pollUntil(
  baseUrl: string,
  token: string,
  taskId: string,
  predicate: (task: TaskWire) => boolean,
  timeoutMs = 15_000,
): Promise<TaskWire> {
  const deadline = Date.now() + timeoutMs;
  let last: TaskWire | undefined;
  let id = 9000;
  while (Date.now() < deadline) {
    const res = await mcpStatelessFetch(baseUrl, {
      method: 'tasks/get',
      id: id++,
      params: { taskId },
      clientCapabilities: TASKS_EXT,
      headers: { authorization: `Bearer ${token}` },
    });
    last = res.json().result;
    if (last && predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Task never satisfied predicate. Last state: ${JSON.stringify(last)}`);
}

test.describe('protocol 2026-07-28 — tasks extension', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-protocol-20260728/src/main-tasks.ts',
    project: 'demo-e2e-protocol-20260728',
    env: { JWT_SECRET },
  });

  test('advertises the extension in server/discover', async ({ server, auth }) => {
    const token = await auth.createToken({ sub: 'user-discover', scopes: ['anonymous'] });
    const res = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'server/discover',
      id: 1,
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.json().result.capabilities.extensions['io.modelcontextprotocol/tasks']).toBeDefined();
  });

  test('refuses a request about a task whose Mcp-Name is missing or names another one', async ({ server, auth }) => {
    const authorization = `Bearer ${await auth.createToken({ sub: 'user-name', scopes: ['anonymous'] })}`;
    for (const method of ['tasks/get', 'tasks/update', 'tasks/cancel']) {
      for (const name of [null, 'another-task']) {
        const res = await mcpStatelessFetch(server.info.baseUrl, {
          method,
          id: 1,
          params: { taskId: 'task-1', inputResponses: {} },
          clientCapabilities: TASKS_EXT,
          headers: { authorization, 'mcp-name': name },
        });
        expect([method, name, res.status, res.json().error.code]).toEqual([method, name, 400, HEADER_MISMATCH]);
      }
    }
  });

  test("tells of the caller's own task on subscriptions/listen, until its result", async ({ server, auth }) => {
    const headersOf = async (sub: string) => ({
      authorization: `Bearer ${await auth.createToken({ sub, scopes: ['anonymous'] })}`,
    });
    const headers = await headersOf('user-listen');
    const created = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 2,
      params: { name: 'slow-job', arguments: { label: 'listen' } },
      clientCapabilities: TASKS_EXT,
      headers,
    });
    const { taskId } = created.json().result;
    const listen = (listenerHeaders: Record<string, string>) =>
      openMcpStatelessStream(server.info.baseUrl, {
        method: 'subscriptions/listen',
        id: 'tasks',
        params: { notifications: { taskIds: [taskId] } },
        clientCapabilities: TASKS_EXT,
        headers: listenerHeaders,
      });

    const mine = await listen(headers);
    const theirs = await listen(await headersOf('user-other'));
    try {
      const acknowledged = 'notifications/subscriptions/acknowledged';
      const ofOther = await theirs.waitFor((message) => message.method === acknowledged);
      expect(ofOther.params.notifications).toEqual({});
      const ofMine = await mine.waitFor((message) => message.method === acknowledged);
      expect(ofMine.params.notifications).toEqual({ taskIds: [taskId] });

      const done = await mine.waitFor((message) => message.params?.status === 'completed');
      expect(done).toMatchObject({
        method: 'notifications/tasks',
        params: { taskId, result: { content: expect.any(Array) } },
      });
      expect(theirs.received()).toHaveLength(1);
    } finally {
      mine.close();
      theirs.close();
    }
  });

  test('reads a task once for all streams of its caller', async ({ server, auth }) => {
    const headers = { authorization: `Bearer ${await auth.createToken({ sub: 'user-many', scopes: ['anonymous'] })}` };
    const call = async (name: string, args: Record<string, unknown>, clientCapabilities = {}) => {
      const params = { name, arguments: args };
      const res = await mcpStatelessFetch(server.info.baseUrl, {
        method: 'tools/call',
        id: 2,
        params,
        clientCapabilities,
        headers,
      });
      return res.json().result;
    };
    await call('store-reads', {});
    const { taskId } = await call('slow-job', { delayMs: 3_000 }, TASKS_EXT);
    const streams = await Promise.all(
      Array.from({ length: 20 }, (_, id) =>
        openMcpStatelessStream(server.info.baseUrl, {
          method: 'subscriptions/listen',
          id: `many-${id}`,
          params: { notifications: { taskIds: [taskId] } },
          clientCapabilities: TASKS_EXT,
          headers,
        }),
      ),
    );
    try {
      await Promise.all(streams.map((s) => s.waitFor((message) => message.params?.status === 'working')));
      await call('store-reads', {});
      await Promise.all(streams.map((s) => s.waitFor((message) => message.params?.status === 'completed')));
      // Twice a second for up to 3 seconds, not twice a second for each of the 20 streams
      expect((await call('store-reads', {})).structuredContent.reads).toBeLessThan(20);
    } finally {
      for (const stream of streams) stream.close();
    }
  });

  test('returns resultType "task" when the client declares the extension', async ({ server, auth }) => {
    const token = await auth.createToken({ sub: 'user-create', scopes: ['anonymous'] });
    const res = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 2,
      params: { name: 'slow-job', arguments: { label: 'build' } },
      clientCapabilities: TASKS_EXT,
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    const { result, error } = res.json();
    expect(error).toBeUndefined();
    expect(result.resultType).toBe('task');
    expect(result.taskId).toEqual(expect.any(String));
    expect(result.status).toBe('working');
  });

  test('uses the 2026 field names on the task handle', async ({ server, auth }) => {
    const token = await auth.createToken({ sub: 'user-fields', scopes: ['anonymous'] });
    const res = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 3,
      params: { name: 'slow-job', arguments: {} },
      clientCapabilities: TASKS_EXT,
      headers: { authorization: `Bearer ${token}` },
    });

    const task = res.json().result;
    // Renamed from `ttl` / `pollInterval` in the 2025-11-25 core protocol.
    expect(typeof task.ttlMs).toBe('number');
    expect(typeof task.pollIntervalMs).toBe('number');
    expect(task.ttl).toBeUndefined();
    expect(task.pollInterval).toBeUndefined();
  });

  test('runs inline when the client did NOT declare the extension', async ({ server, auth }) => {
    const token = await auth.createToken({ sub: 'user-inline', scopes: ['anonymous'] });
    const res = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 4,
      params: { name: 'slow-job', arguments: { label: 'inline' } },
      clientCapabilities: {},
      headers: { authorization: `Bearer ${token}` },
    });

    // Never hand a task to a client that cannot poll for it.
    const { result } = res.json();
    expect(result.resultType).toBe('complete');
    expect(JSON.stringify(result.structuredContent ?? result.content)).toContain('inline');
  });

  test('polls to completion via tasks/get and carries the result', async ({ server, auth }) => {
    const token = await auth.createToken({ sub: 'user-poll', scopes: ['anonymous'] });
    const created = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 5,
      params: { name: 'slow-job', arguments: { label: 'polled' } },
      clientCapabilities: TASKS_EXT,
      headers: { authorization: `Bearer ${token}` },
    });

    const { taskId } = created.json().result;
    const done = await pollUntil(server.info.baseUrl, token, taskId, (t) => t.status === 'completed');

    expect(done.status).toBe('completed');
    expect(JSON.stringify(done.result)).toContain('polled');
  });

  test('requires the extension to call tasks/get', async ({ server, auth }) => {
    const token = await auth.createToken({ sub: 'user-nocap', scopes: ['anonymous'] });
    const res = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tasks/get',
      id: 6,
      params: { taskId: 'whatever' },
      clientCapabilities: {},
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(400);
    expect(res.json().error.code).toBe(MISSING_REQUIRED_CLIENT_CAPABILITY);
  });

  test('hides another principal’s task behind the same not-found error', async ({ server, auth }) => {
    const owner = await auth.createToken({ sub: 'user-owner', scopes: ['anonymous'] });
    const stranger = await auth.createToken({ sub: 'user-stranger', scopes: ['anonymous'] });

    const created = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 7,
      params: { name: 'slow-job', arguments: {} },
      clientCapabilities: TASKS_EXT,
      headers: { authorization: `Bearer ${owner}` },
    });
    const { taskId } = created.json().result;

    const res = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tasks/get',
      id: 8,
      params: { taskId },
      clientCapabilities: TASKS_EXT,
      headers: { authorization: `Bearer ${stranger}` },
    });

    // A task id must not become an existence oracle across principals.
    expect(res.json().error.message).toBe('Task not found');
  });

  test('tasks/list and tasks/result are gone', async ({ server, auth }) => {
    const token = await auth.createToken({ sub: 'user-removed', scopes: ['anonymous'] });
    for (const [index, method] of ['tasks/list', 'tasks/result'].entries()) {
      const res = await mcpStatelessFetch(server.info.baseUrl, {
        method,
        id: 10 + index,
        params: { taskId: 'x' },
        clientCapabilities: TASKS_EXT,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(404);
      expect(res.json().error.code).toBe(METHOD_NOT_FOUND);
    }
  });

  test('cancels a task', async ({ server, auth }) => {
    const token = await auth.createToken({ sub: 'user-cancel', scopes: ['anonymous'] });
    const created = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 12,
      params: { name: 'slow-job', arguments: { delayMs: 3000 } },
      clientCapabilities: TASKS_EXT,
      headers: { authorization: `Bearer ${token}` },
    });
    const { taskId } = created.json().result;

    const cancelled = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tasks/cancel',
      id: 13,
      params: { taskId },
      clientCapabilities: TASKS_EXT,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(cancelled.json().error).toBeUndefined();

    const state = await pollUntil(server.info.baseUrl, token, taskId, (t) => t.status === 'cancelled');
    expect(state.status).toBe('cancelled');
  });

  test.describe('mid-flight input', () => {
    test('parks the task in input_required with pending inputRequests', async ({ server, auth }) => {
      const token = await auth.createToken({ sub: 'user-input', scopes: ['anonymous'] });
      const created = await mcpStatelessFetch(server.info.baseUrl, {
        method: 'tools/call',
        id: 14,
        params: { name: 'approve-job', arguments: { change: 'deploy v2' } },
        clientCapabilities: { ...TASKS_EXT, elicitation: { form: {} } },
        headers: { authorization: `Bearer ${token}` },
      });

      const { taskId } = created.json().result;
      const paused = await pollUntil(server.info.baseUrl, token, taskId, (t) => t.status === 'input_required');

      const entries = Object.entries(paused.inputRequests ?? {});
      expect(entries.length).toBeGreaterThan(0);
      const [, request] = entries[0] as [string, InputRequest];
      expect(request.method).toBe('elicitation/create');
      expect(request.params.message).toContain('deploy v2');
    });

    test('resumes and completes after tasks/update', async ({ server, auth }) => {
      const token = await auth.createToken({ sub: 'user-resume', scopes: ['anonymous'] });
      const created = await mcpStatelessFetch(server.info.baseUrl, {
        method: 'tools/call',
        id: 15,
        params: { name: 'approve-job', arguments: { change: 'deploy v3' } },
        clientCapabilities: { ...TASKS_EXT, elicitation: { form: {} } },
        headers: { authorization: `Bearer ${token}` },
      });
      const { taskId } = created.json().result;

      const paused = await pollUntil(server.info.baseUrl, token, taskId, (t) => t.status === 'input_required');
      const [key] = Object.keys(paused.inputRequests);

      const updated = await mcpStatelessFetch(server.info.baseUrl, {
        method: 'tasks/update',
        id: 16,
        params: { taskId, inputResponses: { [key]: { action: 'accept', content: { approved: true } } } },
        clientCapabilities: { ...TASKS_EXT, elicitation: { form: {} } },
        headers: { authorization: `Bearer ${token}` },
      });
      expect(updated.json().error).toBeUndefined();

      const done = await pollUntil(server.info.baseUrl, token, taskId, (t) => t.status === 'completed');
      expect(JSON.stringify(done.result)).toContain('"approved":true');
    });

    test('answers another principal’s tasks/update with Task not found and leaves the task waiting', async ({
      server,
      auth,
    }) => {
      const owner = await auth.createToken({ sub: 'user-update-owner', scopes: ['anonymous'] });
      const stranger = await auth.createToken({ sub: 'user-update-stranger', scopes: ['anonymous'] });
      const created = await mcpStatelessFetch(server.info.baseUrl, {
        method: 'tools/call',
        id: 19,
        params: { name: 'approve-job', arguments: { change: 'deploy v4' } },
        clientCapabilities: { ...TASKS_EXT, elicitation: { form: {} } },
        headers: { authorization: `Bearer ${owner}` },
      });
      const { taskId } = created.json().result;
      const paused = await pollUntil(server.info.baseUrl, owner, taskId, (t) => t.status === 'input_required');
      const [key] = Object.keys(paused.inputRequests);

      const refused = await mcpStatelessFetch(server.info.baseUrl, {
        method: 'tasks/update',
        id: 20,
        params: { taskId, inputResponses: { [key]: { action: 'accept', content: { approved: true } } } },
        clientCapabilities: { ...TASKS_EXT, elicitation: { form: {} } },
        headers: { authorization: `Bearer ${stranger}` },
      });

      expect(refused.status).toBe(200);
      expect(refused.json().error).toEqual({ code: -32602, message: 'Task not found' });
      const state = await pollUntil(server.info.baseUrl, owner, taskId, (t) => t.status === 'input_required');
      expect(Object.keys(state.inputRequests)).toEqual([key]);
    });

    test('ignores an answer that a finished task does not wait for', async ({ server, auth }) => {
      const token = await auth.createToken({ sub: 'user-badupdate', scopes: ['anonymous'] });
      const created = await mcpStatelessFetch(server.info.baseUrl, {
        method: 'tools/call',
        id: 17,
        params: { name: 'slow-job', arguments: {} },
        clientCapabilities: TASKS_EXT,
        headers: { authorization: `Bearer ${token}` },
      });
      const { taskId } = created.json().result;
      await pollUntil(server.info.baseUrl, token, taskId, (t) => t.status === 'completed');

      const res = await mcpStatelessFetch(server.info.baseUrl, {
        method: 'tasks/update',
        id: 18,
        params: { taskId, inputResponses: { 'elicitation-1': { action: 'accept' } } },
        clientCapabilities: TASKS_EXT,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.json().result).toMatchObject({ resultType: 'complete' });
      expect((await pollUntil(server.info.baseUrl, token, taskId, () => true)).status).toBe('completed');
    });

    test('refuses tasks/update without inputResponses as invalid params and leaves the task waiting', async ({
      server,
      auth,
    }) => {
      const token = await auth.createToken({ sub: 'user-update-no-answers', scopes: ['anonymous'] });
      const created = await mcpStatelessFetch(server.info.baseUrl, {
        method: 'tools/call',
        id: 21,
        params: { name: 'approve-job', arguments: { change: 'deploy v5' } },
        clientCapabilities: { ...TASKS_EXT, elicitation: { form: {} } },
        headers: { authorization: `Bearer ${token}` },
      });
      const { taskId } = created.json().result;
      await pollUntil(server.info.baseUrl, token, taskId, (t) => t.status === 'input_required');

      const refused = await mcpStatelessFetch(server.info.baseUrl, {
        method: 'tasks/update',
        id: 22,
        params: { taskId },
        clientCapabilities: { ...TASKS_EXT, elicitation: { form: {} } },
        headers: { authorization: `Bearer ${token}` },
      });

      expect(refused.status).toBe(200);
      expect(refused.json().error).toEqual({ code: -32602, message: 'inputResponses is required' });
      await pollUntil(server.info.baseUrl, token, taskId, (t) => t.status === 'input_required');
    });
  });
});
