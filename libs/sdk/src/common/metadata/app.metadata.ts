import type { JWK, SignClientAssertion, TokenEndpointAuthMethod } from '@frontmcp/auth';
import {
  authOptionsSchema,
  clientCredentialsProblem,
  isCimdClientId,
  isSecureIdJagUrl,
  TOKEN_ENDPOINT_AUTH_METHODS,
} from '@frontmcp/auth/schemas';
import { internalZ as z } from '@frontmcp/lazy-zod';
import type { AuthInfo } from '@frontmcp/protocol';
import { isValidMcpUri } from '@frontmcp/utils';

import type {
  AdapterType,
  AgentType,
  AuthProviderType,
  ChannelType,
  EventType,
  FlowType,
  HttpRouteType,
  JobType,
  PluginType,
  PromptType,
  ProviderType,
  ResourceType,
  SkillType,
  ToolType,
  WorkflowType,
} from '../interfaces';
import {
  annotatedFrontMcpAdaptersSchema,
  annotatedFrontMcpAgentsSchema,
  annotatedFrontMcpAuthProvidersSchema,
  annotatedFrontMcpChannelsSchema,
  annotatedFrontMcpEventsSchema,
  annotatedFrontMcpFlowsSchema,
  annotatedFrontMcpJobsSchema,
  annotatedFrontMcpPluginsSchema,
  annotatedFrontMcpPromptsSchema,
  annotatedFrontMcpProvidersSchema,
  annotatedFrontMcpResourcesSchema,
  annotatedFrontMcpSkillsSchema,
  annotatedFrontMcpToolsSchema,
  annotatedFrontMcpWorkflowsSchema,
} from '../schemas';
import { type AuthOptionsInput, type RawZodShape } from '../types';
import { appFilterConfigSchema, type AppFilterConfig } from './app-filter.metadata';
import { discoveredEntriesSchema, type DiscoveredEntries } from './discover.metadata';
import { enabledOptionSchema, type EnabledOption } from './enabled.metadata';
import { inputPolicySchema, type InputPolicy } from './input-policy';
import { outputPolicySchema, type OutputPolicy } from './output-policy';
import { parseShapes } from './parse-shapes';
import { remoteClientOptionsSchema, type RemoteClientOptions } from './remote-client.metadata';
import { remoteListLimitsSchema } from './remote-list-limits';
import { type EsmOptions, type RemoteOptions } from './remote-primitive.metadata';
import type { WidgetServingMode } from './tool-ui.metadata';
import { widgetServingModeSchema } from './ui-serving-mode';

/**
 * Declarative metadata describing what a local mcp app contributes at app scope.
 *
 * Includes dependency providers, app-scoped plugins, adapters (that can
 * generate tools/resources/prompts from external definitions), and any
 * inline tools authored in the app. Adapter-generated items inherit the
 * app’s plugins and policies and are tagged with provenance.
 */
export interface LocalAppMetadata {
  /**
   * Human-friendly name for this app as shown in UIs, logs, and describe reports.
   * Keep it short, stable, and unique within a gateway (consider prefixes).
   */
  id?: string;
  /**
   * Human-friendly name for this app as shown in UIs, logs, and describe reports.
   * Keep it short, stable, and unique within a gateway (consider prefixes).
   */
  name: string;

  /**
   * Optional longer explanation of what the app does and what it exposes.
   * Used for documentation, describe reports, and UIs. Avoid secrets/PII.
   */
  description?: string;

  /**
   * Named singleton (or scoped-singleton) dependencies used by tools/plugins at runtime
   * — e.g., config, database pools, Redis clients, queues, KMS.
   *
   * Resolution is hierarchical (tool → app → gateway). Providers may depend on
   * other providers and are usually initialized lazily on first use.
   */
  providers?: ProviderType[];

  /**
   * Named singleton / session auth provider to be used by tools/plugins at runtime
   * — e.g., GithubAuthProvider, GoogleAuthProvider, etc.
   *
   * Note: this is different from providers, which are used for calling fetch request
   *     with specific auth context headers.
   *
   * Resolution is hierarchical (tool → app → gateway). Providers may depend on
   * other providers and are usually initialized lazily on first use.
   */
  authProviders?: AuthProviderType[];

  /**
   * App-scoped plugins that participate in lifecycle events and can contribute
   * additional capabilities (tools, resources, prompts, providers, adapters).
   * Use plugins to enforce policy, auth, PII reduction, tracing, etc.
   */
  plugins?: PluginType[];

  /**
   * Adapters attached to this app that convert external definitions or sources
   * (e.g., OpenAPI, Lambda, Custom) into generated tools/resources/prompts.
   * Common options include include/exclude filters, name prefixes, base URLs,
   * and authentication (often provided by plugins).
   */
  adapters?: AdapterType[];

  /**
   * Inline tools authored by this app (via builder or class). These are active
   * actions with input/output schemas that the model can call. Tools generated
   * by adapters do not need to be listed here.
   */
  tools?: ToolType[];
  resources?: ResourceType[];
  prompts?: PromptType[];

