import type { StoredSession } from '@frontmcp/auth';
import { internalZ as z } from '@frontmcp/lazy-zod';
import {
  CallToolResultSchema,
  ElicitResultSchema,
  isJSONRPCErrorResponse,
  isJSONRPCResultResponse,
  RequestSchema,
  type RequestId,
} from '@frontmcp/protocol';
import { sha256Hex } from '@frontmcp/utils';

import { publicSessionExpiresAt } from '../../auth/flows/session.verify.flow';
import { createSessionId } from '../../auth/session/utils/session-id.utils';
import {
  Flow,
  FlowBase,
  FlowControl,
  FlowHooksOf,
  httpInputSchema,
  httpOutputSchema,
  ServerRequestTokens,
  sessionAuthInfoFromAuthorization,
  sessionIdPresentedBy,
  validateMcpSessionHeader,
  type Authorization,
  type FlowPlan,
  type FlowRunOptions,
  type ServerResponse,
} from '../../common';
import {
  InternalMcpError,
  InvalidMcpRequestError,
  SessionNotFoundError,
  TransportServiceNotAvailableError,
} from '../../errors';
import {
  createExtAppsMessageHandler,
  type ExtAppsHostCapabilities,
  type ExtAppsJsonRpcNotification,
  type ExtAppsJsonRpcRequest,
} from '../../ext-apps';
import { applyMachineIdHeader, applyNodeAffinity } from '../../ha/ha-headers';
import { errorMessageForLog, errorStackForLog, requestTextForLog } from '../../logger/request-text';
import { type Scope } from '../../scope';
import { detectSkillsOnlyMode } from '../../skill/skill-mode.utils';
import { toolCallRefusal } from '../../tool/tool-call-gate';
import { WIDGET_CALL_META_KEY } from '../../tool/ui/ui-shared';
import { initializeBodyRefusalOf } from '../initialize-params';
import { mcpRequestSurface } from '../mcp-handlers/mcp-surface';
import { mcpRefusal, requestIdOf } from '../mcp-refusal';
import { sessionHolderOf } from '../persistent-session-owner';
import { type Transporter } from '../transport.types';

export const plan = {
  pre: ['applyNodeHeaders', 'parseInput', 'router'],
  execute: ['onInitialize', 'onMessage', 'onElicitResult', 'onSseListener', 'onExtApps'],
  post: [],
  finalize: ['cleanup'],
} as const satisfies FlowPlan<string>;

// Relaxed session schema for state - payload is optional when using mcp-session-id header directly
const stateSessionSchema = z.object({
  id: z.string(),
  payload: z
    .object({
      nodeId: z.string(),
      authSig: z.string(),
      uuid: z.string().uuid(),
      iat: z.number(),
      protocol: z.enum(['legacy-sse', 'sse', 'streamable-http', 'stateful-http', 'stateless-http']).optional(),
      isPublic: z.boolean().optional(),
      platformType: z
        .enum([
          'openai',
          'claude',
          'claude-code',
          'codex',
          'gemini',
          'cursor',
          'continue',
          'cody',
          'generic-mcp',
          'ext-apps',
          'unknown',
        ])
        .optional(),
    })
    .optional(),
});

export const stateSchema = z.object({
  token: z.string(),
  session: stateSessionSchema,
  requestType: z.enum(['initialize', 'message', 'elicitResult', 'sseListener', 'extApps']).optional(),
});

type StreamableHttpSession = z.infer<typeof stateSchema>['session'];
export type StreamableHttpRequestType = NonNullable<z.infer<typeof stateSchema>['requestType']>;

/**
 * Resolve the session a non-initialize streamable-HTTP request belongs to.
 *
 * A presented `mcp-session-id` is honored only when `session:verify` verified
 * that exact id (it decrypts under this deployment's `MCP_SESSION_SECRET` and
 * its signature matches the caller). Anything else is answered as an unknown
 * session (404), which tells the client to re-initialize. Falling back to the
 * raw header would hand a transport to an id nothing verified: anonymous and
 * static-key sessions all share `token: ''`, so the id is their only credential.
 */
