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
import { SessionDataTooLargeError, SessionNotFoundError, SessionStorageUnavailableError } from '../errors';
import { type PublicMcpError } from '../errors/mcp.error';
import { sessionIdHash } from '../logger/session-id-hash';
import {
  MAX_RESOURCE_SUBSCRIPTIONS,
  MCP_LOGGING_LEVEL_PRIORITY,
  type ClientCapabilities,
} from '../notification/notification.service';
import { type Scope } from '../scope/scope.instance';
import { initializeBodyRefusalOf, MAX_CLIENT_DATA_LENGTH } from './initialize-params';
import { OLD_SKILLS_LOAD_METHOD, SKILLS_LOAD_METHOD } from './mcp-handlers/skills-mcp.types';
import { mcpRefusal } from './mcp-refusal';
import { DEFAULT_SESSION_IDLE_TIMEOUT_MS } from './session-idle-timeout';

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
  /** Whether there is no such session any more, or never was. */
  isGone(): boolean;
  /** Why the session does not answer a request of its owner, if so. The first request after a restart restores it. */
  refusalOf(request: { method: string; body?: unknown }): Promise<PublicMcpError | undefined>;
  /** Whether a request or the GET stream of the session is open. */
  hasOpenStreams(): boolean;
  /**
   * Its owner ended the session, or it can't go on: forget what is kept of it, and wait for the providers'
   * `onSessionEnd()`, once. Rejects while the storage fails: then it can be called again.
   */
  end(): Promise<void>;
}

