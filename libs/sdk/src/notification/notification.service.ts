// file: libs/sdk/src/notification/notification.service.ts

import { principalIssuerOf, tenantOf, type AuthOptions, type AuthPrincipal } from '@frontmcp/auth';
import {
  ListRootsResultSchema,
  type AuthInfo,
  type LoggingLevel,
  type McpServer,
  type ProgressNotificationParams,
  type ProgressToken,
  type RequestId,
  type Root,
} from '@frontmcp/protocol';
import { awaitOutsideRequest } from '@frontmcp/utils';

import { appGrantOf } from '../auth/authorized-apps.utils';
import { decidedPrincipalOf } from '../auth/caller-identity';
import { principalScopeIdentity } from '../auth/session-scope-identity';
import type { SentChannelNotification } from '../channel/channel-notification.service';
import { serverClockOf } from '../clock/server-clock.flag';
import type { AIPlatformType, FrontMcpLogger, PlatformDetectionConfig, PlatformMappingEntry } from '../common';
import { hostSubjectOf } from '../common/utils/issuer-subject.utils';
import { entryPushCheck } from '../common/utils/workload-owner.utils';
import { InvalidInputError } from '../errors/mcp.error';
import { changeHubHostOf } from '../front-mcp/change-hub.flag';
import { sessionMessageSenderOf } from '../front-mcp/session-message-sender.flag';
import type { Scope } from '../scope';
import { announcesListChangeNow } from '../surface/list-change-batch';
import { MAX_LISTEN_STREAMS } from '../transport/mcp-20260728/listen-streams';
import type { ChangeHub, ChangeListener } from './change-hub';
import { requestConnectionOf, runningRequestOn } from './request-connection';
import type { SessionMessage, SessionMessageSender } from './session-messages';

/**
 * Re-export Root from MCP SDK for convenience.
 * Per MCP 2025-11-25 specification.
 */
export type { Root };

/**
 * Re-export AIPlatformType from session types for backwards compatibility.
 */
export type { AIPlatformType } from '../common/types/auth/session.types';

/**
 * Client capabilities from the initialize request.
 * Stored per session to understand what the client supports.
 */
export interface ClientCapabilities {
  /** Whether the client supports roots and root change notifications */
  roots?: {
    listChanged?: boolean;
  };
  /** Other capabilities can be added here as needed */
  sampling?: Record<string, unknown>;
  /** Experimental capabilities including MCP Apps extension */
  experimental?: {
    /** MCP Apps (ext-apps) extension capability */
    'io.modelcontextprotocol/ui'?: {
      /** Supported MIME types (e.g., ['text/html;profile=mcp-app']) */
      mimeTypes?: string[];
    };
    [key: string]: unknown;
  };
  /** Extension capabilities (SEP-2133), the home of MCP Apps on newer protocol revisions */
  extensions?: Record<string, unknown>;
  /**
   * Elicitation capability - indicates the client supports interactive user input.
   * Per MCP 2025-11-25 specification.
   */
  elicitation?: {
    /** Whether the client supports form-based elicitation */
    form?: Record<string, unknown>;
    /** Whether the client supports URL-based elicitation */
    url?: Record<string, unknown>;
  };
}

/**
 * Client info from the MCP initialize request.
 * Contains the name and version of the calling client.
 */
export interface ClientInfo {
  /** Client application name (e.g., "claude-desktop", "chatgpt", "cursor") */
  name: string;
  /** Client version string */
  version: string;
}

/**
 * MCP Apps extension key in capabilities.experimental
 */
export const MCP_APPS_EXTENSION_KEY = 'io.modelcontextprotocol/ui' as const;

/** The type of an MCP Apps page. */
export const MCP_APPS_MIME_TYPE = 'text/html;profile=mcp-app' as const;

/**
 * Check if client capabilities include MCP Apps extension, under either
 * `capabilities.experimental` or `capabilities.extensions`. A client that names the types of pages it shows has to name
 * the one of MCP Apps, in one of the two.
 * @param capabilities - Client capabilities from initialize request
 * @returns true if the client supports MCP Apps
 */
export function hasMcpAppsExtension(capabilities?: ClientCapabilities): boolean {
  return [capabilities?.experimental, capabilities?.extensions].some((declarations) => {
    const declared = declarations?.[MCP_APPS_EXTENSION_KEY];
    if (declared === undefined || declared === null) return false;
    // The capabilities a 2026-07-28 request declares in its `_meta` are not checked for their types
    const mimeTypes: unknown = typeof declared === 'object' ? Reflect.get(declared, 'mimeTypes') : undefined;
    return !Array.isArray(mimeTypes) || mimeTypes.includes(MCP_APPS_MIME_TYPE);
  });
}

/**
 * Detect platform from client capabilities.
 * Checks for known extension capabilities before falling back to client info.
 * @param capabilities - Client capabilities from initialize request
 * @returns Platform type if detected from capabilities, undefined otherwise
 */
export function detectPlatformFromCapabilities(capabilities?: ClientCapabilities): AIPlatformType | undefined {
  if (hasMcpAppsExtension(capabilities)) {
    return 'ext-apps';
  }
  return undefined;
}

/**
 * Check if client supports elicitation.
 *
 * @param capabilities - Client capabilities from initialize request
 * @param mode - Optional mode to check ('form' or 'url'). If not provided, checks for any elicitation support.
 * @returns true if elicitation is supported for the given mode
 */
export function supportsElicitation(capabilities?: ClientCapabilities, mode?: 'form' | 'url'): boolean {
  if (!capabilities?.elicitation) {
    return false;
  }

  // Per MCP spec (2025-06-18): presence of the elicitation object means
  // the client supports it. Sub-fields (form, url) are optional refinements.
  if (mode === 'form') {
    return capabilities.elicitation.form !== undefined;
  }

  if (mode === 'url') {
    return capabilities.elicitation.url !== undefined;
  }

  // No mode specified → elicitation object exists, client supports it
  return true;
}

/**
 * Match client name against custom mapping patterns.
 * @param clientName - The client name to match
 * @param mappings - Array of custom mapping entries
 * @returns The matched platform type, or undefined if no match
 */
function matchCustomMappings(clientName: string, mappings?: PlatformMappingEntry[]): AIPlatformType | undefined {
  if (!mappings || mappings.length === 0) {
    return undefined;
  }

  const lowerClientName = clientName.toLowerCase();

  for (const mapping of mappings) {
    if (typeof mapping.pattern === 'string') {
      // Exact match (case-insensitive) - use RegExp for substring matching
      if (lowerClientName === mapping.pattern.toLowerCase()) {
        return mapping.platform;
      }
    } else {
      // RegExp match: search() starts at 0 and leaves lastIndex alone, so a g or y pattern matches every time
      if (clientName.search(mapping.pattern) !== -1) {
        return mapping.platform;
      }
    }
  }

  return undefined;
}

/**
 * Default keyword-based platform detection.
 * Works with client names, user-agent strings, or any identifier.
 * @param identifier - The identifier to detect (clientInfo.name, user-agent, etc.)
 * @returns The detected platform type
 */
function defaultPlatformDetection(identifier: string): AIPlatformType {
  const lowerIdentifier = identifier.toLowerCase();

  // OpenAI Codex sends 'codex-mcp-client' (or 'Codex'); checked before the 'mcp' fallback
  if (lowerIdentifier.includes('codex')) {
    return 'codex';
  }

  // Claude Code sends 'claude-code'; checked before the other Claude clients
  if (lowerIdentifier.includes('claude-code') || lowerIdentifier.includes('claude code')) {
    return 'claude-code';
  }

  // OpenAI/ChatGPT clients (includes user-agent like 'openai-mcp/1.0.0')
  if (lowerIdentifier.includes('chatgpt') || lowerIdentifier.includes('openai') || lowerIdentifier.includes('gpt')) {
    return 'openai';
  }

  // Claude clients
  if (lowerIdentifier.includes('claude') || lowerIdentifier.includes('anthropic')) {
    return 'claude';
  }

  // Google Gemini clients (use specific patterns to prevent false positives like "google-drive-connector")
  if (
    lowerIdentifier.includes('gemini') ||
    lowerIdentifier.includes('bard') ||
    lowerIdentifier.includes('google-ai') ||
    lowerIdentifier.includes('google ai')
  ) {
    return 'gemini';
  }

  // Cursor IDE
  if (lowerIdentifier.includes('cursor')) {
    return 'cursor';
  }

  // Continue.dev
  if (lowerIdentifier.includes('continue')) {
    return 'continue';
  }

  // Sourcegraph Cody
  if (lowerIdentifier.includes('cody') || lowerIdentifier.includes('sourcegraph')) {
    return 'cody';
  }

  // Generic MCP client (fallback for known MCP implementations)
  if (lowerIdentifier.includes('mcp')) {
    return 'generic-mcp';
  }

  return 'unknown';
}

/**
 * Detect platform from user-agent header.
 * Called during session creation before MCP initialize.
 *
 * @param userAgent - The User-Agent header value
 * @param config - Optional platform detection configuration
 * @returns The detected platform type
 */
export function detectPlatformFromUserAgent(userAgent?: string, config?: PlatformDetectionConfig): AIPlatformType {
  if (!userAgent) {
    return 'unknown';
  }

  // Check custom mappings first
  const customMatch = matchCustomMappings(userAgent, config?.mappings);
  if (customMatch) {
    return customMatch;
  }

  // If customOnly, don't use default detection
  if (config?.customOnly) {
    return 'unknown';
  }

  // Use default detection on user-agent
  return defaultPlatformDetection(userAgent);
}

/**
 * Detect the AI platform type from client info.
 * Supports custom mappings that are checked before default detection.
 *
 * @param clientInfo - Client info from MCP initialize request
 * @param config - Optional platform detection configuration with custom mappings
 * @returns The detected platform type
 */