export function resolveStreamableHttpSession(params: {
  rawHeader: unknown;
  authorizationSession?: StreamableHttpSession;
  createSession: () => StreamableHttpSession;
}): {
  responded404: boolean;
  session?: StreamableHttpSession;
  createdNew: boolean;
} {
  const { rawHeader, authorizationSession, createSession } = params;
  const rawMcpSessionHeader = typeof rawHeader === 'string' ? rawHeader : undefined;
  const mcpSessionHeader = validateMcpSessionHeader(rawMcpSessionHeader);

  if (rawHeader !== undefined && !mcpSessionHeader) {
    return { responded404: true, createdNew: false };
  }

  if (mcpSessionHeader) {
    if (authorizationSession?.id === mcpSessionHeader) {
      return { session: authorizationSession, createdNew: false, responded404: false };
    }

    return { responded404: true, createdNew: false };
  }

  if (authorizationSession) {
    return { session: authorizationSession, createdNew: false, responded404: false };
  }

  return { session: createSession(), createdNew: true, responded404: false };
}

export function classifyStreamableHttpRequest(params: {
  method: string;
  body: unknown;
}): { requestType: StreamableHttpRequestType } | { error: 'Invalid Request' } {
  const { method, body } = params;

  if (method.toUpperCase() === 'GET') {
    return { requestType: 'sseListener' };
  }

  const jsonRpcMethod = (body as { method?: string } | undefined)?.method;

  if (jsonRpcMethod === 'initialize') {
    return { requestType: 'initialize' };
  }

  // A client never sends `notifications/message` (MCP logging goes server to client); a widget logs with it
  if (
    typeof jsonRpcMethod === 'string' &&
    (jsonRpcMethod.startsWith('ui/') || jsonRpcMethod === 'notifications/message')
  ) {
    return { requestType: 'extApps' };
  }

  if (ElicitResultSchema.safeParse((body as { result?: unknown } | undefined)?.result).success) {
    return { requestType: 'elicitResult' };
  }

  if (jsonRpcMethod && RequestSchema.safeParse(body).success) {
    return { requestType: 'message' };
  }

  // What the client answers to another question of the server (`roots/list`, `ping`) goes the same way
  if (isJSONRPCResultResponse(body) || isJSONRPCErrorResponse(body)) {
    return { requestType: 'elicitResult' };
  }

  return { error: 'Invalid Request' };
}

export function syncStreamableHttpAuthorizationSession(
  authorization: { session?: StreamableHttpSession },
  session: StreamableHttpSession,
): void {
  if (!authorization.session) {
    authorization.session = session;
  }
}

/**
 * Minimal structural view of a transport that can be re-initialized in place.
 * Implemented by `LocalTransporter` / `TransportStreamableHttpAdapter`.
 */
export interface ReinitializableTransport {
  readonly isInitialized: boolean;
  resetForReinitialization(): void;
  reregisterServer(): void;
}

/**
 * Reset an already-initialized streamable-HTTP transport so a fresh `initialize`
 * handshake is accepted under the same session id (idempotent re-initialization).
 *
 * An `initialize` request on a live, initialized transport must NOT dead-end with
 * the MCP SDK's `-32600 "Server already initialized"` (returned with `id: null`,
 * trapping the client). This is the recovery path for every legitimate re-init:
 * explicit DELETE-then-reconnect, a dev-server restart that recreated the session
 * from Redis, or a client that simply retries the handshake (#474).
 *
 * - Returns `true` when the transport is ready to (re-)initialize — either it was
 *   never initialized, or the reset cleared its initialized state.
 * - Returns `false` when the transport STILL reports initialized after the reset
 *   (e.g. an incompatible MCP SDK internal layout). The caller must then surface a
 *   clear, actionable error instead of letting the SDK emit a bare `-32600`.
 *
 * `reregisterServer()` is called because a prior DELETE → `terminateSession` →
 * `unregisterServer` removed the server from the notification map; re-registering
 * an already-registered server is a harmless overwrite for the restart/retry case.
 */
export function resetInitializedTransportForReinit(transport: ReinitializableTransport): boolean {
  if (!transport.isInitialized) {
    return true;
  }
  transport.resetForReinitialization();
  transport.reregisterServer();
  return !transport.isInitialized;
}

/**
 * Build the clear, actionable HTTP error returned when an initialized transport
 * could NOT be reset for re-initialization (#474). This replaces the MCP SDK's
 * bare `-32600 "Server already initialized" / id: null` — which traps the client
 * — with a `-32600` keyed to the request's JSON-RPC id, `data.code: SESSION_REINITIALIZE_FAILED` and a recovery
 * hint.
 */
