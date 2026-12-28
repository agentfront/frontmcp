/**
 * What a persistent MCP session keeps, so that it goes on after its Durable Object restarted.
 *
 * Cloudflare evicts an idle object with all it has in memory. The object's host keeps the session's state in its
 * storage: what the client declared in `initialize`, its subscriptions, its log level and its active skills. A new
 * instance restores it on the first request that passed the owner check of the `http:request` flow
 * (`checkPersistentSessionOwner`). What belongs to a connection is not kept: a client opens its GET stream again.
 */
import { internalZ as z } from '@frontmcp/lazy-zod';
import { type JSONRPCMessage, type McpServer, type Transport } from '@frontmcp/protocol';

import { workerEnvOf } from '../context/frontmcp-context-storage';
import { sessionIdHash } from '../logger/session-id-hash';
import {
  MAX_RESOURCE_SUBSCRIPTIONS,
  MCP_LOGGING_LEVEL_PRIORITY,
  type ClientCapabilities,
} from '../notification/notification.service';
import { type Scope } from '../scope/scope.instance';
import { DEFAULT_SESSION_IDLE_TIMEOUT_MS } from './transport.registry';

type LoggingLevel = keyof typeof MCP_LOGGING_LEVEL_PRIORITY;

/** Where a host keeps the state of a persistent session: a Durable Object's storage. */
export interface PersistentSessionStateStore {
  /** The state saved before this instance started, loaded before any request reaches it. */
  readonly initial: string | undefined;
  /** Whether there is no such session: its owner ended it, it expired, or none was opened. */
  readonly isGone: boolean;
  /** Keep the state in place of the one before it. */
  save(state: string): Promise<void>;
  /** The session is in use: it expires once `idleTimeoutMs` pass without another call, or never without a value. */
  renew(idleTimeoutMs: number | undefined): Promise<void>;
  /** Delete all that is kept of the session. */
  forget(): Promise<void>;
}

/** The state of a persistent session, and whether it still answers requests. */
export interface PersistentSession {
  /** Whether the session answers a request of its owner. The first one after a restart restores the session. */
  accepts(request: Request): Promise<boolean>;
  /** Whether a request or the GET stream of the session is open. */
  hasOpenStreams(): boolean;
  /** The owner ended the session: forget what is kept of it, and wait for the providers' `onSessionEnd()`, once. */
  end(): Promise<void>;
}

/** What the MCP SDK's web-standard transport sets when it takes an `initialize`, and the streams it has open. */
interface SessionTransport extends Pick<Transport, 'send'> {
  _initialized: boolean;
  sessionId?: string;
  readonly _streamMapping: ReadonlyMap<string, unknown>;
}

/** What the MCP SDK's server sets when it answers an `initialize`. */
interface InitializedServer {
  _negotiatedProtocolVersion?: string;
  _clientCapabilities?: ClientCapabilities;
  _clientVersion?: { name: string; version: string };
}

const sessionStateSchema = z.object({
  version: z.literal(1),
  protocolVersion: z.string().optional(),
  clientCapabilities: z.record(z.string(), z.unknown()).optional(),
  clientInfo: z.object({ name: z.string(), version: z.string() }).optional(),
  logLevel: z.enum(Object.keys(MCP_LOGGING_LEVEL_PRIORITY) as [LoggingLevel, ...LoggingLevel[]]).optional(),
  resourceUris: z.array(z.string()).max(MAX_RESOURCE_SUBSCRIPTIONS),
  channelNames: z.array(z.string()),
  /** The active skills, as `SkillSessionManager.exportSession()` writes them; empty for none. */
  skillSession: z.string(),
});

type SessionState = z.infer<typeof sessionStateSchema>;

function isResponse(message: JSONRPCMessage): boolean {
  return 'id' in message && !('method' in message);
}

/** Whether the request, whose body is still to be read, is an `initialize`. */
async function isInitialize(request: Request): Promise<boolean> {
  const body: unknown = await request
    .clone()
    .json()
    .catch(() => undefined);
  return (body as { method?: unknown } | null | undefined)?.method === 'initialize';
}

/**
 * Keep the state of a persistent session in `store`, and restore it from there. The scope serves this session alone.
 * Without a store the session lasts as long as this instance.
 */