export function detectAIPlatform(clientInfo?: ClientInfo, config?: PlatformDetectionConfig): AIPlatformType {
  if (!clientInfo?.name) {
    return 'unknown';
  }

  // First, check custom mappings if provided
  const customMatch = matchCustomMappings(clientInfo.name, config?.mappings);
  if (customMatch) {
    return customMatch;
  }

  // If customOnly is true, don't fall back to default detection
  if (config?.customOnly) {
    return 'unknown';
  }

  // Fall back to default keyword-based detection
  return defaultPlatformDetection(clientInfo.name);
}

/**
 * Decide a client's AI platform from its `initialize` request, in this order:
 *
 * 1. A `platformDetection.mappings` entry that matches the client name: the server's own
 *    configuration wins over everything else, so a mapping can opt a client out of MCP Apps.
 * 2. A client that declares the MCP Apps extension (`io.modelcontextprotocol/ui`) is `'ext-apps'`,
 *    whatever its name: it said it renders `ui://` widgets.
 * 3. With `customOnly: true`, nothing else is guessed: `'unknown'`.
 * 4. Keyword detection on the client name (`chatgpt` → `'openai'`, `claude` → `'claude'`, ...).
 *
 * @param clientInfo - Client info from the initialize request (may be absent)
 * @param capabilities - Client capabilities from the initialize request (may be absent)
 * @param config - The server's `transport.platformDetection` configuration
 */
export function resolvePlatformType(
  clientInfo: ClientInfo | undefined,
  capabilities: ClientCapabilities | undefined,
  config?: PlatformDetectionConfig,
): AIPlatformType {
  const mapped = clientInfo?.name ? matchCustomMappings(clientInfo.name, config?.mappings) : undefined;
  if (mapped) return mapped;
  const fromCapabilities = detectPlatformFromCapabilities(capabilities);
  if (fromCapabilities) return fromCapabilities;
  return detectAIPlatform(clientInfo, config);
}

/**
 * Check if client capabilities include Claude Code channels support.
 * @param capabilities - Client capabilities from initialize request
 * @returns true if the client supports the claude/channel experimental extension
 */
export function supportsChannels(capabilities?: ClientCapabilities): boolean {
  return capabilities?.experimental?.['claude/channel'] !== undefined;
}

/** Whether a session is sent channel notifications: the stdio session always, another once its client declared them. */
export function isChannelCapableSession(session: Pick<RegisteredServer, 'stdio' | 'clientCapabilities'>): boolean {
  return session.stdio === true || supportsChannels(session.clientCapabilities);
}

/** A connection of an in-process client, with what goes along when it changes its session. */
interface SessionConnection {
  registered: RegisteredServer;
  logLevel?: LoggingLevel;
  channelNames?: Set<string>;
}

/**
 * A connection that waited for a session, with what was declared under the session's id and not by itself before. The
 * platform bindings, the roots and the resource subscriptions of the connection before it are none of its own.
 */
function inheritedFrom(session: SessionConnection | undefined, own: SessionConnection): SessionConnection {
  const { registered } = own;
  const { clientCapabilities, clientInfo, platformType, inherited } = session?.registered ?? {};
  // (One that chose no channel leaves the session those it kept for the client that comes back to it)
  const channelNames = session?.channelNames?.size ? session.channelNames : inherited?.channelNames;
  const isDeclared = registered.clientCapabilities !== undefined || registered.clientInfo !== undefined;
  return {
    registered: {
      ...registered,
      ...(!isDeclared && { clientCapabilities, clientInfo, platformType }),
      inherited: {
        client: !isDeclared,
        logLevel: own.logLevel ? undefined : session?.logLevel,
        channelNames: own.channelNames?.size ? undefined : channelNames,
        ownChannels: !!own.channelNames,
      },
    },
    logLevel: own.logLevel ?? session?.logLevel,
    channelNames: own.channelNames ?? channelNames,
  };
}

/** Drop what a client declared of itself. */
function forgetClient(registered: RegisteredServer): void {
  delete registered.clientCapabilities;
  delete registered.clientInfo;
  delete registered.platformType;
}

/** A connection that leaves its session for another one, or to wait for it, with what its own client declared. */
function withoutInherited({ registered, logLevel, channelNames }: SessionConnection): SessionConnection {
  const { inherited, ...own } = registered;
  if (inherited?.client) forgetClient(own);
  const found = inherited?.channelNames;
  const ownNames = found && [...(channelNames ?? [])].filter((name) => !found.has(name));
  const isUnchosen = ownNames?.length === 0 && (!inherited?.ownChannels || !!channelNames?.size);
  return {
    registered: own,
    logLevel: inherited?.logLevel ? undefined : logLevel,
    // (No channel at all is a choice too, unless it only has what it found here)
    channelNames: isUnchosen ? undefined : ownNames ? new Set(ownNames) : channelNames,
  };
}

/**
 * What a session keeps of the caller of its latest request, for what is pushed to it later: who they are, as the
 * event gates read it, and when their credentials expire (epoch seconds, a JWT `exp`). It never holds the bearer
 * token, the session payload or the transport.
 */
export type SessionCaller = Partial<Pick<AuthInfo, 'clientId' | 'scopes' | 'user' | 'claims' | 'expiresAt'>> & {
  extra?: {
    /** The caller's tenant (`auth.tenant`), when the token names one. */
    tenant?: string;
    /** The issuer that named the caller, when it is not the server's own. */
    principalIssuer?: string;
    /** The issuer of the scope's own sign-in, on a server with several (see `Authorization.signInIssuer`). */
    signInIssuer?: string;
    /** The user a host named beside the token's (`extra.userId`, else `extra.sub`). */
    userId?: string;
    /** The apps the caller's token may use (`authorized_apps`), when it is limited to some. */
    authorization?: { authorizedAppIds: string[] };
    /** The caller's principal, when the server decided another than the claims name. */
    principal?: AuthPrincipal;
  };
};

/**
 * The caller a request's auth info names, as a session keeps it: its identity, tenant, expiry and the apps its token
 * may use on a server with these `auth` options, without the token.
 */
export function sessionCallerOf(authInfo: Partial<AuthInfo>, authOptions?: AuthOptions): SessionCaller {
  const { clientId, scopes, user, claims } = authInfo;
  const tenant = tenantOf(authInfo);
  const principalIssuer = principalIssuerOf(authInfo);
  const signInIssuer = authInfo.extra?.['signInIssuer'];
  const userId = hostSubjectOf(authInfo);
  const appGrant = appGrantOf(authOptions, authInfo);
  const principal = decidedPrincipalOf(authInfo, { ...user });
  const extra = {
    ...(tenant !== undefined && { tenant }),
    ...(principalIssuer !== undefined && { principalIssuer }),
    ...(typeof signInIssuer === 'string' && { signInIssuer }),
    ...(userId !== undefined && { userId }),
    ...(appGrant && { authorization: { authorizedAppIds: [...appGrant] } }),
    ...(principal !== undefined && { principal }),
  };
  return {
    clientId,
    scopes,
    user,
    claims,
    expiresAt: authInfo.expiresAt ?? user?.exp,
    ...(Object.keys(extra).length > 0 && { extra }),
  };
}

/** The auth info of a request that runs as a session's caller: what the session keeps, with the user in `extra` too. */
export function callerAuthInfoOf(caller: SessionCaller | undefined): Partial<AuthInfo> {
  if (!caller?.user) return { ...caller };
  return { ...caller, extra: { ...caller.extra, user: caller.user } };
}

/** How many times an update checks a session's caller that requests keep replacing before it gives the update up. */
export const MAX_CALLER_RECHECKS = 3;

/** The most resource URIs one session, or one `subscriptions/listen` request, subscribes to at once. */
export const MAX_RESOURCE_SUBSCRIPTIONS = 1000;

/** The longest URI a client subscribes to, in characters. */
export const MAX_SUBSCRIBED_URI_LENGTH = 4096;

/** Refuse a URI that is too long to keep as a subscription. */
export function assertSubscribableUri(uri: string): void {
  if (uri.length <= MAX_SUBSCRIBED_URI_LENGTH) return;
  throw new InvalidInputError(`A subscribed resource URI has at most ${MAX_SUBSCRIBED_URI_LENGTH} characters`);
}

/** Whether two callers a session kept name the same caller with the same claims: a request keeps a new copy. */
export function isSameCaller(left: SessionCaller | undefined, right: SessionCaller | undefined): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

/** Whether two callers a session kept are one signed-in caller, whatever their claims, or both anonymous. */
function isSamePerson(left: SessionCaller | undefined, right: SessionCaller): boolean {
  return principalScopeIdentity(callerAuthInfoOf(left)) === principalScopeIdentity(callerAuthInfoOf(right));
}

/** Whether a session's caller was last seen with credentials that have since expired. */
export function hasExpiredCaller(session: Pick<RegisteredServer, 'caller'>): boolean {
  const expiresAt = session.caller?.expiresAt;
  return expiresAt !== undefined && expiresAt * 1000 < Date.now();
}

/**
 * MCP logging level priority (lower number = more verbose).
 * Uses LoggingLevel from MCP SDK for type safety.
 */
export const MCP_LOGGING_LEVEL_PRIORITY: Record<LoggingLevel, number> = {
  debug: 0,
  info: 1,
  notice: 2,
  warning: 3,
  error: 4,
  critical: 5,
  alert: 6,
  emergency: 7,
};

/**
 * MCP notification method types per the 2025-11-25 specification. A change to the skills is announced with
 * `notifications/resources/list_changed`, since each skill's `SKILL.md` is a listed resource (SEP-2640).
 */
export type McpNotificationMethod =
  | 'notifications/resources/list_changed'
  | 'notifications/tools/list_changed'
  | 'notifications/prompts/list_changed'
  | 'notifications/resources/updated'
  | 'notifications/message'
  | 'notifications/progress'
  | 'notifications/tasks/status';

/**
 * Information about a registered MCP server/transport connection.
 */
