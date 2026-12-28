/**
 * A request to a persistent session (a Durable Object's) is known to belong to it, as a request to a session on Node
 * is: what is kept per session is found again with the next request, and released when the owner ends the session.
 */
import 'reflect-metadata';

import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  type TestFetchServer,
  type TestJwtIssuer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import {
  App,
  Channel,
  ChannelContext,
  Provider,
  ProviderScope,
  Skill,
  SkillContext,
  Tool,
  ToolContext,
  type ChannelNotification,
  type OnSessionEnd,
} from '../../common';
import { type FrontMcpContext } from '../../context/frontmcp-context';
import { FRONTMCP_CONTEXT } from '../../context/frontmcp-context.provider';
import { type Scope } from '../../scope/scope.instance';
import { buildScopedServerOptions } from '../build-scoped-server-options';
import { runHttpRequestFlowWeb } from '../web-fetch-handler';
import { buildPersistentWebStandardMcp, runWebStandardMcp, type WebStandardMcpPair } from '../web-standard-mcp';

const PROTOCOL = '2025-06-18';
const SESSION_ID = 'known-session';

let countersBuilt = 0;

@Provider({ name: 'counter', scope: ProviderScope.CONTEXT })
class CounterProvider {
  readonly number = ++countersBuilt;
}

/** Holds the context of one request, so each request gets its own. */
class RequestNotes {
  constructor(readonly context: FrontMcpContext) {}
}

const requestNotesProvider = {
  name: 'request-notes',
  provide: RequestNotes,
  scope: ProviderScope.CONTEXT,
  inject: () => [FRONTMCP_CONTEXT] as const,
  useFactory: (context: FrontMcpContext) => new RequestNotes(context),
};

const replies: Array<{ text: string; meta?: Record<string, string> }> = [];

@Channel({ name: 'support', source: { type: 'manual' }, twoWay: true })
class SupportChannel extends ChannelContext {
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    return { content: String(payload) };
  }

  override async onReply(text: string, meta?: Record<string, string>): Promise<void> {
    replies.push({ text, meta });
  }
}

let endSession: (sessionId: string) => void | Promise<void> = () => undefined;

@Provider({ name: 'session-notes' })
class SessionNotesProvider implements OnSessionEnd {
  onSessionEnd(sessionId: string) {
    return endSession(sessionId);
  }
}

@Tool({ name: 'describe', inputSchema: {} })
class DescribeTool extends ToolContext {
  async execute() {
    return {
      verified: this.context.verifiedSessionId ?? 'none',
      recorded: this.authInfo.extra?.['sessionId'] ?? 'none',
      counter: this.get(CounterProvider).number,
      isOfThisRequest: this.get(RequestNotes).context === this.context,
    };
  }
}

@Tool({ name: 'cancel_orders', inputSchema: {} })
class CancelOrdersTool extends ToolContext {
  async execute() {
    return { cancelled: true };
  }
}

@Skill({ name: 'look-around', description: 'Look around', instructions: 'Describe.', tools: ['describe'] })
class LookAroundSkill extends SkillContext {}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [DescribeTool, CancelOrdersTool],
  skills: [LookAroundSkill],
  channels: [SupportChannel],
  providers: [CounterProvider, requestNotesProvider, SessionNotesProvider],
})
class DeskApp {}

interface RpcAnswer {
  status: number;
  result?: { structuredContent?: Record<string, unknown>; isError?: boolean; skills?: Array<{ session?: unknown }> };
}

interface Instance {
  scope: Scope;
  persistent?: WebStandardMcpPair;
  send(method: 'POST' | 'DELETE', body?: object, headers?: Record<string, string>): Promise<Response>;
  call(method: string, params?: object, headers?: Record<string, string>): Promise<RpcAnswer>;
}

const servers: TestFetchServer[] = [];
let issuer: TestJwtIssuer;

beforeAll(async () => {
  issuer = await createTestJwtIssuer();
});

afterEach(() => {
  endSession = () => undefined;
});