/** What the MCP SDK's web-standard transport sets when it takes an `initialize`, and the streams it has open. */
interface SessionTransport extends Pick<Transport, 'send' | 'onmessage'> {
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

function isTooLarge(clientData: unknown[]): boolean {
  return JSON.stringify(clientData).length > MAX_CLIENT_DATA_LENGTH;
}

/** The requests whose answer says what the session has from then on, so it must have it after a restart too. */
const SESSION_CHANGES = [
  'initialize',
  'logging/setLevel',
  'resources/subscribe',
  'resources/unsubscribe',
  SKILLS_LOAD_METHOD,
  OLD_SKILLS_LOAD_METHOD,
];

interface ClientMessage {
  method?: unknown;
  params?: { clientInfo?: unknown; capabilities?: unknown; uri?: unknown };
}

function isResponse(message: JSONRPCMessage): message is JSONRPCMessage & { id: string | number } {
  return 'id' in message && !('method' in message);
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
  let releasing: Promise<void> | undefined;
  let ending: Promise<void> | undefined;
  let isEndUnfinished = false;
  let savedState = store?.initial;
  let saving = Promise.resolve();
  /** The {@link SESSION_CHANGES} that are not answered yet: their methods by request id. */
  const unansweredChanges = new Map<unknown, string>();

  const logFailure = (message: string, error: unknown): void =>
    scope.logger.warn(message, {
      sessionIdHash: sessionIdHash(sessionId),
      error: error instanceof Error ? error.message : String(error),
    });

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

  const isGone = (): boolean => releasing !== undefined || store?.isGone === true;

  /** Rejects when the session would go on without its latest changes after a restart. */
  const saveTo = async (stateStore: PersistentSessionStateStore): Promise<void> => {
    try {
      const current = await currentState();
      const state = JSON.stringify(current);
      // A session that ended has lost its limits here, and is still kept until its providers heard of the end
      if (state === savedState || isGone()) return;
      if (isTooLarge([current.clientInfo, current.clientCapabilities, current.resourceUris])) {
        throw new SessionDataTooLargeError(MAX_CLIENT_DATA_LENGTH);
      }
      await stateStore.save(state);
      savedState = state;
    } catch (error) {
      logFailure('The state of a session was not stored, so the session ends when its Durable Object restarts', error);
      if (savedState === undefined) throw error;
      // An older state must not come back, as it may lack the limits of a skill activated since
      if (savedState !== '') await stateStore.save('');
      savedState = '';
    }
  };

  /** What a client is told when the session could not be stored: only the answer to a change of the session differs. */
  const answerWhenNotStored = (answer: JSONRPCMessage & { id: string | number }, failure: unknown): JSONRPCMessage => {
    const change = unansweredChanges.get(answer.id);
    if (change === undefined) return answer;
    let error: PublicMcpError = new SessionStorageUnavailableError(
      'The request was carried out, but the session could not be stored.',
    );
    if (change === 'initialize') {
      // Not open, so its client can open it again under this id
      transport._initialized = false;
      transport.sessionId = undefined;
      // Reading the capabilities adds defaults, so they can be too large only now
      error = failure instanceof SessionDataTooLargeError ? failure : new SessionStorageUnavailableError();
    }
    return mcpRefusal(error, { id: answer.id }).body as JSONRPCMessage;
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

  const end = (): Promise<void> => {
    if (!releasing) {
      notifications.terminateSession(sessionId);
      releasing = notifications.sessionEndSettled(sessionId);
    }
    // The hooks first: when this instance stops before they ran, the session is still kept and can be ended again
    ending ??= releasing
      .then(() => store?.forget())
      .then(
        () => {
          isEndUnfinished = false;
        },
        (error: unknown) => {
          logFailure('The storage of a session that ended was not deleted', error);
          ending = undefined;
          isEndUnfinished = true;
          throw new SessionStorageUnavailableError('The session ended, but was not deleted. Send the DELETE again.');
        },
      );
    return ending;
  };

  const restore = async (): Promise<boolean> => {
    if (store?.initial === undefined) return false;
    try {
      const state = sessionStateSchema.parse(JSON.parse(store.initial));
      if (state.skillSession && !scope.skillSession) {
        throw new Error('it is limited to the tools of a skill, and the server has no skills any more');
      }
      await applyState(state);
      return true;
    } catch (error) {
      logFailure('A session could not be restored, so it ends, and its client has to open a new one', error);
      await end().catch(() => undefined);
      return false;
    }
  };

  /** What the session keeps of its client's data with a subscription to one more URI. */
  const clientDataWith = (uri: unknown): unknown[] => {
    const registered = notifications.getRegisteredServer(sessionId);
    const resourceUris = new Set<unknown>(registered?.resourceUris).add(uri);
    return [registered?.clientInfo, registered?.clientCapabilities, [...resourceUris]];
  };

  /** What the session would keep of its client's data after the message; undefined for one that adds nothing. */
  const clientDataAfter = ({ method, params }: ClientMessage): unknown[] | undefined => {
    if (method === 'initialize') {
      // Its name and version are stored, and the session's server object keeps the rest of it too
      return [params?.clientInfo, params?.capabilities, []];
    }
    return method === 'resources/subscribe' ? clientDataWith(params?.uri) : undefined;
  };

  if (store) {
    // The skills of this session are kept here and in `store`, not looked up in a session store with each call
    await scope.skillSession?.importSession(sessionId, '');
    const registered = notifications.getRegisteredServer(sessionId);
    if (registered) {
      // Checked again with each subscription that is made, as several requests can pass `refusalOf` at once
      registered.assertRoomFor = (uri) => {
        if (isTooLarge(clientDataWith(uri))) throw new SessionDataTooLargeError(MAX_CLIENT_DATA_LENGTH);
      };
    }
    const { send, onmessage } = transport;
    transport.onmessage = (message, extra) => {
      if ('method' in message) {
        if ('id' in message && SESSION_CHANGES.includes(message.method)) {
          unansweredChanges.set(message.id, message.method);
        }
        // A request that its client cancels gets no answer
        if (message.method === 'notifications/cancelled') unansweredChanges.delete(message.params?.['requestId']);
      }
      onmessage?.call(transport, message, extra);
    };
    transport.send = async (message, options) => {
      if (!isResponse(message)) return send.call(transport, message, options);
      if ('error' in message && unansweredChanges.get(message.id) === 'initialize') {
        // Refused: nothing is kept of it, and its client can open the session again under this id
        transport._initialized = false;
        transport.sessionId = undefined;
        unansweredChanges.delete(message.id);
        return send.call(transport, message, options);
      }
      // Saved before the client is told, so what it was told outlives a restart
      saving = saving.catch(() => undefined).then(() => saveTo(store));
      const answer = await saving.then(
        () => message,
        (failure: unknown) => answerWhenNotStored(message, failure),
      );
      unansweredChanges.delete(message.id);
      return send.call(transport, answer, options);
    };
  }

  return {
    isGone,
    async refusalOf({ method, body }) {
      const endsAgain = isEndUnfinished && method === 'DELETE';
      if (isGone()) return endsAgain ? undefined : new SessionNotFoundError();
      const idleTimeoutMs = scope.metadata.transport?.sessions?.idleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS;
      try {
        await store?.renew(idleTimeoutMs || undefined);
      } catch (error) {
        logFailure('The time a session expires was not stored, so its request was refused', error);
        return new SessionStorageUnavailableError();
      }
      const message = (body ?? {}) as ClientMessage;
      if (!transport._initialized) {
        restoring ??= restore();
        // Its client can open the session as long as nothing is kept of it
        const canOpen = store?.initial === undefined && message.method === 'initialize';
        if (!(await restoring) && !canOpen) {
          // Its owner is still kept when an earlier version kept nothing else
          if (store && method === 'DELETE') await end();
          return new SessionNotFoundError();
        }
      }
      const clientData = store && clientDataAfter(message);
      if (clientData && isTooLarge(clientData)) return new SessionDataTooLargeError(MAX_CLIENT_DATA_LENGTH);
      return initializeBodyRefusalOf(body, scope.metadata.transport, { hasOwnLimit: store !== undefined });
    },
    hasOpenStreams: () => transport._streamMapping.size > 0,
    end,
  };
}