export interface RegisteredServer {
  /** Unique session identifier */
  sessionId: string;
  /** The MCP server instance */
  server: McpServer;
  /** Timestamp when the server was registered */
  registeredAt: number;
  /** True for a connection a host opened in process, which leaves the session to a client over a network */
  isInProcess?: boolean;
  /** True for the process's stdio connection: Claude Code, which spawns it, declares no `claude/channel` capability */
  stdio?: boolean;
  /** The caller of the session's latest request, without its token: an event pushed to the session is checked against it */
  caller?: SessionCaller;
  /** Settles when what was sent so far to a session whose caller's grant entry is checked is written or dropped */
  pushes?: Promise<void>;
  /** The platform bindings (`this.workerEnv`) of the session's latest subscribing request: an update is checked with them */
  platformEnv?: unknown;
  /** The URIs of the resources whose updates the connection's client subscribed to */
  resourceUris?: Set<string>;
  /** Throws when the session has no room to keep a subscription to one more URI */
  assertRoomFor?: (uri: string) => void;
  /** The channel messages the connection's caller may still answer, by the reply token each was sent with */
  replyTokens?: Map<string, SentChannelNotification>;
  /** Client capabilities from the initialize request */
  clientCapabilities?: ClientCapabilities;
  /** Client info (name/version) from the initialize request */
  clientInfo?: ClientInfo;
  /** Detected AI platform type based on client info */
  platformType?: AIPlatformType;
  /** Cached roots from the client (invalidated on roots/list_changed) */
  cachedRoots?: Root[];
  /** Timestamp when roots were last fetched */
  rootsFetchedAt?: number;
  /** How often the client said that its roots changed */
  rootsChanges?: number;
  /** Aborts when the connection leaves, which ends the questions its client has not answered; a new session does not */
  left?: AbortController;
  /**
   * What the connection before it declared (`client`: of itself), which stays with the session when this one leaves it.
   * `ownChannels`: the client of this one chose for itself which of them it follows, be it none
   */
  inherited?: Omit<SessionConnection, 'registered'> & { client?: boolean; ownChannels?: boolean };
}

/** How many sessions the server released run their `onSessionEnd()` hooks at a time. */
const SESSION_END_TURNS = 10;

/**
 * NotificationService manages server→client notifications per MCP 2025-11-25 spec.
 *
 * It tracks all active MCP server instances and broadcasts notifications when
 * registries (resources, tools, prompts) change.
 *
 * It also manages resource subscriptions per session, allowing clients to
 * subscribe to specific resource URIs and receive notifications when they change.
 *
 * @example
 * ```typescript
 * // In LocalTransportAdapter after server.connect()
 * scope.notifications.registerServer(sessionId, this.server);
 *
 * // On session close
 * scope.notifications.unregisterServer(sessionId);
 *
 * // Resource subscriptions
 * scope.notifications.subscribeResource(sessionId, 'file://path/to/file');
 * scope.notifications.unsubscribeResource(sessionId, 'file://path/to/file');
 * ```
 */
export class NotificationService {
  private readonly logger: FrontMcpLogger;
  private readonly servers = new Map<string, RegisteredServer>();
  /** The in-process connections whose session another connection has, in the order they came. */
  private readonly waitingConnections: SessionConnection[] = [];
  private readonly unsubscribers: Array<() => void> = [];
  /** Maps session ID to set of subscribed channel names */
  private readonly channelSubscriptions = new Map<string, Set<string>>();
  /** Maps session ID to minimum log level for that session */
  private readonly logLevels = new Map<string, LoggingLevel>();
  /**
   * Set of terminated session IDs (for session invalidation on DELETE).
   * Uses LRU-style eviction to prevent unbounded memory growth.
   */
  private readonly terminatedSessions = new Set<string>();
  /**
   * The terminated sessions whose end a DELETE confirmed (answered 204). Another DELETE of one has
   * no session left to end. A subset of `terminatedSessions`, evicted with it.
   */
  private readonly endedSessions = new Set<string>();
  /** Which termination of each terminated session is current, so a DELETE records only the end it made. */
  private readonly terminationEpochs = new Map<string, number>();
  private terminationCount = 0;
  /** The `onSessionEnd()` runs still going, by session id: a DELETE waits for its own before it answers. */
  private readonly sessionEndRuns = new Map<string, Promise<void>>();

  /** The last run of each place, for sessions whose hooks run in turn. */
  private readonly sessionEndTurns: Promise<void>[] = Array.from({ length: SESSION_END_TURNS }, () =>
    Promise.resolve(),
  );
  private nextSessionEndTurn = 0;
  /** Maximum number of terminated sessions to track before eviction */
  private static readonly MAX_TERMINATED_SESSIONS = 10000;
  /** Carries changes to the streams that are open in other places; undefined where this server has them all. */
  changes?: ChangeHub;
  /** Hands what a run tells the client of its session over to the place that has the session, while it runs. */
  private messagesElsewhere?: SessionMessageSender;

  constructor(
    private readonly scope: Scope,
    private readonly options: {
      maxTerminatedSessions?: number;
    } = {},
  ) {
    this.logger = scope.logger.child('NotificationService');
  }

  private get maxTerminatedSessions(): number {
    return this.options.maxTerminatedSessions ?? NotificationService.MAX_TERMINATED_SESSIONS;
  }

  /**
   * Initialize the notification service and subscribe to registry changes.
   * Called after all registries are ready.
   */
  async initialize(): Promise<void> {
    const { metadata, id: scopeId } = this.scope;
    const hub = changeHubHostOf(metadata);
    if (hub) {
      const { ChangeHub } = await import('./change-hub.js');
      const changes = new ChangeHub(hub, { name: metadata.info.name, scopeId }, this.logger);
      this.changes = changes;
      // A call of the clock is no request, which the platform would keep for as long as a change is on its way
      const label = 'The changes told to open streams';
      const settle = () => changes.settled();
      const stop = serverClockOf(metadata)?.add({ label, run: async () => undefined, settle });
      if (stop) this.unsubscribers.push(stop);
    }
    this.logger.verbose('Initializing notification service');

    // Subscribe to resource changes
    const unsubResources = this.scope.resources.subscribe({ immediate: false }, (event) => {
      if (event.changeScope === 'global') {
        if (event.kind === 'updated' && event.updatedUri) {
          // Content-level change: notify only subscribers of this specific URI
          this.notifyResourceUpdated(event.updatedUri);
          if (!event.isInStore) void this.changes?.publish({ kind: 'resource', uri: event.updatedUri });
        } else if (announcesListChangeNow(this.scope, 'resources')) {
          // Structural change (added/removed/reset): broadcast list_changed to all sessions
          this.broadcastNotification('notifications/resources/list_changed');
        }
      }
    });
    this.unsubscribers.push(unsubResources);

    // Subscribe to tool changes
    const unsubTools = this.scope.tools.subscribe({ immediate: false }, (event) => {
      if (event.changeScope === 'global' && announcesListChangeNow(this.scope, 'tools')) {
        this.broadcastNotification('notifications/tools/list_changed');
      }
    });
    this.unsubscribers.push(unsubTools);

    // Subscribe to prompt changes
    const unsubPrompts = this.scope.prompts.subscribe({ immediate: false }, (event) => {
      if (event.changeScope === 'global' && announcesListChangeNow(this.scope, 'prompts')) {
        this.broadcastNotification('notifications/prompts/list_changed');
      }
    });
    this.unsubscribers.push(unsubPrompts);

    this.logger.info('Notification service initialized with registry subscriptions');
  }

  /**
   * Register an MCP server instance for receiving notifications.
   * Call this when a transport connection is established. A session that an in-process connection has goes to this
   * one, a client over a network, and that connection waits for it as the first.
   *
   * @param sessionId - Unique session identifier
   * @param server - The MCP server instance
   * @param connection - `stdio: true` for the process's stdio connection
   * @returns true if the server has the session now, false if another connection keeps it
   */
  registerServer(sessionId: string, server: McpServer, connection: { stdio?: boolean } = {}): boolean {
    const holder = this.sessionConnection(sessionId);
    if (holder && !holder.registered.isInProcess) {
      this.logger.warn(`Server already registered for session: ${sessionId.slice(0, 20)}...`);
      return false;
    }
    const registered: RegisteredServer = { sessionId, server, registeredAt: Date.now() };
    if (connection.stdio) registered.stdio = true;
    if (holder) {
      this.waitingConnections.unshift(withoutInherited(holder));
      this.logLevels.delete(sessionId);
      this.channelSubscriptions.delete(sessionId);
    }
    // The client goes on with what the connection in process found in the session, not with what that one chose
    const { logLevel, channelNames } = holder?.registered.inherited ?? {};
    this.registerConnection({ registered, logLevel, channelNames });

    this.logger.verbose(`Registered server for session: ${sessionId.slice(0, 20)}... (total: ${this.servers.size})`);
    return true;
  }

  /**
   * Unregister an MCP server instance.
   * Call this when a transport connection is closed.
   * Also cleans up any resource subscriptions for this session. An in-process connection that waits for the session has
   * it from then on.
   *
   * @param sessionId - The session identifier to unregister
   * @param server - The connection that ends: a session that another one has stays with that one
   * @returns true if the server was registered and is now unregistered, false if not found
   */
  unregisterServer(sessionId: string, server?: McpServer): boolean {
    const registered = this.servers.get(sessionId);
    const isUnregistered = this.freeSession(sessionId, server);
    if (isUnregistered) registered?.left?.abort();
    return isUnregistered;
  }