  /**
   * Tools, resources and prompts found in folders by `frontmcp discover` (run by `frontmcp dev`, `build` and `test`
   * when `frontmcp.config` sets `discover`): pass the `discovered` object of the file it generates. They are added
   * to `tools`, `resources` and `prompts`; an entry listed there wins over a discovered one with the same name.
   *
   * @example
   * ```typescript
   * import { discovered } from './discovered.generated';
   * @App({ name: 'calc', discover: discovered })
   * ```
   */
  discover?: DiscoveredEntries;

  /**
   * Autonomous AI agents with their own LLM providers and isolated scopes.
   * Each agent is automatically exposed as a callable tool with the name
   * `use-agent:<agent_id>`. Agents can have nested tools, resources, prompts,
   * and even other agents.
   */
  agents?: AgentType[];

  /**
   * Skills that teach AI how to perform multi-step tasks using tools.
   * Skills are workflow guides that combine multiple tools into coherent
   * recipes. They can be discovered via the `skills/list` MCP
   * request and loaded via `skill://{+skillPath}/SKILL.md` MCP resources
   * (per MCP SEP-2640).
   */
  skills?: SkillType[];

  /**
   * Jobs registered by this app.
   * Jobs are pure executable units with strict input/output schemas.
   */
  jobs?: JobType[];

  /**
   * Workflows registered by this app.
   * Workflows connect jobs into managed steps with triggers.
   */
  workflows?: WorkflowType[];

  /**
   * Notification channels registered by this app.
   * Channels push real-time events to Claude Code sessions via the
   * `notifications/claude/channel` experimental extension.
   */
  channels?: ChannelType[];

  /** Event types clients list with `events/list` and subscribe to. Declaring one turns events on. */
  events?: EventType[];

  /**
   * `@HttpRoute` classes this app serves beside the MCP endpoint: pages, APIs and SSE streams for people, with the
   * app's providers (`this.get()`), the ones its tools get.
   */
  routes?: HttpRouteType[];

  /**
   * `@Flow` classes the scope serving this app registers at startup, after the built-in flows. They are the app's:
   * `this.get()` in a stage finds its providers, and its plugins' hooks run. A flow with `middleware` is mounted on
   * the HTTP server. Run one with
   * `scope.runFlow(name, input)`; a name another flow took fails startup with `FlowNameConflictError`, and a flow class
   * another app (or the server) also declares with `FlowOwnerConflictError`. A lazy app cannot declare flows.
   */
  flows?: FlowType[];

  /**
   * Configures the app's default authentication provider.
   * If not provided, the app will use the gateway's default auth provider.
   */
  auth?: AuthOptionsInput;

  /**
   * Output policy for this app's tools — overrides the server (`@FrontMcp`),
   * overridden by `@Tool`. See `@FrontMcp({ output })` for the fields.
   */
  output?: OutputPolicy;

  /**
   * Input policy for this app's tools — overrides the server (`@FrontMcp`), overridden by `@Tool`.
   * See `@FrontMcp({ input })` for the fields.
   */
  input?: InputPolicy;

  /**
   * Tool UI defaults for this app's tools — override the server's `@FrontMcp({ ui })`, overridden
   * by each tool's own `ui`.
   */
  ui?: {
    /**
     * Serving mode for every tool of this app whose `ui` does not set `servingMode`. Overrides the
     * server's `ui.servingMode`. Same values as a tool's `ui.servingMode`.
     *
     * @example Serve this app's widgets from their `ui://` resource only (MCP Apps hosts, ChatGPT)
     * ```typescript
     * @App({ name: 'dashboards', tools: [...], ui: { servingMode: 'static' } })
     * ```
     */
    servingMode?: WidgetServingMode;
  };

  /**
   * If true, the app will NOT be included and will act as a separated scope.
   * If false, the app will be included in MultiApp frontmcp server.
   * If 'includeInParent', the app will be included in the gateway's
   *    standalone app list and will act as a separated scope under the appName prefix
   */
  standalone?: 'includeInParent' | boolean;

  /**
   * Directory of the source file that declared this `@App` class, captured
   * automatically at decoration time (no `fileURLToPath` needed). Anchors
   * relative file paths in the app config — notably `auth.ui[slot]` for a
   * `splitByApp` scope (whose auth comes from `@App`). `undefined` when the
   * call-site couldn't be determined. Internal; do not set manually.
   *
   * @internal
   */
  __sourceDir?: string;
}

