/** `setAuthInfo()` of a `connect()` client: the client goes on, and a caller finds its session again. */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { type McpServer } from '@frontmcp/protocol';
import { Client } from '@frontmcp/protocol/client';

import { Agent, AgentContext, App, Job, JobContext, LogLevel, Tool, ToolContext } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { createInMemoryServer, type InMemoryServerResult } from '../in-memory-server';

/** What a call waits for once it runs, and what says that it does. */
const running = { until: Promise.resolve(), hasStarted: () => undefined as void };

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    running.hasStarted();
    await running.until;
    return { sub: this.auth.user.sub, sessionId: this.context.sessionId };
  }
}

@Tool({ name: 'import', inputSchema: {} })
class ImportTool extends ToolContext {
  async execute() {
    running.hasStarted();
    await running.until;
    await this.progress(1, 2, 'saving');
    await this.notify('saving');
    return { done: true };
  }
}

@Agent({
  name: 'importer',
  inputSchema: {},
  llm: { adapter: { completion: async () => ({ content: 'done', finishReason: 'stop' as const }) } },
})
class ImporterAgent extends AgentContext {
  override async execute(_input: Record<string, never>) {
    running.hasStarted();
    await running.until;
    await this.progress(1, 2, 'saving');
    await this.notify('saving');
    return { done: true };
  }
}

@Job({ name: 'import_all', inputSchema: {}, outputSchema: { done: z.boolean() } })
class ImportJob extends JobContext {
  async execute() {
    running.hasStarted();
    await running.until;
    await this.progress(1, 2, 'saving');
    return { done: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [WhoAmITool, ImportTool], agents: [ImporterAgent], jobs: [ImportJob] })
class DeskApp {}

describe('setAuthInfo of an in-process client', () => {
  let scope: Scope;
  let server: InMemoryServerResult;
  let client: Client;
  /** A client of the same session over a network */
  const network = { notification: jest.fn().mockResolvedValue(undefined), request: jest.fn() } as never as McpServer & {
    notification: jest.Mock;
  };

  const signedIn = (sub: string, token = `token-of-${sub}`) => ({ token, user: { iss: 'https://idp.example', sub } });
  const whoAmI = async () =>
    (await client.callTool({ name: 'whoami', arguments: {} })).structuredContent as { sub: string; sessionId: string };

  beforeEach(async () => {
    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'set-auth-info', version: '1.0.0' },
      apps: [DeskApp],
      jobs: { enabled: true },
      logging: { level: LogLevel.Off },
    });
    scope = instance.getScopes()[0] as Scope;
    server = await createInMemoryServer(scope, { sessionId: 'desk-session', authInfo: signedIn('ada') });
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(server.clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
    await scope.dispose();
  });

  it('keeps the session when the same caller has a new token', async () => {
    server.setAuthInfo(signedIn('ada', 'renewed'));

    expect(await whoAmI()).toEqual({ sub: 'ada', sessionId: 'desk-session' });
  });

  it("keeps the session of a user of the server's own, named with its issuer or without one", async () => {
    server.setAuthInfo({ user: { sub: 'bob' } as never });
    const { sessionId } = await whoAmI();
    server.setAuthInfo({ user: { sub: 'bob', iss: scope.auth.issuer } });

    expect(await whoAmI()).toEqual({ sub: 'bob', sessionId });
  });

  it('serves another caller, and the caller before in its session once it is set again', async () => {
    server.setAuthInfo(signedIn('bob'));
    expect((await whoAmI()).sub).toBe('bob');
    server.setAuthInfo(signedIn('ada'));

    expect(await whoAmI()).toEqual({ sub: 'ada', sessionId: 'desk-session' });
  });

  it('leaves a call that runs to the caller it started for', async () => {
    let finish = () => undefined as void;
    const started = new Promise<void>((resolve) => (running.hasStarted = resolve));
    running.until = new Promise<void>((resolve) => (finish = resolve));

    const call = whoAmI();
    await started;
    server.setAuthInfo(signedIn('bob'));
    finish();

    expect(await call).toEqual({ sub: 'ada', sessionId: 'desk-session' });
    expect((await whoAmI()).sub).toBe('bob');
  });

  describe.each([
    ['a tool', { name: 'import', arguments: {} }, ['saving', 'notifications/message']],
    ['an agent', { name: 'invoke_importer', arguments: {} }, ['saving', 'notifications/message']],
    ['a job that runs in the call', { name: 'execute_job', arguments: { name: 'import_all' } }, ['saving']],
  ])('sends what %s reports', (_what, request, reported) => {
    it.each([
      [
        'to the client that called while another connection has its session',
        () => scope.notifications.registerServer('desk-session', network),
        reported,
      ],
      ['to nobody once the client serves another caller', () => server.setAuthInfo(signedIn('bob')), []],
    ])('%s', async (_to, change, expected) => {
      const received = jest.fn();
      client.fallbackNotificationHandler = async ({ method }) => received(method);
      await client.setLoggingLevel('info');
      let finish = () => undefined as void;
      const started = new Promise<void>((resolve) => (running.hasStarted = resolve));
      running.until = new Promise<void>((resolve) => (finish = resolve));

      const call = client.callTool(request, undefined, { onprogress: ({ message }) => received(message) });
      await started;
      change();
      finish();

      expect(JSON.stringify((await call).structuredContent)).toContain('"done":true');
      expect(received.mock.calls.flat()).toEqual(expected);
      expect(network.notification).not.toHaveBeenCalled();
    });
  });

  it('gives the first caller it names the session of a client that named nobody', async () => {
    const anonymous = await createInMemoryServer(scope, { sessionId: 'open-session' });
    const other = new Client({ name: 'test-client', version: '1.0.0' });
    await other.connect(anonymous.clientTransport);
    anonymous.setAuthInfo(signedIn('ada'));

    const { structuredContent } = await other.callTool({ name: 'whoami', arguments: {} });

    expect(structuredContent).toEqual({ sub: 'ada', sessionId: 'open-session' });
    await other.close();
    await anonymous.close();
  });

  it('still sends the client what changes, and stops when it closes', async () => {
    const changed = jest.fn();
    client.fallbackNotificationHandler = async ({ method }) => changed(method);
    server.setAuthInfo(signedIn('bob'));

    scope.notifications.broadcastNotification('notifications/tools/list_changed');
    await whoAmI();
    expect(changed).toHaveBeenCalledWith('notifications/tools/list_changed');

    await server.close();
    expect(scope.notifications.serverCount).toBe(0);
  });
});