  /** Take a session from its connection, which may go on in another one: the questions to its client stay open. */
  private freeSession(sessionId: string, server?: McpServer): boolean {
    const session = this.sessionConnection(sessionId);
    if (server !== undefined && session?.registered.server !== server) return false;
    const deleted = this.servers.delete(sessionId);

    // Clean up resource subscriptions for this session
    const subCount = this.endSubscriptions(session?.registered);

    // Clean up channel subscriptions for this session
    const channelSubCount = this.channelSubscriptions.get(sessionId)?.size ?? 0;
    this.channelSubscriptions.delete(sessionId);

    // Clean up log level setting for this session
    const hadLogLevel = this.logLevels.delete(sessionId);

    if (deleted) {
      this.logger.verbose(
        `Unregistered server for session: ${sessionId.slice(0, 20)}... (remaining: ${
          this.servers.size
        }, cleaned ${subCount} resource sub(s), ${channelSubCount} channel sub(s)${hadLogLevel ? ', removed log level' : ''})`,
      );
    }
    const next = this.takeWaiting(sessionId);
    if (next) this.registerConnection(inheritedFrom(session, next));
    return deleted;
  }

  /** End the resource subscriptions of a connection, and give how many it had. */
  private endSubscriptions(registered: RegisteredServer | undefined): number {
    const uris = registered?.resourceUris;
    if (!uris) return 0;
    for (const uri of uris) this.scope.resources.unwatchUri(uri);
    delete registered.resourceUris;
    return uris.size;
  }

  /**
   * Give an in-process connection the session `sessionId`, for `caller`. A session has one connection; another one that
   * a host gives the same id waits, and has the session once the connection before it left.
   */
  enterSession(sessionId: string, server: McpServer, caller: SessionCaller): void {
    this.placeConnection({ registered: { sessionId, server, registeredAt: Date.now(), caller, isInProcess: true } });
  }

  /**
   * Go on with a connection under another session id, for another caller. What the client declared, its log level and
   * the channels it follows move; its resource subscriptions end, as the caller before made them, and its roots are
   * asked for again. A session that another connection has under the same id stays with that connection.
   */
  moveSession(sessionId: string, newSessionId: string, server: McpServer): void {
    const connection = this.takeConnection(sessionId, server);
    if (!connection) return;
    const { cachedRoots: _roots, rootsFetchedAt: _fetchedAt, replyTokens: _tokens, ...own } = connection.registered;
    this.placeConnection({ ...connection, registered: { ...own, sessionId: newSessionId, caller: undefined } });
  }

  /** End an in-process connection. A session that another connection has under the same id stays with that one. */
  leaveSession(sessionId: string, server: McpServer): void {
    this.takeConnection(sessionId, server)?.registered.left?.abort();
  }

  /** End a session no connection has any more, and wait for what `onSessionEnd()` releases. */
  async endLeftSession(sessionId: string, options: { hasBegun?: boolean } = {}): Promise<void> {
    if (this.servers.has(sessionId)) return;
    this.terminateSession(sessionId, options);
    await this.sessionEndSettled(sessionId);
  }

  /** Register a connection for its session, or let it wait while another one has the session. */
  private placeConnection(connection: SessionConnection): void {
    if (this.servers.has(connection.registered.sessionId)) this.waitingConnections.push(connection);
    else this.registerConnection(connection);
  }

  private registerConnection({ registered, logLevel, channelNames }: SessionConnection): void {
    this.servers.set(registered.sessionId, registered);
    if (logLevel) this.logLevels.set(registered.sessionId, logLevel);
    if (channelNames) this.channelSubscriptions.set(registered.sessionId, new Set(channelNames));
  }

  /** The connection that has a session, with what was declared under the session's id. */
  private sessionConnection(sessionId: string): SessionConnection | undefined {
    const registered = this.servers.get(sessionId);
    if (!registered) return undefined;
    const channelNames = this.channelSubscriptions.get(sessionId);
    return {
      registered,
      logLevel: this.logLevels.get(sessionId),
      channelNames: channelNames && new Set(channelNames),
    };
  }

  /**
   * Take a connection out of its session, with what its client declared; undefined for one that is not in it. Its
   * resource subscriptions end. The next one that waits for the session goes on with what was declared under the id.
   */
  private takeConnection(sessionId: string, server: McpServer): SessionConnection | undefined {
    const session = this.sessionConnection(sessionId);
    if (this.freeSession(sessionId, server)) return session && withoutInherited(session);
    const own = this.takeWaiting(sessionId, server);
    this.endSubscriptions(own?.registered);
    return own;
  }

  /**
   * The connection that gets what a request sends, with its log level: the one the request came on, also while another
   * one has the session, and nobody once that connection is closed or goes on for another caller. Without `connection`,
   * the one that has the session.
   */
  private recipientOf(sessionId: string, connection: McpServer | undefined): SessionConnection | undefined {
    const holder = this.sessionConnection(sessionId);
    if (!connection || holder?.registered.server === connection) return holder;
    return this.waitingConnectionOf(sessionId, connection);
  }

  /** The connection that has a session, or the one of `server`, which may wait for it. */
  private registeredFor(sessionId: string, server?: McpServer): RegisteredServer | undefined {
    const registered = this.servers.get(sessionId);
    if (server === undefined || registered?.server === server) return registered;
    return this.waitingConnectionOf(sessionId, server)?.registered;
  }

  /** The connection whose client declares itself: that takes the place of all it found from the one before it. */
  private declaringFor(sessionId: string, server: McpServer | undefined): RegisteredServer | undefined {
    const registered = this.registeredFor(sessionId, server);
    if (registered?.inherited?.client) {
      forgetClient(registered);
      delete registered.inherited.client;
    }
    return registered;
  }

  /** Every connection, also one that waits for a session another one has. */
  private connections(): RegisteredServer[] {
    return [...this.servers.values(), ...this.waitingConnections.map(({ registered }) => registered)];
  }

  /** The connection of `server` while it waits for a session that another one has; undefined when it does not wait. */
  private waitingConnectionOf(sessionId: string, server: McpServer | undefined): SessionConnection | undefined {
    return this.waitingConnections.find(
      ({ registered }) => registered.server === server && registered.sessionId === sessionId,
    );
  }

  /** The connection that waits for a session, the first one unless `server` names it; it waits no more. */
  private takeWaiting(sessionId: string, server?: McpServer): SessionConnection | undefined {
    const index = this.waitingConnections.findIndex(
      ({ registered }) => registered.sessionId === sessionId && (server === undefined || registered.server === server),
    );
    return index === -1 ? undefined : this.waitingConnections.splice(index, 1)[0];
  }

  /**
   * End a session: release what is kept for it, and add its ID to the terminated set, preventing further use of this
   * session ID. Every end of a session comes here: its client's DELETE, the close of its legacy SSE stream or of its
   * in-process connection, its release when idle, expired or making room for another, and its end on another instance.
   * The providers' `onSessionEnd()` hooks run once, however many of these come together.
   *
   * Note: For stateless sessions (encrypted JWTs), the session ID cannot be
   * truly "invalidated" cryptographically, but we track it in memory to reject
   * future requests with this session ID on this server instance.
   *
   * @param sessionId - The session ID to terminate
   * @param options.inTurn - Run the hooks a few sessions at a time: nobody waits for them, and many sessions may end at once
   * @param options.hasBegun - `false` for a session that was never initialized and got no other request: no hook runs
   * @returns true if the session was registered and is now terminated
   */
  terminateSession(sessionId: string, options: { inTurn?: boolean; hasBegun?: boolean } = {}): boolean {
    const hasEnded = this.terminatedSessions.has(sessionId);
    // First unregister the server (cleans up subscriptions, log levels, etc.), and each connection that has it next
    let wasRegistered = false;
    while (this.unregisterServer(sessionId)) wasRegistered = true;

    // Cleanup SESSION-scoped providers to prevent memory leak
    // This is critical: without cleanup, terminated session providers remain cached forever
    this.scope.providers.cleanupSession(sessionId);
    this.logger.verbose(`Cleaned up provider cache for terminated session: ${sessionId.slice(0, 20)}...`);
    this.scope.skillSession?.endSession(sessionId).catch((error: unknown) => {
      this.logger.warn(`Failed to forget the skill session of ${sessionId.slice(0, 20)}...: ${String(error)}`);
    });
    this.scope.mcpClientService?.endClientSession(sessionId);
    if (!hasEnded && options.hasBegun !== false) this.runSessionEndHooks(sessionId, options.inTurn === true);

    // Add to terminated sessions set (even if not registered, to handle edge cases)
    // Implement LRU-style eviction to prevent unbounded memory growth
    if (!hasEnded && this.terminatedSessions.size >= this.maxTerminatedSessions) {
      // Remove the oldest entry (first item in Set maintains insertion order)
      const oldest = this.terminatedSessions.values().next().value;
      if (oldest) {
        this.terminatedSessions.delete(oldest);
        this.endedSessions.delete(oldest);
        this.terminationEpochs.delete(oldest);
        this.logger.verbose(`Evicted oldest terminated session to make room: ${oldest.slice(0, 20)}...`);
      }
    }
    this.terminatedSessions.add(sessionId);
    if (!hasEnded) this.terminationEpochs.set(sessionId, ++this.terminationCount);
    this.logger.verbose(
      `Terminated session: ${sessionId.slice(0, 20)}... (total terminated: ${this.terminatedSessions.size})`,
    );

    return wasRegistered;
  }

  /**
   * Run the providers' `onSessionEnd()` hooks for a session that ended, and keep the run until it settles so a DELETE can
   * wait for it ({@link sessionEndSettled}). The hooks log their own failures.
   */
  private runSessionEndHooks(sessionId: string, inTurn: boolean): void {
    const turn = this.nextSessionEndTurn++ % this.sessionEndTurns.length;
    const earlier = [this.sessionEndRuns.get(sessionId), inTurn ? this.sessionEndTurns[turn] : undefined];
    const run = Promise.all(earlier)
      .then(() => this.scope.providers.runSessionEndHooks?.(sessionId, this.logger))
      .catch((error: unknown) => {
        this.logger.warn(`Failed to run the session-end hooks of ${sessionId.slice(0, 20)}...: ${String(error)}`);
      })
      .finally(() => {
        if (this.sessionEndRuns.get(sessionId) === run) this.sessionEndRuns.delete(sessionId);
      });
    this.sessionEndRuns.set(sessionId, run);
    if (inTurn) this.sessionEndTurns[turn] = run;
  }