const frontMcpLocalAppMetadataShape = {
  id: z.string().optional(),
  name: z.string().min(1),
  // Captured call-site dir (#469 — anchors auth.ui relative paths for splitByApp).
  __sourceDir: z.string().optional(),
  description: z.string().optional(),
  providers: z
    .array(z.lazy(() => annotatedFrontMcpProvidersSchema))
    .optional()
    .default([]),
  authProviders: z
    .array(z.lazy(() => annotatedFrontMcpAuthProvidersSchema))
    .optional()
    .default([]),
  plugins: z.array(z.lazy(() => annotatedFrontMcpPluginsSchema)).optional(),
  adapters: z.array(z.lazy(() => annotatedFrontMcpAdaptersSchema)).optional(),
  tools: z.array(z.lazy(() => annotatedFrontMcpToolsSchema)).optional(),
  resources: z.array(z.lazy(() => annotatedFrontMcpResourcesSchema)).optional(),
  prompts: z.array(z.lazy(() => annotatedFrontMcpPromptsSchema)).optional(),
  discover: discoveredEntriesSchema.optional(),
  agents: z.array(z.lazy(() => annotatedFrontMcpAgentsSchema)).optional(),
  skills: z.array(z.lazy(() => annotatedFrontMcpSkillsSchema)).optional(),
  jobs: z.array(z.lazy(() => annotatedFrontMcpJobsSchema)).optional(),
  workflows: z.array(z.lazy(() => annotatedFrontMcpWorkflowsSchema)).optional(),
  channels: z.array(z.lazy(() => annotatedFrontMcpChannelsSchema)).optional(),
  events: z.array(z.lazy(() => annotatedFrontMcpEventsSchema)).optional(),
  routes: z
    .array(
      z.custom<HttpRouteType>((value) => typeof value === 'function', { message: 'routes takes @HttpRoute classes' }),
    )
    .optional(),
  flows: z.array(z.lazy(() => annotatedFrontMcpFlowsSchema)).optional(),
  auth: authOptionsSchema.optional(),
  output: outputPolicySchema.optional(),
  input: inputPolicySchema.optional(),
  ui: z.object({ servingMode: widgetServingModeSchema.optional() }).optional(),
  standalone: z
    .union([z.literal('includeInParent'), z.boolean()])
    .optional()
    .default(false),
} satisfies RawZodShape<LocalAppMetadata>;

export const frontMcpLocalAppMetadataSchema = z.looseObject(frontMcpLocalAppMetadataShape);

parseShapes.app = frontMcpLocalAppMetadataShape;

// ═══════════════════════════════════════════════════════════════════
// REMOTE APP TYPES
// ═══════════════════════════════════════════════════════════════════

/**
 * Transport options for remote MCP connections
 */
export interface RemoteTransportOptions {
  /**
   * Limit in milliseconds on each request to the remote: connecting, listing, tool calls, resource reads and
   * prompts. A request past it fails with `RemoteTimeoutError`.
   * @default 30000
   */
  timeout?: number;

  /**
   * How many times a failed tool call is retried. `0` turns retries off. A call is retried when the remote surely did
   * not run it (never reached, HTTP 429, or 503 with `Retry-After`). A tool with `readOnlyHint` or `idempotentHint` is
   * also called again after a dropped connection, a timeout or another 5xx.
   * @default 2
   */
  retryAttempts?: number;

  /**
   * Delay before the first retry in milliseconds; each later retry waits twice as long.
   * @default 1000
   */
  retryDelayMs?: number;

  /**
   * The most entries one list of the remote may hold, over all its pages: its tools, resources, resource templates or
   * prompts. A list of more is refused with a warning, and what the remote listed before stays.
   * @default 10000
   */
  maxListEntries?: number;

  /**
   * The most bytes one list of the remote may hold, over all its pages, as JSON. A list of more is refused as one past
   * `maxListEntries` is.
   * @default 16_777_216 (16 MiB)
   */
  maxListBytes?: number;

  /**
   * Whether to fallback to SSE if Streamable HTTP fails.
   * Only applies to 'url' transport type.
   * @default true
   */
  fallbackToSSE?: boolean;

  /**
   * Additional headers to include in all requests.
   */
  headers?: Record<string, string>;

  /**
   * Which MCP revision to speak to the remote server.
   *
   * - omitted / `'legacy'` — the session + `initialize` transports.
   * - `'2026-07-28'` — the stateless revision, through FrontMCP's own client.
   *   Requires `urlType: 'url'`.
   * - `'auto'` — probe `server/discover` first and fall back to the session
   *   transports when the remote does not answer it.
   *
   * @default 'legacy'
   */
  protocolVersion?: 'legacy' | '2026-07-28' | 'auto';
}

/**
 * Static credentials for remote server authentication
 */
export interface RemoteStaticCredentials {
  type: 'bearer' | 'basic' | 'apiKey';
  /** The credential itself; an empty or blank one is refused. */
  value: string;
  /**
   * Header name for apiKey type.
   * @default 'X-API-Key'
   */
  headerName?: string;
}

/**
 * What a `remoteAuth: { mode: 'wag' }` assertion callback is asked for.
 * @experimental
 */
export interface RemoteWagAssertionRequest {
  /** The issuer of the remote's authorization server, exactly as its metadata names it: the grant's `aud`. */
  audience: string;
  /** The remote's resource identifier (RFC 8707), as its protected resource metadata names it. */
  resource: string;
  /** The token cache identity of the call: `remoteAuth.identity` of its caller, else `'gateway'`. */
  identity: string;
  /** The calling user's auth info, when the request is made for a call; any of its fields may be missing. */
  authInfo?: Partial<AuthInfo>;
}

/**
 * A grant from the gateway's Workload Identity Provider and the identity it was signed for; a string is for `'gateway'`.
 * @experimental
 */
export type RemoteWagAssertion = string | { assertion: string; identity: string };