export function buildReinitFailedResponse(sessionId: string, requestId: RequestId | null) {
  return mcpRefusal(
    new InvalidMcpRequestError(
      `Could not re-initialize session "${sessionId}". It is stuck in an initialized state — ` +
        `terminate it with an HTTP DELETE to the MCP endpoint (including the mcp-session-id header), ` +
        `or reconnect without the stored mcp-session-id to start a fresh session.`,
      'SESSION_REINITIALIZE_FAILED',
    ),
    { id: requestId },
  );
}

export interface StreamableHttpTransport extends Pick<Transporter, 'runWidgetCall'> {
  handleRequest(request: unknown, response: unknown): Promise<void>;
}

export interface StreamableHttpTransportLookupService {
  getTransporter(
    type: 'streamable-http',
    token: string,
    sessionId: string,
  ): Promise<StreamableHttpTransport | undefined>;
  getStoredSession(type: 'streamable-http', token: string, sessionId: string): Promise<StoredSession | undefined>;
  recreateTransporter(
    type: 'streamable-http',
    token: string,
    sessionId: string,
    storedSession: StoredSession,
    response: ServerResponse,
    holder?: string,
  ): Promise<StreamableHttpTransport | undefined>;
  wasSessionCreatedAsync(type: 'streamable-http', token: string, sessionId: string): Promise<boolean>;
}

export type StreamableHttpTransportLookupResult =
  | { kind: 'transport'; source: 'memory' | 'redis'; transport: StreamableHttpTransport }
  | { kind: 'session-expired'; recreationError?: unknown }
  | { kind: 'session-not-initialized'; recreationError?: unknown };

export async function lookupStreamableHttpTransport(params: {
  transportService: StreamableHttpTransportLookupService;
  token: string;
  sessionId: string;
  response: ServerResponse;
  holder?: string;
}): Promise<StreamableHttpTransportLookupResult> {
  const { transportService, token, sessionId, response, holder } = params;

  const inMemoryTransport = await transportService.getTransporter('streamable-http', token, sessionId);
  if (inMemoryTransport) {
    return { kind: 'transport', source: 'memory', transport: inMemoryTransport };
  }

  let recreationError: unknown;
  try {
    const storedSession = await transportService.getStoredSession('streamable-http', token, sessionId);
    if (storedSession) {
      const recreatedTransport = await transportService.recreateTransporter(
        'streamable-http',
        token,
        sessionId,
        storedSession,
        response,
        holder,
      );

      if (recreatedTransport) {
        return { kind: 'transport', source: 'redis', transport: recreatedTransport };
      }
    }
  } catch (error) {
    recreationError = error;
  }

  const wasCreated = await transportService.wasSessionCreatedAsync('streamable-http', token, sessionId);
  if (wasCreated) {
    return { kind: 'session-expired', recreationError };
  }

  return { kind: 'session-not-initialized', recreationError };
}

/** The first 20 characters of a session id: enough to tell sessions apart in the log, too few to reuse the id. */
function sessionIdForLog(sessionId: unknown): string | undefined {
  return typeof sessionId === 'string' ? sessionId.slice(0, 20) : undefined;
}

/** An error's message for the log, with the session id in it cut to {@link sessionIdForLog}. */
function sessionErrorForLog(error: unknown, sessionId: string | undefined): string {
  const message = error instanceof Error ? error.message : String(error);
  return errorMessageForLog(sessionId ? message.replaceAll(sessionId, `${sessionIdForLog(sessionId)}...`) : message);
}

const name = 'handle:streamable-http' as const;
const { Stage } = FlowHooksOf(name);

declare global {
  interface ExtendFlows {
    'handle:streamable-http': FlowRunOptions<
      HandleStreamableHttpFlow,
      typeof plan,
      typeof httpInputSchema,
      typeof httpOutputSchema,
      typeof stateSchema
    >;
  }
}

@Flow({
  name,
  plan,
  access: 'authorized',
  inputSchema: httpInputSchema,
  outputSchema: httpOutputSchema,
})
export default class HandleStreamableHttpFlow extends FlowBase<typeof name> {
  name = name;

  @Stage('applyNodeHeaders')
  async applyNodeHeaders() {
    applyMachineIdHeader(this.rawInput.response);
  }

  private get sessionHolder(): string {
    return sessionHolderOf(this.rawInput.request[ServerRequestTokens.auth] as Authorization | undefined);
  }