  /** Resolves once the `onSessionEnd()` hooks started for a session have run; at once when none is running. */
  sessionEndSettled(sessionId: string): Promise<void> {
    return this.sessionEndRuns.get(sessionId) ?? Promise.resolve();
  }

  /**
   * Check if a session has been terminated.
   * Used during session verification to reject requests with terminated session IDs.
   *
   * @param sessionId - The session ID to check
   * @returns true if the session has been terminated
   */
  isSessionTerminated(sessionId: string): boolean {
    return this.terminatedSessions.has(sessionId);
  }

  /**
   * Remove a session from the terminated set.
   * Called when a terminated session is being re-initialized with the same session ID.
   */
  unmarkTerminated(sessionId: string): void {
    this.terminatedSessions.delete(sessionId);
    this.endedSessions.delete(sessionId);
    this.terminationEpochs.delete(sessionId);
  }

  /** The current termination of a terminated session, to hand to `markSessionEnded`; undefined when not terminated. */
  terminationEpoch(sessionId: string): number | undefined {
    return this.terminationEpochs.get(sessionId);
  }

  /**
   * Record that a DELETE ended a terminated session and confirmed it, so a later DELETE of the same
   * id is answered as one naming no session. A DELETE answered with a retryable error is not
   * recorded: its retry still has the end to confirm. With `epoch`, the end is recorded only while that
   * termination is still current, so a slow DELETE never records the end of a later lifetime of the id.
   */
  markSessionEnded(sessionId: string, epoch?: number): void {
    if (!this.terminatedSessions.has(sessionId)) return;
    if (epoch !== undefined && this.terminationEpochs.get(sessionId) !== epoch) return;
    this.endedSessions.add(sessionId);
  }

  /** Whether a DELETE already ended this session (and it was not re-initialized since). */
  isSessionEnded(sessionId: string): boolean {
    return this.endedSessions.has(sessionId);
  }

  /**
   * Broadcast a notification to all registered servers, but a session last seen with credentials that have since
   * expired (`hasExpiredCaller()`).
   *
   * @param method - The MCP notification method
   * @param params - Optional notification parameters
   */
  broadcastNotification(method: McpNotificationMethod, params?: Record<string, unknown>): void {
    if (this.servers.size === 0) {
      this.logger.verbose(`No servers registered for notification: ${method}`);
      return;
    }

    this.logger.verbose(`Broadcasting ${method} to ${this.servers.size} server(s)`);

    for (const registered of this.connections()) {
      if (hasExpiredCaller(registered)) continue;
      this.sendNotificationToServer(registered.server, registered.sessionId, method, params);
    }
  }

  /**
   * Send a notification to a specific session.
   *
   * @param sessionId - The target session
   * @param method - The MCP notification method
   * @param params - Optional notification parameters
   * @param connection - The connection it is for, when another one may have the session: nobody gets it once that is gone
   */
  sendNotificationToSession(
    sessionId: string,
    method: McpNotificationMethod,
    params?: Record<string, unknown>,
    connection?: McpServer,
  ): void {
    const registered = this.registeredFor(sessionId, connection);
    if (!registered && connection) return;
    const isStatus = method === 'notifications/tasks/status';
    if (!registered && isStatus && this.messagesElsewhere?.send(sessionId, { kind: 'status', params: params ?? {} })) {
      return;
    }
    if (!registered) {
      // HA: the session lives on another pod — relay the notification to its owner.
      const relay = this.scope.haManager?.getRelay();
      const transportService = this.scope.transportService;
      if (relay && transportService) {
        this.logger.debug(`[HA] Relaying notification ${method} for non-local session ${sessionId.slice(0, 20)}...`);
        // Fire-and-forget relay — best effort for cross-pod delivery
        void this.relayNotification(sessionId, method, params);
        return;
      }
      this.logger.warn(`Cannot send notification to unregistered session: ${sessionId.slice(0, 20)}...`);
      return;
    }

    this.sendNotificationToServer(registered.server, sessionId, method, params);
  }

  /**
   * Deliver a notification another pod relayed for a session this pod serves.
   * Never relayed further: a session that is not (or no longer) local here is dropped.
   *
   * @returns Whether the session was found on this pod.
   */
  deliverRelayedNotification(sessionId: string, method: string, params?: Record<string, unknown>): boolean {
    const registered = this.servers.get(sessionId);
    if (!registered) {
      this.logger.verbose(`[HA] Relayed ${method} for session ${sessionId.slice(0, 20)}... not served here — dropped`);
      return false;
    }
    this.sendNotificationToServer(registered.server, sessionId, method as McpNotificationMethod, params);
    return true;
  }

  /**
   * Write what a run elsewhere tells the client of a session held here on the stream the client has open, while the
   * credentials it was last seen with hold. `messages` are those a `SessionMessageReader` read. Never handed on.
   */
  writeSessionMessages(sessionId: string, messages: readonly SessionMessage[]): void {
    const registered = this.servers.get(sessionId);
    if (!registered || hasExpiredCaller(registered)) return;
    for (const message of messages) {
      if (message.kind === 'log') {
        this.sendLogMessageToSession(sessionId, message.level, message.logger, message.data);
      } else if (message.kind === 'status' || message.kind === 'progress') {
        const method = message.kind === 'status' ? 'notifications/tasks/status' : 'notifications/progress';
        this.sendNotificationToServer(registered.server, sessionId, method, message.params);
      }
    }
  }

  /**
   * Do the `work` of a run that the session `sessionId` owns, and pass on what it tells the client of that session,
   * where another place holds it. Resolves once the last of it arrived there.
   */
  async tellingElsewhere(sessionId: string | undefined, work: () => Promise<void>): Promise<void> {
    const sender = sessionMessageSenderOf(this.scope.metadata);
    if (!sender || sessionId === undefined) return work();
    sender.startFor(sessionId, this.logger);
    this.messagesElsewhere = sender;
    try {
      await work();
    } finally {
      await sender.settled();
    }
  }

  /** The run that tells its session was ended by somebody who told the session: it says nothing more. */
  endTellingElsewhere(): void {
    this.messagesElsewhere?.endAtOnce();
  }

  /** Tell every client that the list of resources changed, though no entry was added or removed here. */
  announceResourceListChange(): void {
    this.broadcastNotification('notifications/resources/list_changed');
    void this.changes?.publish({ kind: 'resource-list' });
  }

  /**
   * Tell the sessions held here what changes in other places, each after the checks of its own caller, for as long as
   * a stream of theirs is open. Undefined where nothing changes in other places.
   */
  followChanges(sessionId: string): ChangeListener | undefined {
    const { caller } = this.servers.get(sessionId) ?? {};
    const holder = principalScopeIdentity(callerAuthInfoOf(caller)) ?? sessionId;
    return this.changes?.listen({ holder, max: MAX_LISTEN_STREAMS }, (change, isOwn) => {
      if (isOwn) return;
      if (change.kind === 'resource') this.notifyResourceUpdated(change.uri);
      if (change.kind === 'resource-list') this.broadcastNotification('notifications/resources/list_changed');
    });
  }

  /** Publish a notification to the pod that owns the session (looked up on the transport bus). */
  private async relayNotification(
    sessionId: string,
    method: McpNotificationMethod,
    params?: Record<string, unknown>,
  ): Promise<void> {
    const label = sessionId.slice(0, 20);
    try {
      const owner = await this.scope.transportService?.lookupSessionOwner(sessionId);
      const relay = this.scope.haManager?.getRelay();
      if (!owner || !relay || owner.nodeId === this.scope.haManager?.getNodeId()) {
        this.logger.warn(`Cannot send notification to unregistered session: ${label}...`);
        return;
      }
      await relay.publish(owner.nodeId, sessionId, { method, params });
    } catch {
      this.logger.warn(`[HA] Failed to relay notification ${method} to session ${label}...`);
    }
  }

  /**
   * Subscribe a session to receive notifications when a specific resource changes.
   *
   * @param sessionId - The session to subscribe
   * @param uri - The resource URI to subscribe to
   * @param platformEnv - The subscribing request's platform bindings, which each update's access check runs with
   * @param server - The connection the client subscribes on, when another one may have the session (in process)
   * @returns true if this is a new subscription, false if already subscribed
   * @throws InvalidInputError when the session already holds {@link MAX_RESOURCE_SUBSCRIPTIONS} other subscriptions, or
   *   the URI is longer than {@link MAX_SUBSCRIBED_URI_LENGTH}
   */
  subscribeResource(sessionId: string, uri: string, platformEnv?: unknown, server?: McpServer): boolean {
    assertSubscribableUri(uri);
    const registered = this.registeredFor(sessionId, server);
    const held = registered?.resourceUris;
    if (held && held.size >= MAX_RESOURCE_SUBSCRIPTIONS && !held.has(uri)) {
      throw new InvalidInputError(
        `A session holds at most ${MAX_RESOURCE_SUBSCRIPTIONS} resource subscriptions: unsubscribe from one first`,
      );
    }
    if (!registered) {
      this.logger.warn(`Cannot subscribe unregistered session ${sessionId.slice(0, 20)}... to resource ${uri}`);
      return false;
    }
    const isNew = !held?.has(uri);
    if (isNew) registered.assertRoomFor?.(uri);
    if (platformEnv !== undefined) registered.platformEnv = platformEnv;

    (registered.resourceUris ??= new Set()).add(uri);

    if (isNew) {
      this.scope.resources.watchUri(uri);
      this.logger.verbose(`Session ${sessionId.slice(0, 20)}... subscribed to resource ${uri}`);
    }

    return isNew;
  }