/**
 * A key the gateway signs DPoP proofs with (a `DpopKey` from `@frontmcp/auth`).
 * @experimental
 */
export interface RemoteDpopKey {
  readonly thumbprint: string;
  proof(method: string, url: string, options?: { accessToken?: string; nonce?: string }): Promise<string>;
}

/**
 * Workload Authorization Grants: the gateway presents a grant from its own Workload Identity Provider instead of
 * stored client credentials.
 * @experimental
 */
export interface RemoteWagAuthConfig {
  mode: 'wag';
  /** Returns a new grant for `audience`; called for every token request, so a grant is never sent twice. */
  assertion: (request: RemoteWagAssertionRequest) => RemoteWagAssertion | Promise<RemoteWagAssertion>;
  /** Space-separated scopes to ask for */
  scope?: string;
  /** The issuer the remote's authorization server must have; a remote naming another one gets no grant. */
  issuer?: string;
  /** Refuse an authorization server that does not list the WAG grant profile, instead of logging a warning. */
  requireAdvertisedProfile?: boolean;
  /**
   * The token cache identity of a call's caller, for callbacks that sign per caller; default `'gateway'`. Needs
   * `transportOptions.protocolVersion: '2026-07-28'`: any other setting, `'auto'` included, is refused when connecting,
   * before a grant is asked for, since a remote binds a session to the caller that opened it.
   */
  identity?: (authInfo: Partial<AuthInfo> | undefined) => string;
  /** Send DPoP proofs: `true` for a new in-memory key, or a key of your own; tokens may then be DPoP-bound. */
  dpop?: boolean | RemoteDpopKey;
}

/**
 * Authentication configuration for remote MCP connections.
 * This controls how the gateway authenticates with the remote server.
 */
/** What this server's client authenticates with at an authorization server's token endpoint: one of the first three. */
export interface RemoteClientCredentials {
  /** The client's secret. Read it from the environment, not from source. */
  clientSecret?: string;
  /**
   * The client's private key: an RSA (2048 bits or more), EC or Ed25519 JWK whose public half is registered at that
   * server. Each token request carries a new JWT signed with it (`private_key_jwt`), valid for 60 seconds at that server
   * only. The algorithm is the key's `alg`, else the usual one of its type. Read it from a secret store, not from source.
   */
  clientKey?: JWK;
  /**
   * Signs that JWT with a key FrontMCP never sees, such as one in a KMS, and returns it. It gets the claims to sign and
   * the algorithms the server takes. A JWT with another `iss`, `sub`, `aud`, `iat`, `exp`, `jti` or `alg` is not sent.
   */
  signClientAssertion?: SignClientAssertion;
  /**
   * How the client authenticates. Default: what its credential and the server's metadata have in common, for a secret
   * `client_secret_basic` first. A server that lists its methods gets no other one. Set `private_key_jwt` for a server
   * that takes client assertions, but does not list that or their algorithms in its metadata.
   */
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
}

/** What proves a person's sign-in at the identity provider, as a `remoteAuth.subjectToken` callback returns it. */
export interface RemoteSubjectToken {
  token: string;
  /** Its type: an ID token, a refresh token of the identity provider, or a SAML 2.0 assertion. */
  type: 'id_token' | 'refresh_token' | 'saml2';
  /**
   * The person's subject (`sub`) at the identity provider, which the ID-JAG must name. Read from an ID token; needed
   * with the other types, unless `idp.pairwiseSubjects` is set.
   */
  subject?: string;
  /** The person's tenant at the identity provider, which the ID-JAG must name too. Read from an ID token. */
  tenant?: string;
}

/**
 * Enterprise-Managed Authorization (SEP-990): each person who signed in to this server signs in at the remote as
 * themselves, through their organization's identity provider, without a consent page. The server exchanges what proves
 * the person's sign-in for an ID-JAG at the identity provider, and redeems that for an access token at the remote's
 * authorization server. There is no shared token: a call without a signed-in person (anonymous callers, machines,
 * workloads, background work without a caller) fails with `RemoteAuthError` before anything is sent.
 *
 * Tokens stay in memory, one per person, tenant and sign-in, and end with the sign-in. The remote's tools, resources and
 * prompts are listed per person too, so nothing is listed at startup. Needs `auth.mode` `local` or `remote`.
 */