  @Stage('parseInput')
  async parseInput() {
    const { request } = this.rawInput;

    const authorization = request[ServerRequestTokens.auth] as Authorization;
    const { token } = authorization;
    const logger = this.scopeLogger.child('handle:streamable-http:parseInput');

    // Session resolution for initialize vs non-initialize requests:
    //
    // Initialize + valid signed mcp-session-id (authSig matches):
    //   → Reuse that session ID (re-initialize under same ID)
    // Initialize + no/invalid mcp-session-id:
    //   → Create a new session with new ID
    // Initialize + active session (transport exists):
    //   → MCP SDK rejects with 400 "Server already initialized"
    // Non-initialize:
    //   → Standard resolution: verified header → auth session → error; a header
    //     session:verify did not verify is a 404 (the client re-initializes)
    const body = request.body as { method?: string } | undefined;
    const isInitialize = body?.method === 'initialize';

    const createSession = () => {
      const query = request.query as Record<string, string | string[]> | undefined;
      const skillsOnlyMode = detectSkillsOnlyMode(query);

      return createSessionId('streamable-http', token, {
        userAgent: request.headers?.['user-agent'] as string | undefined,
        platformDetectionConfig: this.scope.metadata.transport?.platformDetection,
        skillsOnlyMode,
      });
    };

    let sessionResolution: ReturnType<typeof resolveStreamableHttpSession>;

    if (isInitialize) {
      // For initialize: reuse the session ID if the session verify flow resolved one.
      // authorization.session.id is set when the client sends a valid mcp-session-id
      // header that decrypts successfully (or is recognized in anonymous/public mode).
      // The payload may be undefined (e.g., terminated session with cleared cache) —
      // but the id is still the correct transport key.
      if (authorization.session?.id) {
        // Session ID resolved from header — reuse it for re-initialization
        sessionResolution = { session: authorization.session, createdNew: false, responded404: false };
      } else {
        // No session header / invalid / unrecognized — create fresh
        sessionResolution = { session: createSession(), createdNew: true, responded404: false };
      }
    } else {
      // Non-initialize: standard session resolution
      sessionResolution = resolveStreamableHttpSession({
        rawHeader: request.headers?.['mcp-session-id'],
        authorizationSession: authorization.session,
        createSession,
      });
    }

    if (sessionResolution.responded404 || !sessionResolution.session) {
      logger.warn('parseInput: mcp-session-id is not a session this server verified');
      this.respond(mcpRefusal(new SessionNotFoundError(), { id: requestIdOf(this.rawInput.request.body) }));
      return;
    }

    const session = sessionResolution.session;

    this.state.set(stateSchema.parse({ token, session }));

    logger.verbose('parseInput: session resolved', { sessionId: session.id?.slice(0, 20) });
  }

  @Stage('router')
  async router() {
    const { request } = this.rawInput;
    const logger = this.scopeLogger.child('handle:streamable-http:router');

    const classification = classifyStreamableHttpRequest({
      method: request.method,
      body: request.body,
    });

    if ('error' in classification) {
      logger.warn('router: invalid request, no valid method');
      this.respond(mcpRefusal(new InvalidMcpRequestError(), { id: requestIdOf(request.body) }));
      return;
    }

    this.state.set('requestType', classification.requestType);

    if (classification.requestType === 'sseListener') {
      logger.verbose('router: requestType=sseListener, method=GET');
    } else if (classification.requestType === 'initialize') {
      logger.verbose('router: requestType=initialize, method=POST');
    } else if (classification.requestType === 'extApps') {
      const method = (request.body as { method?: string } | undefined)?.method;
      logger.verbose(`router: requestType=extApps, method=${requestTextForLog(method)}`);
    } else if (classification.requestType === 'elicitResult') {
      logger.verbose('router: requestType=elicitResult, method=POST');
    } else {
      const method = (request.body as { method?: string } | undefined)?.method;
      logger.verbose(`router: requestType=message, method=${requestTextForLog(method)}`);
    }
  }

