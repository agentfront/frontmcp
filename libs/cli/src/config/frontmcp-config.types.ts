/**
 * FrontMCP Configuration Types
 *
 * Defines the unified deployment configuration schema.
 * Used by `frontmcp.config.(json|yml|js|ts)` files.
 *
 * Separation of concerns:
 * - frontmcp.config = deployment (targets, server defaults, cookies, CSP)
 * - @FrontMcp() = runtime (auth, tools, resources, transport)
 * - Environment variables = secrets/overrides (Redis password, API keys)
 */

import type { SetupDefinition } from '../commands/build/exec/setup';

// ============================================
// Server Defaults
// ============================================

/**
 * Applied at run time as `FRONTMCP_CORS_*` defaults (the build writes them into the
 * artifact; `frontmcp dev` exports them); an explicit `@FrontMcp({ http: { cors } })` wins.
 */
export interface CorsConfig {
  /** Allowed origins (`['*']` = any origin). Omitted or empty = no CORS headers, the server default. */
  origins?: string[];
  /** Allow credentials (cookies, authorization headers). @default false */
  credentials?: boolean;
  /** Preflight cache max age in seconds. */
  maxAge?: number;
}

export interface CspConfig {
  /** Enable CSP headers. @default false */
  enabled?: boolean;
  /** CSP directives (e.g., 'default-src': "'self'"). */
  directives?: Record<string, string | string[]>;
  /** Report URI for CSP violations. */
  reportUri?: string;
  /** Use Content-Security-Policy-Report-Only instead. @default false */
  reportOnly?: boolean;
}

/**
 * The load-balancer affinity cookie a distributed deployment sets (other targets set none).
 * Applied at run time as `FRONTMCP_AFFINITY_COOKIE*` defaults.
 */