export interface RemoteEnterpriseAuthConfig extends RemoteClientCredentials {
  mode: 'enterprise';
  /** The organization's identity provider, and this server's client there, which needs a credential. */
  idp: RemoteClientCredentials & {
    /** Its issuer, exactly as its metadata names it. An https URL, or http on a loopback host. */
    issuer: string;
    /** The client people sign in to this server with: an identity provider exchanges only its own client's ID tokens. */
    clientId: string;
    /**
     * Set it only for an identity provider that names a person differently to each client (pairwise subjects). The
     * server then can't check that the ID-JAG names the person who signed in, and relies on the provider for it.
     * @default false
     */
    pairwiseSubjects?: boolean;
  };
  /**
   * The issuer of the remote's authorization server, exactly as its metadata names it. The remote's protected resource
   * metadata (RFC 9728) must name it too: an ID-JAG goes to no other server.
   */
  issuer: string;
  /**
   * This server's client id at the remote's authorization server. Without a credential it must be the https URL of the
   * client's metadata document.
   */
  clientId: string;
  /** Space-separated scopes to ask the identity provider for. */
  scope?: string;
  /**
   * What proves the caller's sign-in at the identity provider. Default: the ID token of their sign-in through the
   * provider of `auth` whose issuer is `idp.issuer`, renewed with its refresh token (scope `offline_access`). Return
   * undefined for a caller who has to sign in again. It is asked before each call of the caller at the remote, also
   * while their token there still lives, and undefined or an error ends that token: answer from a cache of your own.
   */
  subjectToken?: (authInfo: AuthInfo) => RemoteSubjectToken | undefined | Promise<RemoteSubjectToken | undefined>;
  /** Upstream sessions kept open, one per person and sign-in. The least recently used one is closed past it. Default: 100. */
  maxSessions?: number;
}

export type RemoteAuthConfig =
  | {
      /**
       * Use static credentials for the remote server.
       * Good for trusted internal services.
       */
      mode: 'static';
      credentials: RemoteStaticCredentials;
    }
  | {
      /**
       * Forward gateway user's token to remote server.
       * Enables remote authorization decisions based on gateway user. Each caller gets its own upstream session,
       * and a call without a token to forward fails with `RemoteAuthError`.
       */
      mode: 'forward';
      /**
       * Specific claim to extract from token (default: entire token)
       */
      tokenClaim?: string;
      /**
       * Header name to use (default: 'Authorization')
       */
      headerName?: string;
      /**
       * Upstream sessions kept open, one per caller, on a remote served over session transports. The least recently
       * used one is closed past it. Default: 100.
       */
      maxSessions?: number;
    }
  | {
      /**
       * Map each caller's auth info to the credentials sent with that caller's calls. A mapper that
       * throws, or gives no credentials, fails the call with `RemoteAuthError`.
       */
      mode: 'mapped';
      mapper: (authInfo: AuthInfo | undefined) => RemoteStaticCredentials | Promise<RemoteStaticCredentials>;
      /**
       * Upstream sessions kept open, one per caller, on a remote served over session transports. The least recently
       * used one is closed past it. Default: 100.
       */
      maxSessions?: number;
    }
  | (RemoteClientCredentials & {
      /**
       * OAuth 2.0 client credentials. The gateway gets an access token from the remote's authorization server and
       * sends it as `Authorization: Bearer <token>` with every request to the remote, connecting included. It gets a
       * new one before the token expires, and when the remote answers 401 (the request is then sent once more).
       *
       * The token endpoint is `tokenUrl`, else the one `issuer` publishes (RFC 8414). Without either, it is the one the
       * remote's authorization server publishes, found through the remote's protected resource metadata (RFC 9728) or
       * at the remote's origin, and only when that server and its token endpoint are on the remote's origin: the client
       * secret is never sent to a server the remote names elsewhere. The token request names the remote as its
       * `resource` (RFC 8707). A token that can't be had fails with `RemoteAuthError`.
       *
       * Metadata comes from where the remote's 401 answer says, else from the well-known addresses. An issuer's metadata
       * is used only when its `issuer` is exactly that issuer: a trailing slash more or less makes it another one.
       *
       * The client authenticates with exactly one of `clientSecret`, `clientKey` and `signClientAssertion`, and in a way
       * the server's metadata lists. The last two need that metadata, so set `issuer` beside a `tokenUrl`. Without
       * `clientId`, no credentials are sent, and the server logs a warning.
       */
      mode: 'oauth';
      /** OAuth client id at the remote's authorization server */
      clientId?: string;
      /** Space-separated scopes to ask for */
      scope?: string;
      /** Token endpoint URL; default: the one the remote's authorization server publishes */
      tokenUrl?: string;
      /**
       * The authorization server your client credentials are for (its issuer URL); its published token endpoint is
       * used. Needed when the remote's authorization server is not on the remote's own origin and `tokenUrl` is not set.
       */
      issuer?: string;
    })
  | RemoteWagAuthConfig
  | RemoteEnterpriseAuthConfig;

/**
 * Unified loader configuration for npm/ESM package resolution and bundle fetching.
 * When `url` is set but `registryUrl` is not, both registry and bundles use `url`.
 * When `registryUrl` is also set, registry uses `registryUrl`, bundles use `url`.
 */
export interface PackageLoader {
  /** Base URL for the loader server (registry API + bundle fetching).
   *  Defaults: registry → https://registry.npmjs.org, bundles → https://esm.sh. In production `https:`, or `http:` on
   *  a loopback address, and so is each address they redirect to. */
  url?: string;
  /** Separate registry URL for version resolution (if different from bundle URL), under the rule of `url` */
  registryUrl?: string;
  /** Bearer token for authentication */
  token?: string;
  /** Env var name containing the bearer token */
  tokenEnvVar?: string;
}

/**
 * Declarative metadata describing what a remote encapsulated mcp app.
 */