  @Stage('onInitialize', {
    filter: ({ state: { requestType } }) => requestType === 'initialize',
  })
  async onInitialize() {
    const transportService = this.scope.transportService;
    if (!transportService) {
      throw new TransportServiceNotAvailableError();
    }
    const logger = this.scope.logger.child('handle:streamable-http:onInitialize');

    const { request, response } = this.rawInput;
    const { token, session } = this.state.required;

    // Before a session is made, or the one of a client that initializes again is touched
    const refusal = initializeBodyRefusalOf(request.body, this.scope.metadata.transport);
    if (refusal) {
      this.respond(mcpRefusal(refusal, { id: requestIdOf(request.body) }));
      return;
    }

    logger.info('onInitialize: creating transport', {
      sessionId: session.id?.slice(0, 20),
      hasToken: !!token,
    });

    try {
      // Sync session to request auth context for ensureAuthInfo.
      // Ensures the transport adapter's ensureAuthInfo gets the correct
      // session ID (particularly for fresh connections without a prior session).
      const authorization = request[ServerRequestTokens.auth] as Authorization;
      syncStreamableHttpAuthorizationSession(authorization, session);

      const heldBefore = transportService.hasLocalTransporter('streamable-http', token, session.id);
      const transport = await transportService.createTransporter(
        'streamable-http',
        token,
        session.id,
        response,
        this.sessionHolder,
      );

      // An `initialize` request for an already-initialized transport is treated as
      // an idempotent re-initialization rather than dead-ended with the MCP SDK's
      // `-32600 "Server already initialized"` (which it returns with `id: null`,
      // trapping the client with no path forward — #474).
      //
      // This fires whenever a client re-sends `initialize` on a live session:
      //   - explicit DELETE then reconnect (router sets the `reinitialize` flag),
      //   - a dev-server restart that recreated the session from Redis, or
      //   - a client that simply retries the handshake.
      // The previous code only reset when the `reinitialize` flag was set, so the
      // restart/retry cases (where the session was never DELETE-terminated in this
      // process) fell through to the SDK and 400'd. We now reset whenever the
      // transport reports initialized; `reinitialize` is kept only for diagnostics.
      const isReinitialize = !!request[ServerRequestTokens.reinitialize];
      if (transport.isInitialized) {
        logger.info('onInitialize: transport already initialized, resetting for re-initialization', {
          sessionId: session.id?.slice(0, 20),
          reinitialize: isReinitialize,
        });

        if (!resetInitializedTransportForReinit(transport)) {
          // Reset did not clear the SDK's initialized state. Surface a clear,
          // actionable error keyed to the JSON-RPC request id instead of letting
          // the SDK emit a bare `-32600 / id:null` the client cannot recover from.
          // `?? null` (nullish) preserves a literal `id: 0` / `''`; a missing id answers `id: null`.
          const requestId = (request.body as { id?: RequestId } | undefined)?.id ?? null;
          logger.error('onInitialize: transport still initialized after reset — cannot re-initialize', {
            sessionId: session.id?.slice(0, 20),
          });
          // Terminal error branch: respond + return WITHOUT this.handled() (mirrors
          // the early-exit pattern in onMessage). No later stage runs for this id.
          this.respond(buildReinitFailedResponse(session.id, requestId));
          return;
        }
      }

      // Set LB affinity headers in distributed mode
      applyNodeAffinity(response, request);

      logger.info('onInitialize: transport created, calling initialize');
      await transport.initialize(request, response);
      if ((!transport.isInitialized || transport.isInitializeRefused) && !heldBefore) {
        // The MCP SDK or the handler refused the initialize, so no client has this session
        logger.info('onInitialize: initialize refused, releasing its session');
        await transportService.destroyTransporter('streamable-http', token, session.id).catch(() => undefined);
        this.handled();
      }
      const expiresAt = publicSessionExpiresAt(this.scope.auth?.options, session.payload);
      if (expiresAt !== undefined) transportService.setSessionExpiry('streamable-http', token, session.id, expiresAt);
      logger.info('onInitialize: completed successfully');
      this.handled();
    } catch (error) {
      // FlowControl is expected control flow (from this.handled()), not an error
      if (error instanceof FlowControl) {
        throw error;
      }
      logger.error('onInitialize: failed', {
        error: errorMessageForLog(error),
        stack: errorStackForLog(error),
      });
      throw error;
    }
  }

