/**
 * In-Memory MCP Server Factory
 *
 * Creates an in-memory FrontMCP server that can be consumed by MCP SDK Client.
 * Useful for testing, embedding in applications, and LangChain integration.
 */

import { toJSONSchema, type ZodType } from '@frontmcp/lazy-zod';
import {
  ElicitResultSchema,
  ErrorCode,
  InMemoryTransport,
  McpError,
  type AuthInfo,
  type Transport,
} from '@frontmcp/protocol';
import { awaitOutsideRequest, runRequestExclusive, sha256Hex } from '@frontmcp/utils';

import { withHostIssuer } from '../auth/session-scope-identity';
import { inProcessCallerKey } from '../common/utils/issuer-subject.utils';
import { leaveRequest } from '../context/frontmcp-context-storage';
import { type ElicitOptions, type ElicitResult } from '../elicitation';
import { ELICITATION_META_KEY } from '../elicitation/elicitation-meta';
import { cleanUpElicitation } from '../elicitation/helpers/clean-up-elicitation';
import { ElicitationTimeoutError } from '../errors';
import { sessionCallerOf } from '../notification/notification.service';
import { onConnection } from '../notification/request-connection';
import { type Scope } from '../scope/scope.instance';
import { composeCallerInstructions } from '../skill/skill-instructions.helper';
import { buildScopedServerOptions } from './build-scoped-server-options';
import { newInProcessSessionId } from './in-process-session-id';
import { createMcpServer } from './mcp-server.factory';

/**
 * Options for creating an in-memory MCP server.
 */
export interface CreateInMemoryServerOptions {
  /** Auth info to inject on all client requests */
  authInfo?: Partial<AuthInfo>;
  /**
   * Custom session ID (auto-generated if not provided). One caller per session id: what is kept for a session, approvals
   * and credentials included, belongs to whoever uses it, also on another connection.
   */
  sessionId?: string;
  /**
   * Platform bindings for every request of this connection, read by the code it runs as
   * `this.workerEnv` (on Cloudflare, the `env` of the Worker or Durable Object holding the client).
   * Kept in each request's context only — never copied into `process.env`.
   */
  workerEnv?: Readonly<Record<string, unknown>>;
}

/**
 * Result from creating an in-memory server.
 */
export interface InMemoryServerResult {
  /** Transport to pass to MCP Client.connect() */
  clientTransport: Transport;
  /**
   * Set the auth info of the calls that start after it: await the calls of the caller before, since one that was sent
   * and has not started yet runs as the new caller. A caller of another issuer, tenant or subject (without a subject, of
   * another token) goes on in a session of its own: the tasks, subscriptions and session state of the caller before stay
   * with that caller, who finds the tasks and the state again when set again, while the client subscribes to resources
   * again. A new token of the same subject keeps the session. Name the `user`: a caller known by the token alone
   * is another one with each new token.
   * After `terminateSession()`, open a new connection.
   */
  setAuthInfo: (authInfo: Partial<AuthInfo>) => void;
  /** Disconnect the in-memory server */
  close: () => Promise<void>;
}

/**
 * Create an in-memory FrontMCP server that can be consumed by MCP SDK Client.
 *
 * This is useful for:
 * - Testing MCP tools, resources, and prompts
 * - Embedding FrontMCP in other applications
 * - Integration with LangChain MCP adapters
 * - Avoiding HTTP overhead in single-process scenarios
 *
 * @example
 * ```typescript
 * import { Client } from '@frontmcp/protocol/client';
 * import { FrontMcpInstance, createInMemoryServer } from '@frontmcp/sdk';
 *
 * // Create a FrontMCP instance
 * const frontMcp = await FrontMcpInstance.createForGraph(config);
 * const scope = frontMcp.getScopes()[0];
 *
 * // Create in-memory server
 * const { clientTransport, setAuthInfo, close } = await createInMemoryServer(scope, {
 *   authInfo: { token: 'test-token', user: { sub: 'user-123' } }
 * });
 *
 * // Connect MCP client
 * const client = new Client({ name: 'test-client', version: '1.0.0' });
 * await client.connect(clientTransport);
 *
 * // Use the client
 * const tools = await client.listTools();
 * const result = await client.callTool({ name: 'my-tool', arguments: { foo: 'bar' } });
 *
 * // Change auth context
 * setAuthInfo({ token: 'new-token', user: { sub: 'other-user' } });
 *
 * // Cleanup
 * await close();
 * ```
 *
 * @example
 * ```typescript
 * // With LangChain MCP adapters
 * import { createInMemoryServer } from '@frontmcp/sdk';
 *
 * const { clientTransport, setAuthInfo } = await createInMemoryServer(scope);
 *
 * // LangChain's MCP adapter can use the transport directly
 * const client = new MultiServerMCPClient({
 *   servers: [{
 *     name: 'frontmcp',
 *     transport: clientTransport,
 *   }]
 * });
 * ```
 */