export interface RemoteAppMetadata {
  /**
   * Human-friendly name for this app as shown in UIs, logs, and describe reports.
   * Keep it short, stable, and unique within a gateway (consider prefixes).
   */
  id?: string;
  /**
   * Human-friendly name for this app as shown in UIs, logs, and describe reports.
   * Keep it short, stable, and unique within a gateway (consider prefixes).
   */
  name: string;

  /**
   * Optional longer explanation of what the app does and what it exposes.
   * Used for documentation, describe reports, and UIs. Avoid secrets/PII.
   */
  description?: string;

  /**
   * The type of the remote app transport.
   * - 'url': Standard HTTP MCP server (Streamable HTTP with SSE fallback)
   * - 'worker': Local worker subprocess
   * - 'npm': NPM package loaded via esm.sh CDN
   * - 'esm': Direct ESM module URL
   */
  urlType: 'worker' | 'url' | 'npm' | 'esm';

  /**
   * The URL or path for the remote app.
   * - For 'url': HTTP(S) endpoint (e.g., 'https://api.example.com/mcp')
   * - For 'worker': Path to worker script (e.g., './workers/my-mcp.js')
   * - For 'npm': Package specifier (e.g., '@frontmcp/slack-mcp@latest')
   * - For 'esm': ESM module URL (e.g., 'https://esm.sh/@scope/pkg')
   */
  url: string;

  /**
   * Namespace prefix for tools, resources, and prompts from this remote app.
   * Helps avoid naming conflicts when orchestrating multiple remote servers.
   * @default Uses app name
   */
  namespace?: string;

  /**
   * Transport-specific options for the remote connection.
   */
  transportOptions?: RemoteTransportOptions;

  /**
   * Authentication configuration for the remote server.
   * Controls how the gateway authenticates with the remote MCP server.
   */
  remoteAuth?: RemoteAuthConfig;

  /**
   * What this server does as the client of the remote: background tasks, answers to its questions, MCP Apps pages.
   */
  client?: RemoteClientOptions;

  /**
   * Configures the app's default authentication provider.
   * If not provided, the app will use the gateway's default auth provider.
   */
  auth?: AuthOptionsInput;

  /**
   * Interval in milliseconds to refresh capabilities from the remote server, for this app.
   * A list counts as changed when any of its entries differs. Set to 0 to disable automatic refresh.
   * @default 0
   */
  refreshInterval?: number;

  /**
   * TTL in milliseconds for cached capabilities from the remote server.
   * Capabilities are cached to avoid repeated discovery calls.
   * @default 60000 (60 seconds)
   */
  cacheTTL?: number;

  /**
   * ESM/NPM-specific configuration (only used when urlType is 'npm' or 'esm').
   * Configures loader endpoints, auto-update, caching, and import map overrides.
   */
  packageConfig?: {
    /**
     * Unified loader configuration for registry API + bundle fetching.
     * The fields it sets replace the gateway-level `loader` fields; the rest come from the gateway's.
     * A `token` or `tokenEnvVar` here replaces both of the gateway's.
     */
    loader?: PackageLoader;
    /** Auto-update configuration for semver-based polling */
    autoUpdate?: {
      /** Enable background version polling */
      enabled: boolean;
      /** Polling interval in milliseconds (default: 300000 = 5 min) */
      intervalMs?: number;
    };
    /** Local cache TTL in milliseconds (default: 86400000 = 24 hours); `0` downloads the bundle on every load */
    cacheTTL?: number;
    /** Import map overrides for ESM resolution */
    importMap?: Record<string, string>;
  };

  /**
   * Include/exclude filter for selectively importing primitives from this app.
   * Supports per-type filtering (tools, resources, prompts, etc.) with glob patterns.
   *
   * @example
   * ```ts
   * { default: 'include', exclude: { tools: ['dangerous-*'] } }
   * { default: 'exclude', include: { tools: ['echo', 'add'] } }
   * ```
   */
  filter?: AppFilterConfig;

  /**
   * If true, the app will NOT be included and will act as a separated scope.
   * If false, the app will be included in MultiApp frontmcp server.
   * If 'includeInParent', the app will be included in the gateway's
   *    standalone app list and will act as a separated scope under the appName prefix
   */
  standalone: 'includeInParent' | boolean;
}

export const packageLoaderSchema = z.object({
  url: z.string().url().optional(),
  registryUrl: z.string().url().optional(),
  token: z.string().min(1).optional(),
  tokenEnvVar: z.string().min(1).optional(),
});

const esmAutoUpdateOptionsSchema = z.object({
  enabled: z.boolean(),
  intervalMs: z.number().positive().optional(),
});

const packageConfigSchema = z.object({
  loader: packageLoaderSchema.optional(),
  autoUpdate: esmAutoUpdateOptionsSchema.optional(),
  cacheTTL: z.number().nonnegative().optional(),
  importMap: z.record(z.string(), z.string()).optional(),
});

const remoteTransportOptionsSchema = z.object({
  timeout: z.number().optional(),
  retryAttempts: z.number().optional(),
  retryDelayMs: z.number().optional(),
  ...remoteListLimitsSchema.shape,
  fallbackToSSE: z.boolean().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  protocolVersion: z.enum(['legacy', '2026-07-28', 'auto']).optional(),
} satisfies RawZodShape<RemoteTransportOptions>);