  @Stage('onElicitResult', {
    filter: ({ state: { requestType } }) => requestType === 'elicitResult',
  })
  async onElicitResult() {
    const transportService = this.scope.transportService;
    if (!transportService) {
      throw new TransportServiceNotAvailableError();
    }
    const logger = this.scopeLogger.child('handle:streamable-http:onElicitResult');

    const { request, response } = this.rawInput;
    const { token, session } = this.state.required;

    logger.verbose('onElicitResult: starting', {
      sessionId: session.id?.slice(0, 20),
      hasToken: !!token,
    });

    // 1. Try to get existing transport from memory
    let transport = await transportService.getTransporter('streamable-http', token, session.id);

    // 2. If not in memory, check if session exists in Redis and recreate
    // This mirrors the onMessage flow to support distributed mode where the
    // elicitation result may arrive on a different node than the original request.
    if (!transport) {
      try {
        logger.verbose('onElicitResult: transport not in memory, checking stored session', {
          sessionId: session.id?.slice(0, 20),
        });
        const storedSession = await transportService.getStoredSession('streamable-http', token, session.id);
        if (storedSession) {
          logger.verbose('onElicitResult: recreating transport from stored session', {
            sessionId: session.id?.slice(0, 20),
            createdAt: storedSession.createdAt,
            initialized: storedSession.initialized,
          });
          transport = await transportService.recreateTransporter(
            'streamable-http',
            token,
            session.id,
            storedSession,
            response,
            this.sessionHolder,
          );
        }
      } catch (error) {
        logger.warn('onElicitResult: failed to recreate transport from stored session', {
          sessionId: session.id?.slice(0, 20),
          error: sessionErrorForLog(error, session.id),
        });
      }
    }

    if (!transport) {
      logger.warn('onElicitResult: transport not found', {
        sessionId: session.id?.slice(0, 20),
      });
      this.respond(mcpRefusal(new SessionNotFoundError(), { id: requestIdOf(this.rawInput.request.body) }));
      return;
    }

    // Pass to transport's handleRequest which calls handleIfElicitResult
    await transport.handleRequest(request, response);

    // If handleIfElicitResult returned true, the elicit result was processed
    // but no response was sent. Send 202 Accepted to acknowledge receipt.
    if (!response.writableEnded) {
      response.status(202).json({ jsonrpc: '2.0', result: {} });
    }

    this.handled();
  }

  @Stage('onMessage', {
    filter: ({ state: { requestType } }) => requestType === 'message',
  })
  async onMessage() {
    const transportService = this.scope.transportService;
    if (!transportService) {
      throw new TransportServiceNotAvailableError();
    }
    const logger = this.scopeLogger.child('handle:streamable-http:onMessage');

    const { request, response } = this.rawInput;
    const { token, session } = this.state.required;

    logger.verbose('onMessage: starting', {
      sessionId: session.id?.slice(0, 20),
      hasToken: !!token,
    });

    const transportLookup = await lookupStreamableHttpTransport({
      transportService,
      token,
      sessionId: session.id,
      response,
      holder: this.sessionHolder,
    });

    if (transportLookup.kind !== 'transport') {
      const body = request.body as Record<string, unknown> | undefined;

      if (transportLookup.recreationError) {
        logger.warn('Failed to recreate transport from stored session', {
          sessionId: session.id?.slice(0, 20),
          error: sessionErrorForLog(transportLookup.recreationError, session.id),
        });
      }

      if (transportLookup.kind === 'session-expired') {
        // Session existed but was terminated/evicted → HTTP 404 (client should re-initialize)
        logger.info('Session expired - client should re-initialize', {
          sessionId: session.id?.slice(0, 20),
          tokenHash: sha256Hex(token).slice(0, 12),
          method: requestTextForLog(body?.['method']),
          requestId: requestTextForLog(body?.['id']),
          mcpSessionId: sessionIdForLog(request.headers?.['mcp-session-id']),
        });
        this.respond(mcpRefusal(new SessionNotFoundError(), { id: requestIdOf(this.rawInput.request.body) }));
      } else {
        // Session was never created → HTTP 404 (per user requirement: invalid/missing session = 404)
        logger.warn('Session not initialized - client attempted request without initializing', {
          sessionId: session.id?.slice(0, 20),
          tokenHash: sha256Hex(token).slice(0, 12),
          method: requestTextForLog(body?.['method']),
          requestId: requestTextForLog(body?.['id']),
          mcpSessionId: sessionIdForLog(request.headers?.['mcp-session-id']),
          userAgent: (request.headers?.['user-agent'] as string | undefined)?.slice(0, 50),
        });
        this.respond(mcpRefusal(new SessionNotFoundError(), { id: requestIdOf(this.rawInput.request.body) }));
      }
      return;
    }

    const transport = transportLookup.transport;
    logger.verbose('onMessage: transport resolved', { source: transportLookup.source });

    try {
      await transport.handleRequest(request, response);
      this.handled();
    } catch (error) {
      // FlowControl is expected control flow, not an error
      if (!(error instanceof FlowControl)) {
        const body = request.body as Record<string, unknown> | undefined;
        logger.error('handleRequest failed', {
          error:
            error instanceof Error
              ? { name: error.name, message: errorMessageForLog(error), stack: errorStackForLog(error) }
              : errorMessageForLog(error),
          method: requestTextForLog(body?.['method']),
          id: requestTextForLog(body?.['id']),
          sessionId: session.id?.slice(0, 20),
        });
      }
      throw error;
    }
  }