export async function keepPersistentSession(
  scope: Scope,
  session: { sessionId: string; mcpServer: McpServer; transport: object; store?: PersistentSessionStateStore },
): Promise<PersistentSession> {
  const { sessionId, mcpServer, store } = session;
  const transport = session.transport as SessionTransport;
  const { notifications } = scope;
  let restoring: Promise<boolean> | undefined;
  let ending: Promise<void> | undefined;
  let savedState = store?.initial;
  let saving = Promise.resolve();

  const currentState = async (): Promise<SessionState> => {
    const skillSession = (await scope.skillSession?.exportSession(sessionId)) ?? '';
    const registered = notifications.getRegisteredServer(sessionId);
    return {
      version: 1,
      protocolVersion: mcpServer.getNegotiatedProtocolVersion(),
      clientCapabilities: registered?.clientCapabilities as SessionState['clientCapabilities'],
      clientInfo: registered?.clientInfo,
      logLevel: notifications.getLogLevel(sessionId),
      resourceUris: [...(registered?.resourceUris ?? [])],
      channelNames: notifications.getChannelSubscriptions(sessionId),
      skillSession,
    };
  };

  const saveTo = async (stateStore: PersistentSessionStateStore): Promise<void> => {
    try {
      const state = JSON.stringify(await currentState());
      if (state === savedState) return;
      await stateStore.save(state);
      savedState = state;
    } catch (error) {
      scope.logger.warn('The state of a session was not stored, so the session ends when its Durable Object restarts', {
        sessionIdHash: sessionIdHash(sessionId),
        error: error instanceof Error ? error.message : String(error),
      });
      // An older state must not come back, as it may lack the limits of a skill activated since
      if (savedState !== '') await stateStore.save('');
      savedState = '';
    }
  };

  const applyState = async (state: SessionState): Promise<void> => {
    await scope.skillSession?.importSession(sessionId, state.skillSession);
    const clientCapabilities = state.clientCapabilities as ClientCapabilities | undefined;
    if (clientCapabilities) notifications.setClientCapabilities(sessionId, clientCapabilities);
    if (state.clientInfo) notifications.setClientInfo(sessionId, state.clientInfo);
    if (state.logLevel) notifications.setLogLevel(sessionId, state.logLevel);
    for (const uri of state.resourceUris) notifications.subscribeResource(sessionId, uri, workerEnvOf(undefined));
    notifications.subscribeAllChannels(sessionId, state.channelNames);
    Object.assign(mcpServer as unknown as InitializedServer, {
      _negotiatedProtocolVersion: state.protocolVersion,
      _clientCapabilities: clientCapabilities,
      _clientVersion: state.clientInfo,
    } satisfies InitializedServer);
    transport.sessionId = sessionId;
    transport._initialized = true;
  };

  const restore = async (): Promise<boolean> => {
    if (!store?.initial) return false;
    try {
      const state = sessionStateSchema.parse(JSON.parse(store.initial));
      if (state.skillSession && !scope.skillSession) {
        throw new Error('it is limited to the tools of a skill, and the server has no skills any more');
      }
      await applyState(state);
      return true;
    } catch (error) {
      scope.logger.warn('A session could not be restored, so its client has to open a new one', {
        sessionIdHash: sessionIdHash(sessionId),
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };

  const endSession = async (): Promise<void> => {
    notifications.terminateSession(sessionId);
    await store?.forget();
    await notifications.sessionEndSettled(sessionId);
  };

  if (store) {
    // The skills of this session are kept here and in `store`, not looked up in a session store with each call
    await scope.skillSession?.importSession(sessionId, '');
    const { send } = transport;
    transport.send = async (message, options) => {
      // Saved before the client is told, so what it was told outlives a restart
      if (isResponse(message)) {
        saving = saving.catch(() => undefined).then(() => saveTo(store));
        await saving;
      }
      return send.call(transport, message, options);
    };
  }

  return {
    async accepts(request) {
      if (store?.isGone) return false;
      const idleTimeoutMs = scope.metadata.transport?.sessions?.idleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS;
      await store?.renew(idleTimeoutMs || undefined);
      if (transport._initialized) return true;
      // A client that initializes a session again starts it over
      if (await isInitialize(request)) return !restoring || restoring.then(() => true);
      restoring ??= restore();
      return restoring;
    },
    hasOpenStreams: () => transport._streamMapping.size > 0,
    end: () => (ending ??= endSession()),
  };
}