const remoteStaticCredentialsSchema = z.object({
  type: z.enum(['bearer', 'basic', 'apiKey']),
  value: z.string().regex(/\S/, 'must not be empty or blank'),
  headerName: z.string().optional(),
});

/** A private RSA, EC or OKP JWK; the connection checks the rest of the key when the server starts. */
const clientKeySchema = z.custom<JWK>(
  (value) => {
    const { kty, d } = (value ?? {}) as Partial<JWK>;
    return (kty === 'RSA' || kty === 'EC' || kty === 'OKP') && typeof d === 'string' && d.length > 0;
  },
  { message: 'it must be a private RSA, EC or Ed25519 JWK' },
);

const clientCredentialFields = {
  clientSecret: z.string().min(1).optional(),
  clientKey: clientKeySchema.optional(),
  signClientAssertion: z
    .custom<SignClientAssertion>((value) => typeof value === 'function', { message: 'it must be a function' })
    .optional(),
  tokenEndpointAuthMethod: z.enum(TOKEN_ENDPOINT_AUTH_METHODS).optional(),
};

/** Credentials and a method that go together, else the message says why not. */
const fitTogether = (client: RemoteClientCredentials) => clientCredentialsProblem(client) === undefined;
const whyNotTogether = { error: ({ input }: { input?: unknown }) => clientCredentialsProblem(input as object) };

const hasCredential = ({ clientSecret, clientKey, signClientAssertion }: RemoteClientCredentials) =>
  (clientSecret ?? clientKey ?? signClientAssertion) !== undefined;

const signsAssertions = ({ clientKey, signClientAssertion }: RemoteClientCredentials) =>
  clientKey !== undefined || signClientAssertion !== undefined;

const secureIssuerSchema = z.string().refine(isSecureIdJagUrl, {
  message: 'it must be the issuer as an https URL (http only on a loopback host)',
});

const remoteAuthConfigSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('static'),
    credentials: remoteStaticCredentialsSchema,
  }),
  z.object({
    mode: z.literal('forward'),
    tokenClaim: z.string().optional(),
    headerName: z.string().optional(),
    maxSessions: z.number().int().positive().optional(),
  }),
  z.object({
    mode: z.literal('mapped'),
    mapper: z.custom<Extract<RemoteAuthConfig, { mode: 'mapped' }>['mapper']>((value) => typeof value === 'function', {
      message: 'remoteAuth.mapper must be a function',
    }),
    maxSessions: z.number().int().positive().optional(),
  }),
  z
    .object({
      mode: z.literal('oauth'),
      clientId: z.string().min(1).optional(),
      ...clientCredentialFields,
      scope: z.string().optional(),
      tokenUrl: z.string().url().optional(),
      issuer: z.string().url().optional(),
    })
    .refine(fitTogether, whyNotTogether)
    .refine((auth) => (auth.clientId !== undefined) === hasCredential(auth), {
      message:
        'remoteAuth oauth needs both clientId and clientSecret, or neither; clientKey or signClientAssertion may take the place of clientSecret',
    })
    .refine((auth) => !signsAssertions(auth) || auth.tokenUrl === undefined || auth.issuer !== undefined, {
      message: 'remoteAuth oauth needs issuer beside tokenUrl for a client assertion, which names the issuer it is for',
    }),
  z.object({
    mode: z.literal('wag'),
    assertion: z.custom<RemoteWagAuthConfig['assertion']>((value) => typeof value === 'function', {
      message: 'remoteAuth.assertion must be a function',
    }),
    scope: z.string().optional(),
    issuer: z.string().url().optional(),
    requireAdvertisedProfile: z.boolean().optional(),
    identity: z
      .custom<NonNullable<RemoteWagAuthConfig['identity']>>((value) => typeof value === 'function', {
        message: 'remoteAuth.identity must be a function',
      })
      .optional(),
    dpop: z
      .custom<NonNullable<RemoteWagAuthConfig['dpop']>>(
        (value) => typeof value === 'boolean' || typeof (value as RemoteDpopKey | null)?.proof === 'function',
        { message: 'remoteAuth.dpop must be true, false or a DpopKey' },
      )
      .optional(),
  }),
  z
    .object({
      mode: z.literal('enterprise'),
      idp: z
        .object({
          issuer: secureIssuerSchema,
          clientId: z.string().min(1),
          ...clientCredentialFields,
          pairwiseSubjects: z.boolean().optional(),
        })
        .refine(fitTogether, whyNotTogether)
        .refine(hasCredential, { message: 'it needs one of clientSecret, clientKey and signClientAssertion' }),
      issuer: secureIssuerSchema,
      clientId: z.string().min(1),
      ...clientCredentialFields,
      scope: z.string().min(1).optional(),
      subjectToken: z
        .custom<NonNullable<RemoteEnterpriseAuthConfig['subjectToken']>>((value) => typeof value === 'function', {
          message: 'it must be a function',
        })
        .optional(),
      maxSessions: z.number().int().positive().optional(),
    })
    .refine(fitTogether, whyNotTogether)
    .refine((auth) => hasCredential(auth) || isCimdClientId(auth.clientId), {
      message:
        'remoteAuth enterprise needs clientSecret, clientKey or signClientAssertion, or a clientId that is the https URL of its metadata document, with a path',
    }),
]);

