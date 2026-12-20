/**
 * Authorization Required Error
 *
 * Thrown when a tool requires app-level authorization that the user has not granted.
 * Used for progressive/incremental authorization flow where users can skip apps
 * during initial auth and authorize later when needed.
 *
 * The user has to act, so the answer reaches the user (see `toMcpAnswer`):
 * - a client that declared URL-mode elicitation is asked to open the authorization page: JSON-RPC `-32042` on
 *   2025-11-25, an `input_required` result on 2026-07-28;
 * - otherwise `tools/call` answers an `isError` result whose text tells the model what to ask the user (with the
 *   page in stateful sessions; a sign-in sentence in stateless ones), and other methods `-32003`, with
 *   `{ app, tool, authUrl?, requiredScopes?, signInRequired? }` next to the contract's fields.
 */
import { internalZ as z } from '@frontmcp/lazy-zod';

import { MCP_ERROR_CODES, PublicMcpError, type UrlElicitation } from './mcp.error';

// ============================================
// Session Mode Types
// ============================================

/**
 * Session mode determines how authorization state is stored
 */
export type SessionMode = 'stateful' | 'stateless';

// ============================================
// Schemas
// ============================================

/**
 * Schema for authorization required error constructor params
 */
export const authorizationRequiredParamsSchema = z.object({
  appId: z.string().min(1),
  toolId: z.string().min(1),
  authUrl: z.string().optional(),
  requiredScopes: z.array(z.string()).optional(),
  message: z.string().optional(),
  /** Session mode - determines if auth link is included */
  sessionMode: z.enum(['stateful', 'stateless']).optional(),
  /** Elicit ID if using elicit flow */
  elicitId: z.string().optional(),
  /** Vault ID for stateful sessions */
  vaultId: z.string().optional(),
  /** Pending auth ID for tracking */
  pendingAuthId: z.string().optional(),
});

/**
 * The fields a client reads in the error's `_meta` (an `isError` result) or `data` (a JSON-RPC error), next to the
 * contract's `code`, `errorId` and `timestamp`: one camelCase spelling.
 */
export const authorizationRequiredMetaSchema = z.object({
  errorId: z.string(),
  code: z.literal('AUTHORIZATION_REQUIRED'),
  timestamp: z.string(),
  /** The app the user has to authorize. */
  app: z.string(),
  /** The tool that needs it. */
  tool: z.string(),
  /** The page that authorizes the app (stateful sessions only). */
  authUrl: z.string().optional(),
  /** The scopes the tool asks of its auth providers. */
  requiredScopes: z.array(z.string()).optional(),
  /** Set on a stateless session: the user signs in again (no incremental link exists). */
  signInRequired: z.literal(true).optional(),
});

// ============================================
// Types (inferred from schemas)
// ============================================

/**
 * Constructor params for AuthorizationRequiredError
 */
export type AuthorizationRequiredParams = z.infer<typeof authorizationRequiredParamsSchema>;

/**
 * The fields of the error's `_meta` / `data`.
 */
export type AuthorizationRequiredMeta = z.infer<typeof authorizationRequiredMetaSchema>;

// ============================================
// Error Class
// ============================================

/** The link as text may show it: without the signed ticket, which only the client gets (`authUrl`). */
function linkWithoutTicket(authUrl: string): string {
  if (!URL.canParse(authUrl, 'http://placeholder.invalid')) return authUrl;
  const url = new URL(authUrl, 'http://placeholder.invalid');
  if (!url.searchParams.has('ticket')) return authUrl;
  url.searchParams.delete('ticket');
  return url.origin === 'http://placeholder.invalid' ? `${url.pathname}${url.search}` : url.toString();
}

/**
 * Error thrown when a tool's parent app requires authorization.
 * This enables progressive authorization where users can authorize apps
 * incrementally as needed rather than all at once.
 *
 * Behavior depends on session mode:
 * - **Stateful**: the answer carries `authUrl`, the page that authorizes the app without signing in again
 * - **Stateless**: no link (all state is in the JWT, which can't be extended): `signInRequired`
 *
 * @example
 * ```typescript
 * // Stateful mode - can provide auth link
 * throw new AuthorizationRequiredError({
 *   appId: 'slack',
 *   toolId: 'slack:send_message',
 *   authUrl: '/oauth/authorize?app=slack',
 *   sessionMode: 'stateful',
 *   message: 'Please authorize Slack to use this tool.',
 * });
 *
 * // Stateless mode - no link, must re-auth
 * throw new AuthorizationRequiredError({
 *   appId: 'slack',
 *   toolId: 'slack:send_message',
 *   sessionMode: 'stateless',
 *   message: 'You are not authorized to use this tool.',
 * });
 * ```
 */
