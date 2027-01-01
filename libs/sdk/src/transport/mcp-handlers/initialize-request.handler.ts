import { type SessionIdPayload } from '@frontmcp/auth';
import {
  InitializeRequestSchema,
  LATEST_PROTOCOL_VERSION,
  type InitializeRequest,
  type InitializeResult,
} from '@frontmcp/protocol';

import { authExtensionCapabilities } from '../../auth/auth-extensions';
import { updateSessionPayload } from '../../auth/session/utils/session-id.utils';
import { UnsupportedClientVersionError } from '../../errors';
import { requestTextForLog } from '../../logger/request-text';
import {
  detectPlatformFromCapabilities,
  resolvePlatformType,
  supportsElicitation,
  type ClientCapabilities,
} from '../../notification';
import { type SdkAuthInfo } from '../../server/server.types';
import type { ServerCapabilitiesWithExtensions } from '../build-scoped-server-options';
import { INITIALIZE_PROTOCOL_VERSIONS } from '../mcp-20260728/protocol-20260728.constants';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { mcpRequestConnection } from './mcp-surface';

/**
 * Persist initialization data to the session cache and transport adapter.
 *
 * The returned new session ID from updateSessionPayload is intentionally not
 * propagated to the client. The transport session ID is fixed at creation —
 * changing it mid-session would break MCP protocol (the client references the
 * original ID). The re-encrypted payload is cached under both old and new IDs
 * for future lookups on any node.
 */
function persistInitPayload(
  sessionId: string,
  initPayload: Partial<SessionIdPayload>,
  ctx: { authInfo?: unknown },
): void {
  updateSessionPayload(sessionId, initPayload);

  const transport = (ctx.authInfo as SdkAuthInfo)?.transport;
  transport?.setInitSessionPayload(initPayload);
}

/**
 * Validates that the client's protocol version is a valid date string format.
 * Per MCP spec, older versions should be accepted if supported - version negotiation
 * determines which version to use, not this guard.
 */