  /**
   * Unsubscribe a session from a specific resource.
   *
   * @param sessionId - The session to unsubscribe
   * @param uri - The resource URI to unsubscribe from
   * @param server - The connection the client unsubscribes on, when another one may have the session (in process)
   * @returns true if the subscription was removed, false if not subscribed
   */
  unsubscribeResource(sessionId: string, uri: string, server?: McpServer): boolean {
    const wasSubscribed = this.registeredFor(sessionId, server)?.resourceUris?.delete(uri) ?? false;

    if (wasSubscribed) {
      this.scope.resources.unwatchUri(uri);
      this.logger.verbose(`Session ${sessionId.slice(0, 20)}... unsubscribed from resource ${uri}`);
    }

    return wasSubscribed;
  }

  /**
   * Check if a session is subscribed to a specific resource.
   *
   * @param sessionId - The session to check
   * @param uri - The resource URI
   * @returns true if subscribed
   */
  isSubscribed(sessionId: string, uri: string): boolean {
    return this.servers.get(sessionId)?.resourceUris?.has(uri) ?? false;
  }

  /**
   * Get all sessions subscribed to a specific resource.
   *
   * @param uri - The resource URI
   * @returns Array of session IDs subscribed to this resource
   */
  getSubscribersForResource(uri: string): string[] {
    const subscribers: string[] = [];
    for (const [sessionId, { resourceUris }] of this.servers) {
      if (resourceUris?.has(uri)) {
        subscribers.push(sessionId);
      }
    }
    return subscribers;
  }

  /**
   * Send a resource update notification to subscribed sessions only.
   * Per MCP 2025-11-25 spec, only sessions that have subscribed to this
   * resource via `resources/subscribe` will receive the notification, and only while their caller may still read it.
   * A connection in process gets it also while another one has its session.
   *
   * @param uri - The resource URI that was updated
   */
  notifyResourceUpdated(uri: string): void {
    const subscribers = this.connections().filter(({ resourceUris }) => resourceUris?.has(uri));

    if (subscribers.length === 0) {
      this.logger.verbose(`No subscribers for resource ${uri}, skipping notification`);
      return;
    }

    this.logger.verbose(`Notifying ${subscribers.length} subscriber(s) of resource update: ${uri}`);

    for (const registered of subscribers) {
      void this.notifyIfStillReadable(registered, uri);
    }
  }

  /** Tell a subscribed connection of an update when `resources:subscribe` still admits its latest, unexpired caller. */
  private async notifyIfStillReadable(registered: RegisteredServer, uri: string): Promise<void> {
    if (hasExpiredCaller(registered)) return;
    const { sessionId, server } = registered;
    const { callerMayStillRead } = await import('./resource-update-access.js');
    let { caller, platformEnv } = registered;
    // The check is async: a request meanwhile may replace the caller or the bindings, which are then checked in their turn
    for (let attempt = 0; attempt < MAX_CALLER_RECHECKS; attempt++) {
      const mayRead = await callerMayStillRead(this.scope, { sessionId, platformEnv }, caller, uri);
      const current = this.registeredFor(sessionId, server);
      if (!current?.resourceUris?.has(uri) || hasExpiredCaller(current)) return;
      if (isSameCaller(current.caller, caller) && current.platformEnv === platformEnv) {
        if (mayRead) this.sendNotificationToServer(server, sessionId, 'notifications/resources/updated', { uri });
        return;
      }
      ({ caller, platformEnv } = current);
    }
  }

  // =====================================================
  // Channel Subscriptions (session-scoped)
  // =====================================================

  /**
   * Subscribe a session to receive notifications from a specific channel.
   * Only sessions subscribed to a channel will receive its notifications.
   *
   * @param sessionId - The session to subscribe
   * @param channelName - The channel name to subscribe to
   * @returns true if this is a new subscription
   */
  subscribeChannel(sessionId: string, channelName: string): boolean {
    if (!this.servers.has(sessionId)) {
      this.logger.warn(`Cannot subscribe unregistered session ${sessionId.slice(0, 20)}... to channel ${channelName}`);
      return false;
    }

    let sessionSubs = this.channelSubscriptions.get(sessionId);
    if (!sessionSubs) {
      sessionSubs = new Set();
      this.channelSubscriptions.set(sessionId, sessionSubs);
    }

    this.servers.get(sessionId)?.inherited?.channelNames?.delete(channelName);
    const isNew = !sessionSubs.has(channelName);
    sessionSubs.add(channelName);

    if (isNew) {
      this.logger.verbose(`Session ${sessionId.slice(0, 20)}... subscribed to channel "${channelName}"`);
    }
    return isNew;
  }

  /**
   * Unsubscribe a session from a specific channel.
   *
   * @param sessionId - The session to unsubscribe
   * @param channelName - The channel name
   * @returns true if the subscription was removed
   */
  unsubscribeChannel(sessionId: string, channelName: string): boolean {
    const sessionSubs = this.channelSubscriptions.get(sessionId);
    if (!sessionSubs) return false;

    // (An empty set stays: to follow no channel is a choice too)
    const isRemoved = sessionSubs.delete(channelName);
    const inherited = this.servers.get(sessionId)?.inherited;
    if (inherited && isRemoved) inherited.ownChannels = true;
    return isRemoved;
  }

  /**
   * Subscribe a session to ALL available channels at once.
   * Convenience method called during initialization when a session has claude/channel capability.
   *
   * @param sessionId - The session to subscribe
   * @param channelNames - Array of all channel names to subscribe to
   * @param server - The connection that subscribes: one that waits for the session follows them once it has it, and one
   * in process that went on for another caller meanwhile in the session it has now
   */
  subscribeAllChannels(sessionId: string, channelNames: string[], server?: McpServer): void {
    const waiting = this.waitingConnections.find(({ registered }) => registered.server === server);
    if (waiting) {
      waiting.channelNames = new Set(channelNames);
      return;
    }
    let registered = this.servers.get(sessionId);
    if (server && registered?.server !== server) {
      registered = [...this.servers.values()].find((each) => each.isInProcess && each.server === server);
      // One that closed while its channels were listed subscribes nobody else to them
      if (!registered) return;
    }
    if (server && registered) this.dropInheritedChannels(registered);
    for (const name of channelNames) {
      this.subscribeChannel(registered?.sessionId ?? sessionId, name);
    }
  }

  /**
   * What a connection chooses, be it no channel, takes the place of what was chosen under the session's id before. That
   * is kept for the client that comes back to the session.
   */
  private dropInheritedChannels({ sessionId, inherited }: RegisteredServer): void {
    const names = this.channelSubscriptions.get(sessionId) ?? new Set();
    for (const name of inherited?.channelNames ?? []) names.delete(name);
    if (inherited) inherited.ownChannels = true;
    this.channelSubscriptions.set(sessionId, names);
  }

  /**
   * Check if a session is subscribed to a specific channel.
   *
   * @param connection - The connection whose channels count, when another one may have the session (in process)
   */
  isChannelSubscribed(sessionId: string, channelName: string, connection?: McpServer): boolean {
    const names = connection
      ? this.recipientOf(sessionId, connection)?.channelNames
      : this.channelSubscriptions.get(sessionId);
    return names?.has(channelName) ?? false;
  }

  /**
   * Get all sessions subscribed to a specific channel.
   *
   * @param channelName - The channel name
   * @returns Array of session IDs subscribed to this channel
   */
  getSubscribersForChannel(channelName: string): string[] {
    const subscribers: string[] = [];
    for (const [sessionId, channels] of this.channelSubscriptions) {
      if (channels.has(channelName)) {
        subscribers.push(sessionId);
      }
    }
    return subscribers;
  }

  /**
   * Get all channel names a session is subscribed to.
   */
  getChannelSubscriptions(sessionId: string): string[] {
    const subs = this.channelSubscriptions.get(sessionId);
    return subs ? [...subs] : [];
  }

  /**
   * Get the number of registered servers.
   */
  get serverCount(): number {
    return this.servers.size;
  }

  /**
   * Set the minimum log level for a session.
   * Only log messages at or above this level will be sent to the session.
   * Per MCP spec, the default level when not set is determined by the server.
   *
   * @param sessionId - The session to configure
   * @param level - The minimum log level
   * @param server - The client's connection, when another one may have the session (in process)
   * @returns true if the session was found and level was set
   */
  setLogLevel(sessionId: string, level: LoggingLevel, server?: McpServer): boolean {
    const registered = this.registeredFor(sessionId, server);
    if (!registered) {
      this.logger.warn(`Cannot set log level for unregistered session: ${sessionId.slice(0, 20)}...`);
      return false;
    }

    const waiting = this.waitingConnectionOf(sessionId, server);
    if (waiting) waiting.logLevel = level;
    else this.logLevels.set(sessionId, level);
    delete registered.inherited?.logLevel;
    this.logger.verbose(`Set log level to '${level}' for session ${sessionId.slice(0, 20)}...`);
    return true;
  }

  /**
   * Get the current log level for a session.
   *
   * @param sessionId - The session to query
   * @returns The log level, or undefined if not set
   */
  getLogLevel(sessionId: string): LoggingLevel | undefined {
    return this.logLevels.get(sessionId);
  }

  /**
   * Send a log message to all sessions that have enabled the given level.
   * Per MCP 2025-11-25 spec, this sends a 'notifications/message' notification
   * to sessions whose configured minimum level allows this message through.
   *
   * @param level - The log level of this message
   * @param loggerName - Optional logger name/component identifier
   * @param data - The log message data (string or structured data)
   */
  sendLogMessage(level: LoggingLevel, loggerName: string | undefined, data: unknown): void {
    const messagePriority = MCP_LOGGING_LEVEL_PRIORITY[level];

    for (const [sessionId, { server }] of this.servers) {
      const sessionLevel = this.logLevels.get(sessionId);

      // If session hasn't set a level, skip (server decides default behavior)
      // Here we default to NOT sending unless explicitly subscribed
      if (!sessionLevel) {
        continue;
      }

      const sessionPriority = MCP_LOGGING_LEVEL_PRIORITY[sessionLevel];

      // Only send if message level >= session's minimum level
      if (messagePriority >= sessionPriority) {
        const params: Record<string, unknown> = {
          level,
          data,
        };
        if (loggerName) {
          params['logger'] = loggerName;
        }

        this.sendNotificationToServer(server, sessionId, 'notifications/message', params);
      }
    }
  }