export class AuthorizationRequiredError extends PublicMcpError {
  /** `-32003` outside `tools/call` for a client without URL-mode elicitation (never `-32001`). */
  readonly mcpErrorCode = MCP_ERROR_CODES.FORBIDDEN;

  /** App ID that requires authorization */
  readonly appId: string;

  /** Tool ID that triggered the authorization requirement */
  readonly toolId: string;

  /** URL to authorize the app (only available in stateful mode) */
  readonly authUrl?: string;

  /** Scopes required by the tool (optional) */
  readonly requiredScopes?: string[];

  /** Session mode determines if incremental auth is supported */
  readonly sessionMode: SessionMode;

  /** Elicit ID if using elicit flow */
  readonly elicitId?: string;

  /** Vault ID for stateful sessions */
  readonly vaultId?: string;

  /** Pending auth ID for tracking */
  readonly pendingAuthId?: string;

  /** Whether incremental authorization is supported */
  readonly supportsIncremental: boolean;

  constructor(params: AuthorizationRequiredParams) {
    const sessionMode = params.sessionMode ?? 'stateful';
    const supportsIncremental = sessionMode === 'stateful';

    // The message stays free of the link (it reaches logs); the public message adds it for the user
    const defaultMessage = supportsIncremental
      ? `Authorize ${params.appId} to use ${params.toolId}.`
      : `Sign in again to use ${params.toolId}: this session can't add ${params.appId}.`;

    super(params.message || defaultMessage, 'AUTHORIZATION_REQUIRED', 403);
    this.appId = params.appId;
    this.toolId = params.toolId;
    this.sessionMode = sessionMode;
    this.supportsIncremental = supportsIncremental;

    // Only set authUrl in stateful mode
    if (supportsIncremental && params.authUrl) {
      this.authUrl = params.authUrl;
    }

    this.requiredScopes = params.requiredScopes;
    this.elicitId = params.elicitId;
    this.vaultId = params.vaultId;
    this.pendingAuthId = params.pendingAuthId;
  }

  /**
   * What the model reads and tells the user: the message, with the authorization page when there is one.
   */
  override getPublicMessage(): string {
    return this.authUrl ? withLink(this.message, linkWithoutTicket(this.authUrl)) : this.message;
  }

  override getTelemetryMessage(): string {
    return this.message;
  }

  override publicData(): Omit<AuthorizationRequiredMeta, 'code' | 'errorId' | 'timestamp'> {
    return {
      app: this.appId,
      tool: this.toolId,
      ...(this.authUrl ? { authUrl: this.authUrl } : {}),
      ...(this.requiredScopes?.length ? { requiredScopes: this.requiredScopes } : {}),
      ...(this.supportsIncremental ? {} : { signInRequired: true as const }),
    };
  }

  /**
   * The authorization page, asked of a client that declared URL-mode elicitation (`-32042` on 2025-11-25, an
   * `input_required` result on 2026-07-28). None without an absolute page URL.
   */
  urlElicitations(): UrlElicitation[] {
    if (!this.authUrl || !isAbsoluteHttpUrl(this.authUrl)) return [];
    return [
      {
        key: `authorize-${this.appId}`,
        url: this.authUrl,
        message: `Authorize ${this.appId} to continue: tool "${this.toolId}" needs it.`,
      },
    ];
  }

  /**
   * Check if this error can be resolved via incremental auth link
   */
  canUseIncrementalAuth(): boolean {
    return this.supportsIncremental && !!this.authUrl;
  }

  /**
   * Get message for cancelled authorization
   */
  static getCancelledMessage(appId: string, toolId: string, authUrl?: string): string {
    const baseMsg = `Authorization was cancelled. You are not authorized to use ${toolId}.`;
    if (authUrl) {
      return `${baseMsg}\n\nIf you still want to use this tool, click this link to authorize: ${authUrl}\n\nThen re-prompt your request to try again.`;
    }
    return `${baseMsg}\n\nPlease re-authenticate and try again.`;
  }
}

/** A message with the page that resolves it: `Connect github to use deploy: https://...`. */
export function withLink(message: string, url: string): string {
  let end = message.length;
  while (end > 0 && (message[end - 1] === '.' || message[end - 1].trim() === '')) end -= 1;
  return `${message.slice(0, end)}: ${url}`;
}

/** Whether a URL is a complete absolute http(s) URL with a host: a URL-mode elicitation can't name anything less. */
export function isAbsoluteHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname !== '';
  } catch {
    return false;
  }
}