function guardClientVersion(clientVersion: string): void {
  const parsed = new Date(clientVersion);
  if (isNaN(parsed.getTime())) {
    throw UnsupportedClientVersionError.fromVersion(clientVersion);
  }
  // Don't reject older versions - let version negotiation handle it
}
export default function initializeRequestHandler({
  serverOptions,
  scope,
  composeInstructions,
}: McpHandlerOptions): McpHandler<InitializeRequest, InitializeResult> {
  const logger = scope.logger.child('initialize-handler');

  return {
    requestSchema: InitializeRequestSchema,
    handler: async (request, ctx): Promise<InitializeResult> => {
      logger.info('initialize: received request', {
        clientName: requestTextForLog(request.params.clientInfo?.name),
        clientVersion: requestTextForLog(request.params.clientInfo?.version),
        protocolVersion: requestTextForLog(request.params.protocolVersion),
        hasCapabilities: !!request.params.capabilities,
        sessionId: ctx.authInfo?.sessionId?.slice(0, 20),
      });

      guardClientVersion(request.params.protocolVersion);

      // Store client capabilities and client info from the initialize request
      // The session ID is available in the auth info from the transport
      const sessionId = ctx.authInfo?.sessionId;
      const session = sessionId ? scope.notifications.getRegisteredServer(sessionId) : undefined;
      // The connection that declares itself: the one that has the session after an `await` may be another client's
      const connection = mcpRequestConnection(ctx) ?? session?.server;

      let detectedPlatform: ReturnType<typeof detectPlatformFromCapabilities> = undefined;

      // Determine if client supports elicitation from capabilities
      const clientSupportsElicitation = supportsElicitation(
        request.params.capabilities?.elicitation
          ? ({ elicitation: request.params.capabilities.elicitation } as ClientCapabilities)
          : undefined,
      );

      if (sessionId) {
        // A server built for one request, as on a Worker, has no registered session to keep client details on
        const hasRegisteredServer = session !== undefined;

        // Store client capabilities if provided
        let clientCapabilities: ClientCapabilities | undefined;
        if (request.params.capabilities) {
          // Map MCP client capabilities to our ClientCapabilities interface
          clientCapabilities = {
            roots: request.params.capabilities.roots as ClientCapabilities['roots'],
            sampling: request.params.capabilities.sampling as ClientCapabilities['sampling'],
            // Include experimental capabilities for MCP Apps extension detection
            experimental: request.params.capabilities.experimental as ClientCapabilities['experimental'],
            // ...and the SEP-2133 extensions, where newer clients declare MCP Apps
            extensions: (request.params.capabilities as { extensions?: ClientCapabilities['extensions'] }).extensions,
            // Include elicitation capability for interactive user input support
            elicitation: request.params.capabilities.elicitation as ClientCapabilities['elicitation'],
          };
          if (hasRegisteredServer) scope.notifications.setClientCapabilities(sessionId, clientCapabilities, connection);

          // Try to detect platform from capabilities first (e.g., MCP Apps extension)
          detectedPlatform = detectPlatformFromCapabilities(clientCapabilities);
        }

        // Store client info (name/version) for platform detection, together with the capabilities: before any `await`
        if (request.params.clientInfo && hasRegisteredServer) {
          const { name, version } = request.params.clientInfo;
          scope.notifications.setClientInfo(sessionId, { name, version }, connection);
        }

        // Persist capabilities to session store for recreation after transport eviction/restart: those of the
        // connection that has the session, not of one that waits for it
        if (clientCapabilities && connection === session?.server) {
          await scope.transportService?.updateStoredSessionCapabilities(
            sessionId,
            clientCapabilities as unknown as Record<string, unknown>,
          );
        }

        // Update the session payload with the client info and the detected platform type
        if (request.params.clientInfo) {
          const { name: clientName, version: clientVersion } = request.params.clientInfo;

          // Decide the platform here (don't rely on setClientInfo's return): a configured
          // `platformDetection.mappings` entry wins, then the MCP Apps capability, then the
          // client name (see resolvePlatformType)
          const finalPlatform = resolvePlatformType(
            request.params.clientInfo,
            request.params.capabilities as ClientCapabilities | undefined,
            scope.metadata.transport?.platformDetection,
          );

          // Update the session payload with client name, version, detected platform type, and elicitation support
          // This makes them available via ctx.authInfo.sessionIdPayload for logging, stateless access, and persistence
          if (ctx.authInfo?.sessionIdPayload) {
            ctx.authInfo.sessionIdPayload.clientName = clientName;
            ctx.authInfo.sessionIdPayload.clientVersion = clientVersion;
            ctx.authInfo.sessionIdPayload.supportsElicitation = clientSupportsElicitation;
            if (finalPlatform) {
              ctx.authInfo.sessionIdPayload.platformType = finalPlatform;
            }

            persistInitPayload(
              sessionId,
              {
                clientName,
                clientVersion,
                supportsElicitation: clientSupportsElicitation,
                ...(finalPlatform && { platformType: finalPlatform }),
              },
              ctx,
            );
          }
        } else if (ctx.authInfo?.sessionIdPayload) {
          // Update platform and elicitation support even without client info
          ctx.authInfo.sessionIdPayload.supportsElicitation = clientSupportsElicitation;
          if (detectedPlatform) {
            ctx.authInfo.sessionIdPayload.platformType = detectedPlatform;
          }

          persistInitPayload(
            sessionId,
            {
              supportsElicitation: clientSupportsElicitation,
              ...(detectedPlatform && { platformType: detectedPlatform }),
            },
            ctx,
          );
        }
      }

      // Subscribe a session that declares claude/channel, and the stdio session, to the channels `channels:list` returns.
      const declaresChannels = request.params.capabilities?.experimental?.['claude/channel'] !== undefined;
      const isStdio = session?.stdio && connection === session.server;
      if (sessionId && (declaresChannels || isStdio)) {
        if (scope.channels) {
          const listed = await scope.runFlowForOutput('channels:list', {});
          const channelNames = listed.channels.map((ch) => ch.name);
          scope.notifications.subscribeAllChannels(sessionId, channelNames, connection);
          logger.info(`initialize: auto-subscribed session to ${channelNames.length} channel(s)`, {
            channels: channelNames.join(', '),
            sessionId: sessionId.slice(0, 20),
          });
        }
      }

      // MCP Protocol Version Negotiation (per spec):
      // "If the server supports the requested protocol version, it MUST respond with the same version.
      //  Otherwise, the server MUST respond with another protocol version it supports."
      const requestedVersion = request.params.protocolVersion;
      const protocolVersion = INITIALIZE_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : LATEST_PROTOCOL_VERSION;

      // Get server info from scope metadata (configured in @FrontMcp decorator)
      // Fall back to defaults if not configured
      const configuredInfo = scope.metadata?.info ?? { name: 'FrontMcpServer', version: '0.0.1' };

      // Recompute instructions on every initialize, for this caller, so dynamic
      // skill registrations (e.g. registerSkillContent after boot) are reflected
      // without a restart and the skill catalog only names skills the caller may
      // see. Falls back to the static serverOptions.instructions when no composer
      // was provided (legacy callers, tests, or embedders that pre-compose it).
      const composed = await composeInstructions?.(ctx, request.params.clientInfo?.name);
      const instructions = composed !== undefined ? composed : serverOptions.instructions;

      const capabilities: ServerCapabilitiesWithExtensions = serverOptions.capabilities ?? {};
      const authExtensions = authExtensionCapabilities(scope);
      const result: InitializeResult = {
        capabilities:
          Object.keys(authExtensions).length > 0
            ? { ...capabilities, extensions: { ...capabilities.extensions, ...authExtensions } }
            : capabilities,
        instructions: instructions && instructions.length > 0 ? instructions : undefined,
        serverInfo: { ...configuredInfo, title: configuredInfo.title ?? configuredInfo.name },
        protocolVersion,
      };

      logger.info('initialize: sending response', {
        capabilities: JSON.stringify(result.capabilities),
        protocolVersion: result.protocolVersion,
        serverName: result.serverInfo.name,
        sessionId: ctx.authInfo?.sessionId?.slice(0, 20),
      });

      return result;
    },
  };
}