export interface CookiesConfig {
  /** LB affinity cookie name. @default '__frontmcp_node' */
  affinity?: string;
  /** Cookie domain. */
  domain?: string;
  /** SameSite policy. @default 'Strict' */
  sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface SecurityHeadersConfig {
  /** Strict-Transport-Security. Set to false to disable. */
  hsts?: string | false;
  /** X-Content-Type-Options. Set to false to disable. @default 'nosniff' */
  contentTypeOptions?: string | false;
  /** X-Frame-Options. Set to false to disable. @default 'DENY' */
  frameOptions?: string | false;
  /** Custom response headers. */
  custom?: Record<string, string>;
}

/**
 * HTTP options — aligns with `@FrontMcp({ http })`.
 *
 * Available on targets that serve HTTP:
 * - node, distributed: full (port + cors)
 * - vercel, lambda, cloudflare: no port (platform-managed), but cors applies
 * - browser, sdk, cli: not available
 */
export interface HttpConfig {
  /**
   * HTTP port, passed to the server as `FRONTMCP_HTTP_PORT`. Only for node/distributed. `--port`, `PORT` in the
   * environment, a `.env` `PORT` and `@FrontMcp({ http: { port } })` win over it (BC2-022). @default 3000
   */
  port?: number;
  /** Unix socket path (alternative to port; `FRONTMCP_DAEMON_SOCKET` default). Only for node/distributed. */
  socketPath?: string;
  /** MCP entry path ('' or '/mcp'); wins over `transport.http.path` for this deployment. @default '' */
  entryPath?: string;
  /** CORS configuration. */
  cors?: CorsConfig;
}

/**
 * Server-level options for targets that handle HTTP responses.
 * Separated from HttpConfig because these apply even to serverless
 * targets that don't control the port (Cloudflare, Vercel, Lambda).
 */
export interface ServerDefaults {
  /** HTTP configuration (port, cors). */
  http?: HttpConfig;
  /** Content Security Policy. */
  csp?: CspConfig;
  /** Cookie configuration. */
  cookies?: CookiesConfig;
  /** Security headers. */
  headers?: SecurityHeadersConfig;
}

// ============================================
// Build Options
// ============================================

export interface EsbuildOptions {
  /** Dependencies to exclude from bundle. */
  external?: string[];
  /** Global defines. */
  define?: Record<string, string>;
  /** Build target (e.g., 'node22'). */
  target?: string;
  /** Minify output. */
  minify?: boolean;
}

export interface BuildOptions {
  /** esbuild/bundler options. */
  esbuild?: EsbuildOptions;
  /** System/native dependencies for CLI packaging. */
  dependencies?: {
    system?: string[];
    nativeAddons?: string[];
  };
  /** Storage type for CLI setup. */
  storage?: {
    type: 'sqlite' | 'redis' | 'none';
    required?: boolean;
  };
  /** Network defaults. */
  network?: {
    defaultPort?: number;
    supportsSocket?: boolean;
  };
}

// ============================================
// HA Configuration (distributed target only)
// ============================================

export interface HaDeploymentConfig {
  /** Heartbeat interval in ms. @default 10000 */
  heartbeatIntervalMs?: number;
  /** Heartbeat TTL in ms (should be 2-3x interval). @default 30000 */
  heartbeatTtlMs?: number;
  /** Grace period before claiming orphaned sessions. @default 5000 */
  takeoverGracePeriodMs?: number;
  /** Redis key prefix for HA keys. @default `ha:` below the session `keyPrefix`: `mcp:<hash of the server's name>:ha:` */
  redisKeyPrefix?: string;
}

// ============================================
// CLI Configuration (cli target only)
// ============================================

export interface CliTargetConfig {
  /** CLI description. */
  description?: string;
  /** Default output format. @default 'text' */
  outputDefault?: 'text' | 'json';
  /** Require authentication for CLI. */
  authRequired?: boolean;
  /** Tools to exclude from CLI. */
  excludeTools?: string[];
  /** OAuth configuration for CLI authentication. */
  oauth?: {
    serverUrl?: string;
    clientId?: string;
    defaultScope?: string;
    portRange?: [number, number];
    /**
     * Sign in with `signInNative` from `@frontmcp/auth/native`: the endpoints come from the issuer's metadata, the
     * token names `resource`, and an expired token is refreshed. Off, `login` posts to `<serverUrl>/oauth/authorize`
     * and `/oauth/token`. @default false
     */
    nativeSignIn?: boolean;
    /** With `nativeSignIn`, the authorization server to sign in at. @default the server URL */
    issuer?: string;
    /** With `nativeSignIn`, the resource (RFC 8707) the token is for. */
    resource?: string;
  };
}

// ============================================
// Wrangler Configuration (cloudflare target only)
// ============================================

export interface WranglerConfig {
  /** Worker name. */
  name?: string;
  /** Compatibility date. Defaults to `2024-11-11`: `nodejs_compat` turns on `nodejs_compat_v2` from `2024-09-23`, and Upstash needs `2024-11-11`. */
  compatibilityDate?: string;
  /**
   * Extra Cloudflare compatibility flags. `nodejs_compat` is always emitted
   * (the FrontMCP worker entry requires Node builtins), so list only additions
   * here — e.g. `['nodejs_compat_populate_process_env']`.
   */
  compatibilityFlags?: string[];
}

// ============================================
// Deployment Targets
// ============================================

export type DeploymentTargetType =
  'node' | 'distributed' | 'cli' | 'vercel' | 'lambda' | 'cloudflare' | 'browser' | 'sdk' | 'mcpb';

interface DeploymentBase {
  /** Deployment target type. */
  target: DeploymentTargetType;
  /** Output directory override. @default 'dist/{target}' */
  outDir?: string;
  /** Environment variables injected at build time. */
  env?: Record<string, string>;
}

export interface NodeDeployment extends DeploymentBase {
  target: 'node';
  /** Server config (http with port, csp, cookies, headers). */
  server?: ServerDefaults;
}

export interface DistributedDeployment extends DeploymentBase {
  target: 'distributed';
  /** Server config (http with port, csp, cookies, headers). */
  server?: ServerDefaults;
  /** HA configuration. */
  ha?: HaDeploymentConfig;
}

export interface CliDeployment extends DeploymentBase {
  target: 'cli';
  /** Output JS bundle instead of native binary. */
  js?: boolean;
  /** CLI-specific configuration. */
  cli?: CliTargetConfig;
  /** Single Executable Application settings. */
  sea?: { enabled?: boolean };
}

export interface VercelDeployment extends DeploymentBase {
  target: 'vercel';
  /** Server config (no port — platform-managed, but cors/csp/cookies apply). */
  server?: ServerDefaults;
}

export interface LambdaDeployment extends DeploymentBase {
  target: 'lambda';
  /** Server config (no port — platform-managed, but cors/csp/cookies apply). */
  server?: ServerDefaults;
}

/** Durable Object sessions of a Cloudflare Worker (needs `@frontmcp/edge`). */
export interface CloudflareSessionsConfig {
  /** Durable Object binding name in `wrangler.toml`. @default 'FRONTMCP_SESSIONS' */
  binding?: string;
  /** Name the entry exports the Durable Object class under. @default 'FrontMcpSession' */
  className?: string;
}

/** The Durable Object that keeps `local` and `remote` auth state for every isolate (needs `@frontmcp/edge`). */
export interface CloudflareAuthStoreConfig {
  /** Durable Object binding name in `wrangler.toml`. @default 'FRONTMCP_AUTH_STORE' */
  binding?: string;
  /** Name the entry exports the Durable Object class under. @default 'FrontMcpAuthStore' */
  className?: string;
}

/** The Durable Objects that run the server's background tasks, jobs and workflows, one for each run (needs `@frontmcp/edge`). */
export interface CloudflareRunsConfig {
  /** Durable Object binding name in `wrangler.toml`. @default 'FRONTMCP_RUNS' */
  binding?: string;
  /** Name the entry exports the Durable Object class under. @default 'FrontMcpRun' */
  className?: string;
  /**
   * CPU time in milliseconds each request and each run may use, written as `limits.cpu_ms` into a `wrangler.toml` that
   * sets none; Cloudflare allows 30 seconds without it, and at most 5 minutes.
   */
  cpuMs?: number;
}

/**
 * The Cloudflare resources the server's `cloudflare-kv`, `cloudflare-d1` and `cloudflare-durable-object` stores use
 * (needs `@frontmcp/edge`). The build writes each one's binding into `wrangler.toml`.
 */
export interface CloudflareStorageConfig {
  /** A KV namespace: eventually consistent, for Remember and the cache. */
  kv?: {
    /** Binding name in `wrangler.toml`. @default 'FRONTMCP_KV' */
    binding?: string;
    /** The namespace id; left out, wrangler creates the namespace on deploy. */
    id?: string;
  };
  /** A D1 database: strongly consistent, for tasks, credentials and Remember. */
  d1?: {
    /** Binding name in `wrangler.toml`. @default 'FRONTMCP_DB' */
    binding?: string;
    /** @default 'frontmcp' */
    databaseName?: string;
    /** The database id; left out, wrangler creates the database on deploy. */
    databaseId?: string;
  };
  /** A Durable Object: strongly consistent, for rate limits, tasks and credentials. */
  durableObject?: {
    /** Binding name in `wrangler.toml`. @default 'FRONTMCP_STORE' */
    binding?: string;
    /** Name the entry exports the Durable Object class under. @default 'FrontMcpStore' */
    className?: string;
  };
}

/** The Cron Trigger that starts the work no request starts (needs `@frontmcp/edge`). */
export interface CloudflareClockConfig {
  /** Its expression, in UTC. @default '* * * * *' */
  cron?: string;
  /** Where the isolates of the Worker keep which work was taken. */
  store:
    | { type: 'cloudflare-d1'; cloudflareD1?: { binding?: string; table?: string } }
    | { type: 'cloudflare-durable-object'; cloudflareDurableObject?: { binding?: string; name?: string } };
}

/** The Durable Object that tells the open streams of a Worker what happens in other places. */
export interface CloudflareNotificationsConfig {
  /** Durable Object binding name in `wrangler.toml`. @default 'FRONTMCP_HUB' */
  binding?: string;
  /** Name the entry exports the Durable Object class under. @default 'FrontMcpHub' */
  className?: string;
}

export interface CloudflareDeployment extends DeploymentBase {
  target: 'cloudflare';
  /** Server config (no port — platform-managed, but cors/csp/cookies apply). */
  server?: ServerDefaults;
  /** Wrangler configuration. */
  wrangler?: WranglerConfig;
  /**
   * Keep each session in a Durable Object. The build exports the class from the
   * entry and writes its `[[durable_objects.bindings]]` and migration into `wrangler.toml`.
   */
  sessions?: CloudflareSessionsConfig;
  /**
   * Keep `local` and `remote` auth's pending sign-ins, codes and refresh tokens in a
   * Durable Object every isolate reaches, unless `@FrontMcp` sets `auth.tokenStorage`.
   */
  authStore?: CloudflareAuthStoreConfig;
  /**
   * Run background tasks, jobs and workflows in Durable Objects, one for each run, for at most 14 minutes. The build
   * exports the class from the entry and writes its binding and migration into `wrangler.toml`. Needs `tasks.storage`
   * or `jobs.store` in D1 or a Durable Object, the secret MCP_SESSION_SECRET, and Cloudflare's paid plan.
   */
  runs?: CloudflareRunsConfig;
  /**
   * Tell clients on the streams they have open what happens in other isolates and Durable Objects: changed resources,
   * published events (`events/stream`), and the status, progress and log lines of the background tasks (`runs`) that
   * their session started. Off by default, as each change is a billed request to a Durable Object.
   */
  notifications?: CloudflareNotificationsConfig;
  /**
   * The KV namespace, D1 database and Durable Object the server's Cloudflare stores use. The build writes their
   * bindings into `wrangler.toml` and exports the Durable Object class from the entry.
   */
  storage?: CloudflareStorageConfig;
  /**
   * Do the work that no request starts at the times of a Cron Trigger: duties, the runs of scheduled workflows (with
   * `runs`), webhook deliveries that are due again, expired event subscriptions and stopped job runs. The build writes
   * the trigger into `wrangler.toml` and the entry exports `scheduled`. Needs Cloudflare's paid plan: the free one gives
   * a tick 10 ms of CPU.
   */
  clock?: CloudflareClockConfig;
}

export interface BrowserDeployment extends DeploymentBase {
  target: 'browser';
  /** No server — browser bundles are client-side. */
}

export interface SdkDeployment extends DeploymentBase {
  target: 'sdk';
  /** No server — SDK is a library. */
}

// ============================================
// MCPB Deployment (MCP Bundle)
// ============================================

export interface McpbAuthor {
  name: string;
  email?: string;
  url?: string;
}

export type McpbUserConfigType = 'string' | 'number' | 'boolean' | 'directory' | 'file';

export interface McpbUserConfigEntry {
  type: McpbUserConfigType;
  title: string;
  description?: string;
  required?: boolean;
  default?: string | number | boolean;
  multiple?: boolean;
  sensitive?: boolean;
  min?: number;
  max?: number;
}

/** A `userConfig` entry in `frontmcp.config`: an MCPB `user_config` entry plus the env var it reaches the server in. */
export interface McpbUserConfigOption extends McpbUserConfigEntry {
  /** Env var the server receives the value in. @default the key in UPPER_SNAKE_CASE (`deskApiKey` → `DESK_API_KEY`) */
  env?: string;
}

export interface McpbCompatibility {
  /** Semver range for Claude Desktop (e.g., ">=1.0.0"). */
  claude_desktop?: string;
  /** Supported platforms. */
  platforms?: Array<'darwin' | 'win32' | 'linux'>;
  /** Runtime version constraints. */
  runtimes?: {
    node?: string;
    python?: string;
  };
}

export type McpbRepository = string | { type: string; url: string };

export interface McpbDeployment extends DeploymentBase {
  target: 'mcpb';
  /** Human-friendly display name. */
  displayName?: string;
  /** Long markdown description. */
  longDescription?: string;
  /** Author object — overrides parsed package.json.author. */
  author?: McpbAuthor;
  /** SPDX license identifier — overrides package.json.license. */
  license?: string;
  /** Project homepage URL. */
  homepage?: string;
  /** Source repository. */
  repository?: McpbRepository;
  /** Documentation URL. */
  documentation?: string;
  /** Support URL (issues/contact). */
  support?: string;
  /** Path to icon (PNG) relative to project root. */
  icon?: string;
  /** Keywords for search. */
  keywords?: string[];
  /** Privacy policy URLs. */
  privacyPolicies?: string[];
  /** Runtime/platform compatibility constraints. */
  compatibility?: McpbCompatibility;
  /** User-configurable inputs, each passed to the server as an env var (`mcp_config.env`). */
  userConfig?: Record<string, McpbUserConfigOption>;
  /** Single-executable binary integration. */
  sea?: {
    /** Build SEA binary for host platform. */
    enabled?: boolean;
    /** Directory of pre-built cross-platform SEA binaries to merge. */
    mergeFrom?: string;
  };
  /** Removed in 2.0 (BC2-188): it had no effect. */
  includeNodeModules?: never;
  /** Deterministic archive output. @default true */
  deterministic?: boolean;
}

export type DeploymentTarget =
  | NodeDeployment
  | DistributedDeployment
  | CliDeployment
  | VercelDeployment
  | LambdaDeployment
  | CloudflareDeployment
  | BrowserDeployment
  | SdkDeployment
  | McpbDeployment;

// ============================================
// CLI extension (issue #409)
// ============================================

/** Positional argument for a project-defined command. */
export interface ProjectCommandArgument {
  /** Argument name (kebab-case). Shown in --help. */
  name: string;
  /** Required (`<name>`) vs optional (`[name]`). @default false */
  required?: boolean;
  /** One-line description. */
  description?: string;
  /** Variadic (`<name...>`/`[name...]`). @default false */
  variadic?: boolean;
}

/** Named option for a project-defined command. */
export interface ProjectCommandOption {
  /** Commander flag spec, e.g. `-f, --force` or `-p, --port <num>`. */
  flags: string;
  /** One-line description. */
  description?: string;
  /** Default value forwarded to Commander. */
  default?: string | number | boolean;
}

/** A single project-defined CLI command. */
export interface ProjectCommandEntry {
  /** Path to the runner module (TS or JS), relative to project root. */
  entry: string;
  /** One-line description shown under "Project commands" in --help. */
  description?: string;
  /** Positional arguments. */
  arguments?: ProjectCommandArgument[];
  /** Named options. */
  options?: ProjectCommandOption[];
  /** Hide from --help. Verb is still invokable. @default false */
  hidden?: boolean;
}

/** CLI extension block — see `cli.commands` in frontmcp.config. */
export interface CliExtensionConfig {
  /**
   * Map of verb name → command definition. Verb names may include `:`,
   * `_`, and `-` (e.g. `project:init`, `db-migrate`). Reserved verbs (the
   * built-in ones) are rejected at config-load time.
   */
  commands?: Record<string, ProjectCommandEntry>;
}

// ============================================
// Top-Level Config
// ============================================

// ============================================
// Transport defaults (issue #400)
// ============================================

/**
 * Per-protocol defaults consumed by `dev` / `inspector` / `pm start` /
 * `pm socket` so server-startup flags don't have to be re-typed on every
 * CLI invocation.
 */
export interface TransportConfig {
  /** Default protocol when no flag is set. */
  default?: 'http' | 'sse' | 'stdio';
  /** HTTP transport defaults — overridden by `--port` / per-deployment `server.http.port`. */
  http?: {
    /**
     * Default HTTP port: the last choice before the default, one port order (BC2-022), most important first:
     * `--port`, `PORT` in the environment, a `PORT` in `.env`, `@FrontMcp({ http: { port } })`, this, then 3000.
     * `frontmcp dev` passes it to the server as `FRONTMCP_HTTP_PORT`. The 1.x `preferEnvPort` is gone: `PORT`
     * always wins over it.
     */
    port?: number;
    /** Mount path (e.g., '/mcp'). */
    path?: string;
    /** Host in the `clients.<name>.url` that `eject-mcp-config` derives (default `127.0.0.1`); not the address the server listens on (`security.bindAddress` or `FRONTMCP_BIND_ADDRESS`). */
    host?: string;
  };
  /** Stdio transport defaults — used by `inspector` to spawn the server. */
  stdio?: {
    command?: string;
    args?: string[];
  };
}

// ============================================
// Env overlays (issue #400)
// ============================================

/**
 * Top-level env overlays. `shared` applies everywhere; mode-specific
 * overlays (`dev`, `test`, `ship`) are merged on top of `shared`.
 *
 * Effective env = `shared` ⊕ `<mode>` (later wins). `.env` / `.env.local`
 * files still load and take precedence over config overlays (parity with
 * existing `dev` behavior).
 */
export interface EnvOverlays {
  shared?: Record<string, string>;
  dev?: Record<string, string>;
  test?: Record<string, string>;
  ship?: Record<string, string>;
}

// ============================================
// MCP client connection snippets (issue #400)
// ============================================

export type McpClientName = 'claude-code' | 'claude-desktop' | 'cursor' | 'windsurf' | 'vscode';

export interface ClientConnection {
  /** Display name. Defaults to the top-level `name` field. */
  name?: string;
  /** Transport protocol. */
  transport: 'http' | 'sse' | 'stdio';
  /** Spawn command (for `stdio` transport). */
  command?: string;
  /** Spawn args (for `stdio` transport). */
  args?: string[];
  /** Env vars to set on the spawned client. */
  env?: Record<string, string>;
  /** Server URL (for `http` / `sse` transport). */
  url?: string;
}

/**
 * Per-client connection descriptors consumed by `frontmcp eject-mcp-config
 * <client>` to emit ready-to-paste `.mcp.json` /
 * `claude_desktop_config.json` / Cursor / Windsurf / VS Code snippets.
 */
export type ClientsConfig = Partial<Record<McpClientName, ClientConnection>>;

// ============================================
// Test runner defaults (issue #400)
// ============================================

/**
 * `frontmcp test` defaults. CLI flags (`--timeout`, `--runInBand`,
 * `--coverage`, positional test patterns) override these.
 */
export interface TestConfig {
  timeoutMs?: number;
  runInBand?: boolean;
  testMatch?: string[];
  coverage?: boolean;
  /**
   * Extra ESM-only packages the injected Jest config must transpile, merged
   * with the built-in `jose`. Only needed when a dependency ships pure ESM.
   */
  esmPackages?: string[];
}

// ============================================
// Skills install / export defaults (issue #400)
// ============================================

/**
 * `frontmcp skills install` / `export` defaults. `install` is the list of
 * catalog skill names a project depends on so `frontmcp skills install`
 * with no arguments installs the curated set.
 */
export interface SkillsCliConfig {
  provider?: 'claude' | 'codex';
  bundle?: 'recommended' | 'minimal' | 'full' | 'none';
  install?: string[];
  exportTarget?: 'cursor' | 'windsurf' | 'copilot';
}

// ============================================
// MCP Registry publishing
// ============================================

/**
 * `frontmcp registry publish` defaults. The server's name and description come
 * from `@FrontMcp({ registry })`; `--url` and `--registry` override these.
 */
export interface RegistryCliConfig {
  /** Public Streamable HTTP URL of the deployed server (`remotes[0]` in server.json). */
  url?: string;
  /** Packages listed in server.json: `'npm'` lists package.json's name and version. */
  packages?: Array<'npm'>;
  /** MCP Registry base URL. @default 'https://registry.modelcontextprotocol.io' */
  registryUrl?: string;
}

// ============================================
// Publishing checks
// ============================================

/** `frontmcp check` defaults; `--fail-on` overrides `failOn`. */
export interface CheckCliConfig {
  /** Ids of the checks to skip, such as `'tool-annotations'`. */
  disable?: string[];
  /** Lowest severity that fails the run. @default 'error' */
  failOn?: 'error' | 'warning';
}

/**
 * File-based registration: the folders whose files `frontmcp discover` registers (each file's default export, a tool,
 * resource or prompt), and the file it writes for `@App({ discover })`. Paths are from the project root.
 */
export interface DiscoverConfig {
  /** @default 'src/tools' */
  tools?: string;
  /** @default 'src/resources' */
  resources?: string;
  /** @default 'src/prompts' */
  prompts?: string;
  /** @default 'src/discovered.generated.ts' */
  out?: string;
}

// ============================================
// Top-level config
// ============================================

export interface FrontMcpConfig {
  /** JSON Schema pointer for IDE autocomplete. */
  $schema?: string;
  /** Server name (alphanumeric, .-_ allowed). */
  name: string;
  /** Server version (semver). @default '1.0.0' */
  version?: string;
  /** Entry point file path. */
  entry?: string;
  /** Node.js version requirement. @default '>=24.0.0' */
  nodeVersion?: string;
  /** Build targets — server config lives inside each target that needs it. */
  deployments: DeploymentTarget[];
  /** Build/bundler options. */
  build?: BuildOptions;
  /** Install-time questionnaire: `frontmcp install` / `configure`, and MCPB `user_config`. */
  setup?: SetupDefinition;
  /** Project-defined CLI extensions (issue #409). */
  cli?: CliExtensionConfig;

  // Issue #400 — config drives every command, not just `build`
  /** Transport defaults consumed by `dev` / `inspector` / `pm start` / `pm socket`. */
  transport?: TransportConfig;
  /** Env overlays merged in addition to `.env` / `.env.local`. */
  env?: EnvOverlays;
  /** Per-client snippets emitted by `frontmcp eject-mcp-config <client>`. */
  clients?: ClientsConfig;
  /** `frontmcp test` defaults overridden by CLI flags. */
  test?: TestConfig;
  /** `frontmcp skills install` / `export` defaults. */
  skills?: SkillsCliConfig;
  /** `frontmcp registry publish` defaults. */
  registry?: RegistryCliConfig;
  /** `frontmcp check` defaults. */
  check?: CheckCliConfig;
  /** File-based registration (`frontmcp discover`, run by `dev`, `build` and `test`); `true` for the defaults. */
  discover?: true | DiscoverConfig;
}