afterAll(async () => {
  await disposeServers(servers);
});

/** A session's object with the session opened by `nour`; without `persistent`, a server that keeps no sessions. */
async function startInstance(options: { persistent?: boolean } = {}): Promise<Instance> {
  const server = await createTestFetchServer({
    info: { name: 'persistent-session-id', version: '1.0.0' },
    apps: [DeskApp],
    lifecycle: { shutdownHookTimeoutMs: 50 },
    channels: { enabled: true, replyRequiresSubscription: false },
    auth: {
      mode: 'transparent',
      provider: issuer.issuer,
      providerConfig: { jwks: issuer.jwks },
      requireAudience: false,
    },
  });
  servers.push(server);
  const scope = server.instance.getScopes()[0] as Scope;
  const persistent =
    options.persistent === false ? undefined : await buildPersistentWebStandardMcp(scope, { sessionId: SESSION_ID });

  const send: Instance['send'] = async (method, body, headers = {}) => {
    const request = new Request('http://localhost/', {
      method,
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': PROTOCOL,
        'mcp-session-id': SESSION_ID,
        authorization: `Bearer ${await issuer.sign({}, 'nour')}`,
        ...headers,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const response = await runHttpRequestFlowWeb(scope, request, { persistent });
    if (!response) throw new Error('the flow produced no response');
    return response;
  };
  const instance: Instance = {
    scope,
    persistent,
    send,
    async call(method, params = {}, headers) {
      const response = await send('POST', { jsonrpc: '2.0', id: 7, method, params }, headers);
      const text = await response.text();
      const data = text.split('\n').find((line) => line.startsWith('data:'));
      return { status: response.status, ...JSON.parse(data ? data.slice('data:'.length) : text) };
    },
  };
  if (persistent) {
    const clientInfo = { name: 'desk-client', version: '1.0.0' };
    const capabilities = { experimental: { 'claude/channel': {} } };
    await instance.call('initialize', { protocolVersion: PROTOCOL, capabilities, clientInfo });
  }
  return instance;
}

const describeCall = { name: 'describe', arguments: {} };

describe('the session of a request to a persistent session', () => {
  it('is known to the request, in its context and in the auth info of a tool', async () => {
    const { call } = await startInstance();

    const { result } = await call('tools/call', describeCall);

    expect(result?.structuredContent).toMatchObject({ verified: SESSION_ID, recorded: SESSION_ID });
  });

  it('is not known to a request under MCP 2026-07-28, which has no sessions', async () => {
    const { call } = await startInstance();
    const headers = {
      'mcp-protocol-version': PROTOCOL_2026_07_28,
      'mcp-method': 'tools/call',
      'mcp-name': 'describe',
    };
    const _meta = {
      [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
      [MCP_20260728_META.clientInfo]: { name: 'desk-client', version: '1.0.0' },
      [MCP_20260728_META.clientCapabilities]: {},
    };

    const { result } = await call('tools/call', { ...describeCall, _meta }, headers);

    expect(result?.structuredContent).toMatchObject({ verified: 'none', recorded: 'none' });
  });

  it('is not known to a request that only names its id to a server without sessions', async () => {
    const { call } = await startInstance({ persistent: false });

    const { result } = await call('tools/call', describeCall);

    expect(result?.structuredContent).toMatchObject({ verified: 'none', recorded: 'none' });
  });

  it('keeps its CONTEXT providers from one request to the next', async () => {
    const { call } = await startInstance();

    const first = await call('tools/call', describeCall);
    const second = await call('tools/call', describeCall);

    expect(second.result?.structuredContent?.['counter']).toBe(first.result?.structuredContent?.['counter']);
    expect(second.result?.structuredContent?.['isOfThisRequest']).toBe(true);
  });

  it('replies to a message it received from a channel, and to nothing else', async () => {
    replies.length = 0;
    const { scope, call } = await startInstance();
    const sent = jest.spyOn(scope.notifications, 'sendCustomNotificationToSession');
    await scope.channelNotifications?.send('support', 'My order is late', { ticket: '17' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const { meta } = sent.mock.calls[0][2] as { meta: Record<string, string> };
    const reply = (args: object) =>
      call('tools/call', {
        name: 'channel-reply',
        arguments: { channel_name: 'support', text: 'On its way', ...args },
      });

    const withOwnMeta = await reply({ meta: { ticket: '18' } });
    const toTheMessage = await reply({ reply_token: meta['reply_token'] });

    expect([withOwnMeta.result?.isError, toTheMessage.result?.isError ?? false]).toEqual([true, false]);
    expect(replies).toEqual([{ text: 'On its way', meta: { ticket: '17', source: 'support' } }]);
  });

  it('is limited to the tools of a skill its client activates', async () => {
    const { call } = await startInstance();

    const loaded = await call('skills/load', {
      skillIds: ['look-around'],
      activateSession: true,
      policyMode: 'strict',
    });
    const allowed = await call('tools/call', describeCall);
    const refused = await call('tools/call', { name: 'cancel_orders', arguments: {} });

    expect(loaded.result?.skills?.[0].session).toMatchObject({ activated: true });
    expect([allowed.result?.isError ?? false, refused.result?.isError]).toEqual([false, true]);
  });
});

describe('the end of a persistent session', () => {
  it('runs onSessionEnd() of the providers before a DELETE answers, and releases its CONTEXT providers', async () => {
    const { scope, send } = await startInstance();
    const cleanup = jest.spyOn(scope.providers, 'cleanupSession');
    const ended: string[] = [];
    endSession = async (sessionId) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      ended.push(sessionId);
    };

    const response = await send('DELETE');

    expect([response.status, ended]).toEqual([200, [SESSION_ID]]);
    expect(cleanup).toHaveBeenCalledWith(SESSION_ID);
  });

  describe('by a DELETE at its transport', () => {
    const sendDelete = ({ scope, persistent }: Instance, protocol: string) => {
      const headers = { 'mcp-session-id': SESSION_ID, 'mcp-protocol-version': protocol };
      const serverOptions = buildScopedServerOptions(scope);
      const request = new Request('http://localhost/', { method: 'DELETE', headers });
      return runWebStandardMcp(scope, request, { serverOptions, sse: true, persistent });
    };

    it('runs onSessionEnd() once for two at the same time', async () => {
      const instance = await startInstance();
      const ended: string[] = [];
      endSession = (sessionId) => void ended.push(sessionId);

      const responses = await Promise.all([sendDelete(instance, PROTOCOL), sendDelete(instance, PROTOCOL)]);

      expect(responses.map(({ status }) => status)).toEqual([200, 200]);
      expect(ended).toEqual([SESSION_ID]);
    });

    it('is not reached when the transport refuses it', async () => {
      const instance = await startInstance();
      const hook = jest.fn();
      endSession = hook;

      const refused = await sendDelete(instance, '1999-01-01');
      const later = await instance.call('tools/call', describeCall);

      expect([refused.status, later.status]).toEqual([400, 200]);
      expect(hook).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['throws', () => Promise.reject(new Error('the store is down'))],
    ['hangs', () => new Promise<void>(() => undefined)],
  ])('is reached also when an onSessionEnd() %s', async (_failure, hook) => {
    const { send } = await startInstance();
    endSession = hook;

    const ended = await send('DELETE');
    const later = await send('POST', { jsonrpc: '2.0', id: 8, method: 'tools/list', params: {} });

    expect([ended.status, later.status]).toEqual([200, 404]);
  });

  it('is not reached by a DELETE of another caller', async () => {
    const { send } = await startInstance();
    const hook = jest.fn();
    endSession = hook;

    const response = await send('DELETE', undefined, { authorization: `Bearer ${await issuer.sign({}, 'mallory')}` });

    expect(response.status).toBe(404);
    expect(hook).not.toHaveBeenCalled();
  });
});