export const frontMcpRemoteAppMetadataSchema = z
  .looseObject({
    id: z.string().optional(),
    name: z.string().min(1),
    description: z.string().optional(),
    urlType: z.enum(['worker', 'url', 'npm', 'esm']),
    url: z.string().min(1),
    namespace: z.string().optional(),
    transportOptions: remoteTransportOptionsSchema.optional(),
    remoteAuth: remoteAuthConfigSchema.optional(),
    client: remoteClientOptionsSchema.optional(),
    auth: authOptionsSchema.optional(),
    refreshInterval: z.number().optional(),
    cacheTTL: z.number().optional(),
    packageConfig: packageConfigSchema.optional(),
    filter: appFilterConfigSchema.optional(),
    standalone: z
      .union([z.literal('includeInParent'), z.boolean()])
      .optional()
      .default(false),
  } satisfies RawZodShape<RemoteAppMetadata>)
  .refine(
    (data) => {
      // For npm/esm urlTypes, url is a package specifier (no scheme required)
      if (data.urlType === 'npm' || data.urlType === 'esm') return true;
      // For url/worker types, require a valid URI scheme
      return isValidMcpUri(data.url);
    },
    { message: 'URL must have a valid scheme for url/worker types (e.g., https://, file://)' },
  );

/**
 * An app whose code is imported on its first call: `apps: [{ name: 'Billing', lazy: () => import('./billing.app') }]`.
 * Until then `frontmcp.manifest.json` (written by `frontmcp build`) answers the lists for it.
 */
export interface LazyAppMetadata {
  /** The id of the `@App` the import loads; defaults to one derived from `name`, as for that app. */
  id?: string;
  name: string;
  description?: string;
  /** Imports the app: resolves to its `@App` class, or a module whose default export (or only `@App` export) is one. */
  lazy: () => Promise<unknown>;
  /** Turns the whole app on and off. While it is off its entries are refused with `FEATURE_OFF` and it is never imported. */
  enabled?: EnabledOption;
}

export const lazyAppMetadataSchema = z.strictObject({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  description: z.string().optional(),
  lazy: z.custom<LazyAppMetadata['lazy']>((value) => typeof value === 'function', {
    message: "`lazy` must be a function that imports the app, such as () => import('./billing.app')",
  }),
  enabled: enabledOptionSchema.optional(),
} satisfies RawZodShape<LazyAppMetadata>);

export type AppMetadata = LocalAppMetadata | RemoteAppMetadata;

// ═══════════════════════════════════════════════════════════════════
// App.esm() / App.remote() OPTION TYPES
// ═══════════════════════════════════════════════════════════════════

/**
 * Options for `App.esm()` — loads an @App-decorated class from an npm package.
 * Extends {@link EsmOptions} with app-specific fields.
 */
export interface EsmAppOptions extends EsmOptions {
  /** The app's name in logs (default: the package name); without a `namespace`, also its namespace and id */
  name?: string;
  /**
   * Namespace prefix for tools, resources, and prompts; skills, agents, jobs and workflows keep their own names.
   * Default: the `name` when set, else the package name without its scope, limited to the MCP tool-name characters
   * (`@acme/status-tools` gives `status-tools`). The app's id follows it when no `name` is set.
   */
  namespace?: string;
  /** Human-readable description */
  description?: string;
  /** Standalone mode */
  standalone?: boolean | 'includeInParent';
  /**
   * Poll for a newer version that satisfies the range, and swap every kind of entry to it; the loaded version keeps
   * serving until the new one built and passed the checks startup runs on an app
   */
  autoUpdate?: { enabled: boolean; intervalMs?: number };
  /** Import map overrides for ESM resolution */
  importMap?: Record<string, string>;
  /** Include/exclude filter for selectively importing primitives, by their names in the package */
  filter?: AppFilterConfig;
}

/**
 * Options for `App.remote()` — connects to an external MCP server via HTTP.
 * Extends {@link RemoteOptions} with app-specific fields.
 */
export interface RemoteUrlAppOptions extends RemoteOptions {
  /** Override the auto-derived app name */
  name?: string;
  /** Namespace prefix for tools, resources, and prompts */
  namespace?: string;
  /** Human-readable description */
  description?: string;
  /** Standalone mode */
  standalone?: boolean | 'includeInParent';
  /** Interval (ms) to refresh capabilities from the remote server, for this app (0 = off) */
  refreshInterval?: number;
  /** TTL (ms) for cached capabilities */
  cacheTTL?: number;
  /** Include/exclude filter for selectively importing primitives */
  filter?: AppFilterConfig;
}

// An app's `auth.stdio.identity` may be a `StdioIdentityResolver`, and tsc names it in this file's declarations by
// this re-export; without one it writes a path into the repository's auth build that a consumer cannot resolve.
export type { StdioIdentityResolver } from '@frontmcp/auth';