export async function createInMemoryServer(
  scope: Scope,
  options?: CreateInMemoryServerOptions,
): Promise<InMemoryServerResult> {
  const { createMcpHandlers, registerMcpHandler } = await import('./mcp-handlers/index.js');

  const firstSessionId = options?.sessionId ?? newInProcessSessionId('in-memory');

  // Create linked transport pair
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  // Track current auth info (can be updated dynamically)
  let currentAuthInfo: Partial<AuthInfo> = withHostIssuer(scope, options?.authInfo ?? {});

  // The first caller named has the connection's session; each other one has a session of its own
  let firstCaller = inProcessCallerKey(currentAuthInfo);
  let sessionId = firstSessionId;
  const sessionOf = (caller: string | undefined) =>
    caller === firstCaller ? firstSessionId : `${firstSessionId}:${sha256Hex(caller ?? '')}`;

  // `this.elicit()` asks the in-process client, which answers through its `onElicitation`. The question and the
  // answer run the same hookable `elicitation:request` / `elicitation:result` flows as on the HTTP transports.
  const elicitTransportOf = (sessionId: string) => ({
    type: 'in-memory',
    sendElicitRequest: async <S extends ZodType>(
      relatedRequestId: number | string,
      message: string,
      requestedSchema: S,
      elicitOptions?: ElicitOptions,
    ): Promise<ElicitResult<S extends ZodType<infer O> ? O : unknown>> => {
      const asked = await scope.runFlowForOutput('elicitation:request', {
        relatedRequestId,
        sessionId,
        message,
        requestedSchema: toJSONSchema(requestedSchema),
        options: elicitOptions,
      });
      const { elicitId, expiresAt, requestParams, pendingRecord } = asked;
      const ttl = Math.max(expiresAt - Date.now(), 0);
      let answer: { action: 'accept' | 'cancel' | 'decline'; content?: unknown };
      try {
        // The client's capabilities were checked by `this.elicit()` (the SDK server never saw its initialize)
        answer = await awaitOutsideRequest(
          // Only the wait steps aside, after the request flow read the context in the request's turn (#1869)
          mcpServer.request(
            {
              method: 'elicitation/create',
              params: { ...requestParams, _meta: { [ELICITATION_META_KEY]: { elicitId, expiresAt } } } as never,
            },
            ElicitResultSchema,
            { relatedRequestId, timeout: ttl },
          ),
        );
      } catch (error) {
        // (The tool gets the error at once, however long the store takes)
        void cleanUpElicitation(scope.logger, elicitId, () =>
          scope.elicitationStore?.deletePending(sessionId, elicitId, pendingRecord.questionId),
        );
        if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
          throw new ElicitationTimeoutError(elicitId, ttl);
        }
        throw error;
      }
      // Several questions of one connection may be open, also under one id: the answer is checked against its own (#1869)
      const { questionId } = pendingRecord;
      const output = await scope.runFlow('elicitation:result', { sessionId, elicitId, questionId, result: answer });
      return (output?.result ?? { status: answer.action }) as ElicitResult<S extends ZodType<infer O> ? O : unknown>;
    },
  });

  // Build server options + capabilities (shared with the Web-fetch handler so
  // every transport advertises the SAME capability set for a given Scope).
  const serverOptions = buildScopedServerOptions(scope);

  // Create MCP server
  const mcpServer = createMcpServer(scope.metadata.info, serverOptions);

  // Register handlers with auth context injection
  const composeInstructions = (caller?: { authInfo?: unknown }, clientName?: string) =>
    composeCallerInstructions(scope, { ctx: caller, clientName, skillUriHints: true });
  const handlers = createMcpHandlers({ scope, serverOptions, composeInstructions });
  for (const handler of handlers) {
    // Wrap handler to inject auth context
    const originalHandler = handler.handler;

    const wrappedHandler = async (request: any, ctx: any) => {
      // Inject auth info into context while preserving MCP SDK context properties
      const enrichedCtx = {
        ...ctx,
        authInfo: {
          ...currentAuthInfo,
          sessionId,
          // What the call sends and declares is this connection's, also while another one has the session
          transport: onConnection(elicitTransportOf(sessionId), mcpServer),
        },
        // The flow registry puts these in the request context it creates for the call (#706)
        ...(options?.workerEnv !== undefined ? { platformEnv: options.workerEnv } : {}),
        // Its own request with its own caller, also when the client calls while another request runs
        ownRequest: true,
      };
      // One request at a time in a browser build without AsyncContext, so overlapping requests
      // never read each other's request context (a no-op on Node). What the handler does before its flow (the refusal
      // of a tool call, the instructions of `initialize`) leaves the request the client calls in too.
      return runRequestExclusive(() => leaveRequest(() => originalHandler(request, enrichedCtx)));
    };

    registerMcpHandler(mcpServer, handler.requestSchema, wrappedHandler);
  }

  // Register server with notification service, and the caller its requests run as

  scope.notifications.enterSession(
    sessionId,
    mcpServer as never,
    sessionCallerOf(currentAuthInfo, scope.auth?.options),
  );

  // Connect server to transport
  await mcpServer.connect(serverTransport);

  return {
    clientTransport,
    setAuthInfo: (given: Partial<AuthInfo>) => {
      const authInfo = withHostIssuer(scope, given);
      const caller = inProcessCallerKey(authInfo);
      firstCaller ??= caller;
      const previousSessionId = sessionId;
      sessionId = sessionOf(caller);
      if (sessionId !== previousSessionId) {
        scope.notifications.moveSession(previousSessionId, sessionId, mcpServer as never);
      }
      currentAuthInfo = authInfo;
      scope.notifications.setCaller(sessionId, sessionCallerOf(authInfo, scope.auth?.options), mcpServer as never);
    },
    close: async () => {
      scope.notifications.leaveSession(sessionId, mcpServer as never);
      await mcpServer.close();
    },
  };
}