  /**
   * Send a log message to a specific session, respecting its log level.
   *
   * @param sessionId - The target session
   * @param level - The log level of this message
   * @param loggerName - Optional logger name/component identifier
   * @param data - The log message data
   * @param relatedRequestId - The JSON-RPC id of the request it belongs to, whose response stream carries it
   * @param connection - The connection that request came on, when another one may have the session (in process)
   * @returns true if the message was sent (session exists and level allows)
   */
  sendLogMessageToSession(
    sessionId: string,
    level: LoggingLevel,
    loggerName: string | undefined,
    data: unknown,
    relatedRequestId?: RequestId,
    connection?: McpServer,
  ): boolean {
    const recipient = this.recipientOf(sessionId, connection);
    if (!recipient) {
      if (connection) return false;
      // The session's own level is applied where it is held
      return this.messagesElsewhere?.send(sessionId, { kind: 'log', level, logger: loggerName, data }) ?? false;
    }

    const { registered, logLevel: sessionLevel } = recipient;
    if (!sessionLevel) {
      // Session hasn't enabled logging
      return false;
    }

    const messagePriority = MCP_LOGGING_LEVEL_PRIORITY[level];
    const sessionPriority = MCP_LOGGING_LEVEL_PRIORITY[sessionLevel];

    if (messagePriority < sessionPriority) {
      // Message level is too verbose for this session
      return false;
    }

    const params: Record<string, unknown> = {
      level,
      data,
    };
    if (loggerName) {
      params['logger'] = loggerName;
    }

    this.sendNotificationToServer(
      registered.server,
      registered.sessionId,
      'notifications/message',
      params,
      relatedRequestId,
    );
    return true;
  }

  // =====================================================
  // Progress Notifications (MCP 2025-11-25)
  // =====================================================

  /**
   * Send a progress notification to a specific session.
   * Per MCP 2025-11-25 spec, this sends a 'notifications/progress' notification
   * using the progressToken from the original request.
   *
   * @param sessionId - The target session
   * @param progressToken - The progress token from the original request's _meta
   * @param progress - Current progress value (should increase monotonically)
   * @param total - Total progress value (optional)
   * @param message - Progress message (optional)
   * @param relatedRequestId - The JSON-RPC id of the request it belongs to, whose response stream carries it
   * @param connection - The connection that request came on, when another one may have the session (in process)
   * @returns true if the notification was sent
   */
  sendProgressNotification(
    sessionId: string,
    progressToken: ProgressToken,
    progress: number,
    total?: number,
    message?: string,
    relatedRequestId?: RequestId,
    connection?: McpServer,
  ): boolean {
    const params: ProgressNotificationParams = {
      progressToken,
      progress,
      ...(total !== undefined && { total }),
      ...(message !== undefined && { message }),
    };
    const registered = this.recipientOf(sessionId, connection)?.registered;
    if (!registered) {
      // Return false rather than throw - consistent with other notification methods
      // (sendLogMessageToSession, etc.) since notifications are best-effort and
      // shouldn't disrupt the caller's execution if session is gone
      if (connection) return false;
      return this.messagesElsewhere?.send(sessionId, { kind: 'progress', params: { ...params } }) ?? false;
    }

    this.sendNotificationToServer(
      registered.server,
      registered.sessionId,
      'notifications/progress',
      params,
      relatedRequestId,
    );
    return true;
  }

  // =====================================================
  // Client Capabilities & Roots API (MCP 2025-11-25)
  // =====================================================

  /**
   * Set client capabilities for a session.
   * Called during initialization to store what the client supports.
   *
   * @param sessionId - The session to configure
   * @param capabilities - The client's capabilities from the initialize request
   * @param server - The client's connection, when another one may have the session (in process)
   * @returns true if the session was found and capabilities were set
   */
  setClientCapabilities(sessionId: string, capabilities: ClientCapabilities, server?: McpServer): boolean {
    const registered = this.declaringFor(sessionId, server);
    if (!registered) {
      this.logger.warn(`Cannot set client capabilities for unregistered session: ${sessionId.slice(0, 20)}...`);
      return false;
    }

    registered.clientCapabilities = capabilities;
    // A client that sends no clientInfo has the platform its capabilities declare (MCP Apps); setClientInfo decides it
    if (!registered.clientInfo) registered.platformType = detectPlatformFromCapabilities(capabilities);
    this.logger.verbose(
      `Set client capabilities for session ${sessionId.slice(0, 20)}...: roots.listChanged=${
        capabilities.roots?.listChanged ?? false
      }`,
    );
    return true;
  }

  /**
   * Keep the caller of a session's latest request (see {@link sessionCallerOf}). A channel notification, and an event
   * with the `channel` option, is sent to the session only while these credentials have not expired; the event also
   * only when its own rules let this caller see it.
   *
   * @param server - The connection the caller calls on, when another one may have the session. Without it, an in-process
   * connection that has the session keeps the caller its host named
   * @returns true if the session was found
   */
  setCaller(sessionId: string, caller: SessionCaller, server?: McpServer): boolean {
    const registered = this.registeredFor(sessionId, server);
    if (!registered || (registered.isInProcess && !server)) return false;
    // A channel message is answered by the caller it was sent to
    if (registered.replyTokens && !isSamePerson(registered.caller, caller)) registered.replyTokens = undefined;
    registered.caller = caller;
    return true;
  }

  /**
   * Get client capabilities for a session.
   *
   * @param sessionId - The session to query
   * @param authInfo - The auth info of the request that asks: in process, it asks for the client the request came from,
   * also while another connection has the session
   * @returns The client's capabilities, or undefined if not set
   */
  getClientCapabilities(sessionId: string, authInfo?: object): ClientCapabilities | undefined {
    return this.registeredFor(sessionId, requestConnectionOf(authInfo))?.clientCapabilities;
  }

  /** Whether the server enables elicitation (`elicitation.enabled`): only then is a client asked to open a page. */
  get elicitationEnabled(): boolean {
    return this.scope.metadata.elicitation?.enabled === true;
  }

  /**
   * Set client info for a session and auto-detect the AI platform type.
   * Called during initialization to store who the client is.
   * Uses the scope's platform detection configuration for custom mappings.
   *
   * @param sessionId - The session to configure
   * @param clientInfo - The client's info (name/version) from the initialize request
   * @param server - The client's connection, when another one may have the session (in process)
   * @returns The detected platform type, or undefined if the session was not found
   */
  setClientInfo(sessionId: string, clientInfo: ClientInfo, server?: McpServer): AIPlatformType | undefined {
    const registered = this.declaringFor(sessionId, server);
    if (!registered) {
      this.logger.warn(`Cannot set client info for unregistered session: ${sessionId.slice(0, 20)}...`);
      return undefined;
    }

    registered.clientInfo = clientInfo;
    // Use platform detection config from scope if available, with the capabilities the client
    // declared (stored first by the initialize handler), as the session's platform is decided
    const platformDetectionConfig = this.scope.metadata.transport?.platformDetection;
    registered.platformType = resolvePlatformType(clientInfo, registered.clientCapabilities, platformDetectionConfig);
    this.logger.verbose(
      `Set client info for session ${sessionId.slice(0, 20)}...: name=${clientInfo.name}, version=${
        clientInfo.version
      }, platform=${registered.platformType}`,
    );
    return registered.platformType;
  }

  /**
   * Get client info for a session.
   *
   * @param sessionId - The session to query
   * @param authInfo - The auth info of the request that asks (see {@link getClientCapabilities})
   * @returns The client's info, or undefined if not set
   */
  getClientInfo(sessionId: string, authInfo?: object): ClientInfo | undefined {
    return this.registeredFor(sessionId, requestConnectionOf(authInfo))?.clientInfo;
  }

  /**
   * Get the detected AI platform type for a session.
   * This is auto-detected from client info during initialization.
   *
   * @param sessionId - The session to query
   * @param authInfo - The auth info of the request that asks (see {@link getClientCapabilities})
   * @returns The detected platform type, or 'unknown' if not detected
   */
  getPlatformType(sessionId: string, authInfo?: object): AIPlatformType {
    return this.registeredFor(sessionId, requestConnectionOf(authInfo))?.platformType ?? 'unknown';
  }

  /**
   * Check if a session's client supports roots listing.
   *
   * @param sessionId - The session to check
   * @param authInfo - The auth info of the request that asks (see {@link getClientCapabilities})
   * @returns true if the client supports roots
   */
  supportsRoots(sessionId: string, authInfo?: object): boolean {
    const capabilities = this.getClientCapabilities(sessionId, authInfo);
    return capabilities?.roots !== undefined;
  }