  @Stage('onSseListener', {
    filter: ({ state: { requestType } }) => requestType === 'sseListener',
  })
  async onSseListener() {
    const transportService = this.scope.transportService;
    if (!transportService) {
      throw new TransportServiceNotAvailableError();
    }
    const logger = this.scopeLogger.child('handle:streamable-http:onSseListener');

    const { request, response } = this.rawInput;
    const { token, session } = this.state.required;

    // 1. Try to get existing transport from memory
    let transport = await transportService.getTransporter('streamable-http', token, session.id);

    // 2. If not in memory, check if session exists in Redis and recreate
    if (!transport) {
      try {
        const storedSession = await transportService.getStoredSession('streamable-http', token, session.id);
        if (storedSession) {
          logger.info('Recreating transport from Redis session for SSE listener', {
            sessionId: session.id?.slice(0, 20),
            createdAt: storedSession.createdAt,
          });
          transport = await transportService.recreateTransporter(
            'streamable-http',
            token,
            session.id,
            storedSession,
            response,
            this.sessionHolder,
          );
        }
      } catch (error) {
        // Log and fall through to 404 logic - transport remains undefined
        logger.warn('Failed to recreate transport from stored session for SSE listener', {
          sessionId: session.id?.slice(0, 20),
          error: sessionErrorForLog(error, session.id),
        });
      }
    }

    if (!transport) {
      logger.warn('onSseListener: transport not found', { sessionId: session.id?.slice(0, 20) });
      this.respond(mcpRefusal(new SessionNotFoundError(), { id: requestIdOf(this.rawInput.request.body) }));
      return;
    }

    // Forward GET request to transport (opens SSE stream for server→client notifications)
    await transport.handleRequest(request, response);
    this.handled();
  }