  /**
   * List roots from the client for a session.
   * This sends a `roots/list` request to the client and returns the roots.
   *
   * If the client doesn't support roots, returns an empty array.
   * Results are cached and invalidated when `notifications/roots/list_changed` is received.
   *
   * @param sessionId - The session to request roots from
   * @param options - Options for the request
   * @param options.forceRefresh - If true, bypass the cache and fetch fresh roots
   * @param options.timeout - Timeout in milliseconds (default: 30000)
   * @param options.authInfo - The auth info of the request that asks, whose client is asked, also while another
   * connection has the session; no client once it closed. Without it, the client that has the session is asked
   * @returns Array of roots from the client
   */
  async listRoots(
    sessionId: string,
    options?: { forceRefresh?: boolean; timeout?: number; authInfo?: object },
  ): Promise<Root[]> {
    const registered = this.registeredFor(sessionId, requestConnectionOf(options?.authInfo));
    if (!registered) {
      this.logger.warn(`Cannot list roots for unregistered session: ${sessionId.slice(0, 20)}...`);
      return [];
    }

    // Check if client supports roots
    if (registered.clientCapabilities?.roots === undefined) {
      this.logger.verbose(`Client for session ${sessionId.slice(0, 20)}... does not support roots`);
      return [];
    }

    // Return cached roots if available and not forcing refresh
    if (!options?.forceRefresh && registered.cachedRoots !== undefined) {
      this.logger.verbose(
        `Returning cached roots for session ${sessionId.slice(0, 20)}... (${registered.cachedRoots.length} roots)`,
      );
      return registered.cachedRoots;
    }

    try {
      this.logger.verbose(`Requesting roots from client for session ${sessionId.slice(0, 20)}...`);

      registered.left ??= new AbortController();
      const { rootsChanges } = registered;
      // Send roots/list request to client: on the stream of the running call, else on the one the client keeps open
      // The client may call the server before it answers; in a browser build that means stepping aside.
      const result = await awaitOutsideRequest(
        registered.server.request({ method: 'roots/list' }, ListRootsResultSchema, {
          timeout: options?.timeout ?? 30000,
          signal: registered.left.signal,
          relatedRequestId: runningRequestOn(registered.server),
        }),
      );

      const roots = result.roots as Root[];
      // Cache the result, unless the client said meanwhile that its roots changed: then it is for this call alone
      if (registered.rootsChanges === rootsChanges) {
        registered.cachedRoots = roots;
        registered.rootsFetchedAt = Date.now();
      }

      this.logger.verbose(`Received ${roots.length} root(s) from client for session ${sessionId.slice(0, 20)}...`);
      return roots;
    } catch (error) {
      this.logger.warn(
        `Failed to list roots for session ${sessionId.slice(0, 20)}...: ${
          error instanceof Error ? error.message : 'Unknown error'
        }`,
      );
      // Return cached roots if available, otherwise empty array
      return registered.cachedRoots ?? [];
    }
  }

  /**
   * Invalidate cached roots for a session.
   * Call this when receiving `notifications/roots/list_changed` from the client.
   *
   * @param sessionId - The session whose roots cache should be invalidated
   * @param server - The client's connection, when another one may have the session (in process)
   * @returns true if the session was found and cache was invalidated
   */
  invalidateRootsCache(sessionId: string, server?: McpServer): boolean {
    const registered = this.registeredFor(sessionId, server);
    if (!registered) {
      return false;
    }

    const hadCache = registered.cachedRoots !== undefined;
    registered.cachedRoots = undefined;
    registered.rootsFetchedAt = undefined;
    registered.rootsChanges = (registered.rootsChanges ?? 0) + 1;

    if (hadCache) {
      this.logger.verbose(`Invalidated roots cache for session ${sessionId.slice(0, 20)}...`);
    }
    return hadCache;
  }

  /**
   * Get the cached roots for a session without fetching from the client.
   *
   * @param sessionId - The session to query
   * @param authInfo - The auth info of the request that asks (see {@link getClientCapabilities})
   * @returns Cached roots, or undefined if not cached
   */
  getCachedRoots(sessionId: string, authInfo?: object): Root[] | undefined {
    return this.registeredFor(sessionId, requestConnectionOf(authInfo))?.cachedRoots;
  }

  /**
   * Clean up subscriptions and resources.
   */
  async destroy(): Promise<void> {
    this.logger.verbose('Destroying notification service');

    // Unsubscribe from all registry listeners
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;

    // Clear server registrations, resource subscriptions, log levels, and terminated sessions
    for (const registered of this.connections()) {
      this.endSubscriptions(registered);
      registered.left?.abort();
    }
    this.servers.clear();
    this.waitingConnections.length = 0;
    this.channelSubscriptions.clear();
    this.logLevels.clear();
    this.terminatedSessions.clear();
    this.endedSessions.clear();
    this.terminationEpochs.clear();

    this.logger.info('Notification service destroyed');
  }

  /**
   * Send a custom/experimental notification to sessions matching an optional filter.
   * Used for non-standard notification methods like 'notifications/claude/channel'.
   *
   * @param method - The notification method string (can be non-standard)
   * @param params - Notification parameters
   * @param filter - Optional filter function to select which sessions receive the notification
   */
  sendCustomNotification(
    method: string,
    params: Record<string, unknown>,
    filter?: (session: RegisteredServer) => boolean,
  ): void {
    if (this.servers.size === 0) {
      this.logger.verbose(`No servers registered for custom notification: ${method}`);
      return;
    }

    let sent = 0;
    for (const [sessionId, registered] of this.servers) {
      if (filter && !filter(registered)) continue;
      this.sendNotificationToServer(registered.server, sessionId, method as McpNotificationMethod, params);
      sent++;
    }

    this.logger.verbose(`Sent custom notification ${method} to ${sent}/${this.servers.size} session(s)`);
  }

  /** Sends a custom notification to one session, found by its id; false when no such session is registered. */
  sendCustomNotificationToSession(sessionId: string, method: string, params: Record<string, unknown>): boolean {
    const registered = this.servers.get(sessionId);
    if (!registered) return false;
    this.sendNotificationToServer(registered.server, sessionId, method as McpNotificationMethod, params);
    return true;
  }

  /** The sessions that are sent channel notifications: the stdio session, and each whose client declared them. */
  getChannelCapableSessions(): RegisteredServer[] {
    return [...this.servers.values()].filter(isChannelCapableSession);
  }

  /**
   * Get a registered server by session ID.
   * Used by ChannelNotificationService for targeted sends.
   *
   * @param sessionId - The session ID
   * @param connection - The connection asked for, when another one may have the session (in process)
   * @returns The registered server info, or undefined if not found
   */
  getRegisteredServer(sessionId: string, connection?: McpServer): RegisteredServer | undefined {
    return this.registeredFor(sessionId, connection);
  }

  private sendNotificationToServer(
    server: McpServer,
    sessionId: string,
    method: McpNotificationMethod,
    params?: Record<string, unknown>,
    relatedRequestId?: RequestId,
  ): void {
    if (relatedRequestId !== undefined) {
      void this.sendOnRequestStream(server, sessionId, method, params, relatedRequestId);
      return;
    }
    const registered = this.registeredFor(sessionId, server);
    // A connection that closed, or goes on for another caller, gets nothing that was sent to the one before
    if (!registered) return;
    const { caller, platformEnv } = registered;
    if (!entryPushCheck(this.scope.auth, { ...caller })) {
      return this.writeNotification(server, sessionId, method, params);
    }
    // One after the other, so the session gets them in the order they were sent
    registered.pushes = (registered.pushes ?? Promise.resolve()).then(() =>
      this.sendOnceChecked({ server, sessionId, caller, platformEnv }, method, params),
    );
  }

  /**
   * Send what has its turn once the caller it was sent for, `checked`, is checked. A request meanwhile can put another
   * caller in their place, or give an update of a resource other bindings than it was checked with: it is then checked
   * for those from the start, in the same turn, as often as {@link MAX_CALLER_RECHECKS} says: what comes after it
   * waits. What says more than that something changed is not for another caller.
   */
  private async sendOnceChecked(
    checked: Pick<RegisteredServer, 'server' | 'sessionId' | 'caller' | 'platformEnv'>,
    method: McpNotificationMethod,
    params: Record<string, unknown> | undefined,
  ): Promise<void> {
    const { server, sessionId } = checked;
    const updatedUri = method === 'notifications/resources/updated' ? String(params?.['uri']) : undefined;
    let { caller, platformEnv } = checked;
    let mayRead = true;
    for (let attempt = 0; attempt <= MAX_CALLER_RECHECKS; attempt++) {
      const isLive = mayRead && ((await entryPushCheck(this.scope.auth, { ...caller })?.()) ?? true);
      const current = this.registeredFor(sessionId, server);
      // Time passed: the credentials may have expired meanwhile, those of a new caller too
      if (!current || hasExpiredCaller(current)) return;
      // The client may have ended its subscription to the resource meanwhile
      if (updatedUri !== undefined && !current.resourceUris?.has(updatedUri)) return;
      const isSame = isSameCaller(current.caller, caller);
      if (isSame && (updatedUri === undefined || current.platformEnv === platformEnv)) {
        if (isLive) this.writeNotification(server, sessionId, method, params);
        return;
      }
      if (!isSame && updatedUri === undefined && params !== undefined) return;
      ({ caller, platformEnv } = current);
      if (updatedUri === undefined) continue;
      const { callerMayStillRead } = await import('./resource-update-access.js');
      mayRead = await callerMayStillRead(this.scope, { sessionId, platformEnv }, caller, updatedUri);
    }
  }

  private writeNotification(
    server: McpServer,
    sessionId: string,
    method: McpNotificationMethod,
    params?: Record<string, unknown>,
  ): void {
    const logFailure = (error: unknown): void =>
      this.logger.warn(
        `Failed to send notification ${method} to session ${sessionId.slice(0, 20)}...: ${
          error instanceof Error ? error.message : 'Unknown error'
        }`,
      );
    try {
      // MCP SDK's server.notification() sends a JSON-RPC notification
      Promise.resolve(server.notification({ method, params: params ?? {} })).catch(logFailure);
      this.logger.verbose(`Sent ${method} to session ${sessionId.slice(0, 20)}...`);
    } catch (error) {
      // Connection may have closed; log and continue
      logFailure(error);
      // The connection is dead: another one that waits for the session has it from then on
      this.leaveSession(sessionId, server);
    }
  }

  /**
   * Send a notification on the response stream of the request it belongs to, so the client has it before
   * that request's response. Once that stream is gone, it goes to the session's stream instead.
   */
  private async sendOnRequestStream(
    server: McpServer,
    sessionId: string,
    method: McpNotificationMethod,
    params: Record<string, unknown> | undefined,
    relatedRequestId: RequestId,
  ): Promise<void> {
    try {
      await server.notification({ method, params: params ?? {} }, { relatedRequestId });
      this.logger.verbose(`Sent ${method} to session ${sessionId.slice(0, 20)}... for request ${relatedRequestId}`);
    } catch {
      this.sendNotificationToServer(server, sessionId, method, params);
    }
  }
}