  @Stage('onExtApps', {
    filter: ({ state: { requestType } }) => requestType === 'extApps',
  })
  async onExtApps() {
    const transportService = this.scope.transportService;
    if (!transportService) {
      throw new TransportServiceNotAvailableError();
    }
    const logger = this.scopeLogger.child('handle:streamable-http:onExtApps');

    const { request, response } = this.rawInput;
    const { token, session } = this.state.required;
    const message = request.body as ExtAppsJsonRpcRequest | ExtAppsJsonRpcNotification;
    // A JSON-RPC notification (no id) is answered with 202 and no body, never with a JSON-RPC response
    const isNotification = !('id' in message);

    if (this.scope.metadata.extApps?.enabled === false) {
      const rpc = request.body as ExtAppsJsonRpcRequest;
      logger.verbose('onExtApps: ext-apps disabled by config', { method: requestTextForLog(rpc?.method) });
      if (isNotification) {
        response.status(202).end();
        this.handled();
        return;
      }
      response.status(200).json({
        jsonrpc: '2.0',
        id: rpc?.id ?? null,
        error: { code: -32601, message: `Method not found: ${rpc?.method}` },
      });
      this.handled();
      return;
    }

    logger.verbose('onExtApps: starting', {
      sessionId: session.id?.slice(0, 20),
      method: requestTextForLog((request.body as { method?: string })?.method),
    });

    // 1. Try to get existing transport from memory
    let transport = await transportService.getTransporter('streamable-http', token, session.id);

    // 2. If not in memory, check if session exists in storage and recreate
    if (!transport) {
      try {
        logger.verbose('onExtApps: transport not in memory, checking stored session', {
          sessionId: session.id?.slice(0, 20),
        });
        const storedSession = await transportService.getStoredSession('streamable-http', token, session.id);
        if (storedSession) {
          logger.verbose('onExtApps: recreating transport from stored session', {
            sessionId: session.id?.slice(0, 20),
            createdAt: storedSession.createdAt,
            initialized: storedSession.initialized,
          });
          transport = await transportService.recreateTransporter(
            'streamable-http',
            token,
            session.id,
            storedSession,
            response,
            this.sessionHolder,
          );
        }
      } catch (error) {
        logger.warn('onExtApps: failed to recreate transport from stored session', {
          sessionId: session.id?.slice(0, 20),
          error: sessionErrorForLog(error, session.id),
        });
      }
    }

    // 3. Session validation - same as onMessage
    if (!transport) {
      const wasCreated = await transportService.wasSessionCreatedAsync('streamable-http', token, session.id);
      if (wasCreated) {
        logger.info('onExtApps: session expired - client should re-initialize', {
          sessionId: session.id?.slice(0, 20),
        });
        this.respond(mcpRefusal(new SessionNotFoundError(), { id: requestIdOf(this.rawInput.request.body) }));
      } else {
        logger.warn('onExtApps: session not initialized - client attempted request without initializing', {
          sessionId: session.id?.slice(0, 20),
        });
        this.respond(mcpRefusal(new SessionNotFoundError(), { id: requestIdOf(this.rawInput.request.body) }));
      }
      return;
    }

    // 4. Create ExtAppsMessageHandler with session context

    // Get host capabilities from scope metadata, with defaults
    const configuredCapabilities = this.scope.metadata.extApps?.hostCapabilities;
    const hostCapabilities: ExtAppsHostCapabilities = {
      serverToolProxy: configuredCapabilities?.serverToolProxy ?? true,
      logging: configuredCapabilities?.logging ?? true,
      ...configuredCapabilities,
      // Only advertise what this host can serve: the context below provides callTool and nothing else
      openLink: false,
      modelContextUpdate: false,
      widgetTools: false,
    };
    const unsupported = (['openLink', 'modelContextUpdate', 'widgetTools'] as const).filter(
      (key) => configuredCapabilities?.[key] === true,
    );
    if (unsupported.length > 0) {
      logger.warn(
        `onExtApps: extApps.hostCapabilities ${unsupported.join(', ')} are not supported yet and are not advertised`,
      );
    }

    const authorization = request[ServerRequestTokens.auth] as Authorization;
    const handler = createExtAppsMessageHandler({
      context: {
        sessionId: session.id,
        logger: this.scope.logger,
        callTool: async (name, args) => {
          // Route through CallToolFlow with session's authInfo. The widget runs in the MCP client,
          // so its call is on that client's surface, as the client's own `tools/call` is.
          // The widget that makes the call is already on screen and wants the data only, so the
          // flow's applyUI stage does not render the tool's page into this result (#681).
          const run = async (signal?: AbortSignal, callTransport?: object) => {
            const ctx = {
              // The caller the widget's session belongs to, as the transport adapter builds it for `tools/call`
              authInfo: {
                ...sessionAuthInfoFromAuthorization(
                  authorization,
                  { id: session.id, payload: session.payload },
                  sessionIdPresentedBy(request),
                ),
                ...(callTransport && { transport: callTransport }),
              },
              surface: mcpRequestSurface(this.scope),
              _skipUI: true,
              ...(signal ? { signal } : {}),
            };
            // A tool the client cannot call is answered as an unknown one, as its own `tools/call` is
            const requestMeta = { [WIDGET_CALL_META_KEY]: true };
            const refusal = await toolCallRefusal(this.scope as Scope, { name, args, ctx, requestMeta });
            if (refusal) throw refusal;
            return this.scope.runFlow('tools:call-tool', {
              request: { method: 'tools/call', params: { name, arguments: args, _meta: requestMeta } },
              ctx,
            });
          };
          const { id } = message as ExtAppsJsonRpcRequest;
          const result = await (transport?.runWidgetCall?.(id, run) ?? run());
          // Parse and return the tool result
          const parsed = CallToolResultSchema.safeParse(result);
          if (parsed.success) {
            return parsed.data;
          }
          // Follow pattern from call-tool-request.handler.ts
          throw new InternalMcpError('Tool call returned invalid result format');
        },
        // Additional callbacks can be added here as needed:
        // updateModelContext, openLink, setDisplayMode, close, registerTool, unregisterTool
      },
      hostCapabilities,
    });

    // 5. Handle the request
    if (isNotification) {
      await handler.handleNotification(message);
      response.status(202).end();
      this.handled();
      return;
    }
    const jsonRpcResponse = await handler.handleRequest(message);

    // 6. Send response
    response.status(200).json(jsonRpcResponse);
    this.handled();
  }
}
