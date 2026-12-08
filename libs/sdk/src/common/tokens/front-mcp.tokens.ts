import type { FrontMcpMetadata } from '../metadata';
import type { RawMetadataShape } from '../types';
import { tokenFactory } from './base.tokens';

export const FrontMcpTokens: RawMetadataShape<FrontMcpMetadata> = {
  type: tokenFactory.type('root'),
  info: tokenFactory.meta('info'),
  // Captured call-site dir (#469) — anchors auth.ui relative paths.
  __sourceDir: tokenFactory.meta('__sourceDir'),
  instructions: tokenFactory.meta('instructions'),
  instructionsBudget: tokenFactory.meta('instructionsBudget'),
  manifest: tokenFactory.meta('manifest'),
  // the server's map of entries to their `enabled` switch
  enabled: tokenFactory.meta('enabled'),
  apps: tokenFactory.meta('apps'),
  http: tokenFactory.meta('http'),
  redis: tokenFactory.meta('redis'),
  pubsub: tokenFactory.meta('pubsub'),
  transport: tokenFactory.meta('transport'),
  // deprecated pre-1.0 session options: accepted only to warn that they are ignored (#702)
  session: tokenFactory.meta('session'),
  serve: tokenFactory.meta('serve'),
  splitByApp: tokenFactory.meta('splitByApp'),
  auth: tokenFactory.meta('auth'),
  logging: tokenFactory.meta('logging'),

  // global scoped providers
  providers: tokenFactory.meta('providers'),
  authProvidersVault: tokenFactory.meta('authProvidersVault'),
  // provider lifecycle hooks (onShutdown timeout)
  lifecycle: tokenFactory.meta('lifecycle'),
  future: tokenFactory.meta('future'),
  container: tokenFactory.meta('container'),
  offload: tokenFactory.meta('offload'),
  // development aids (hook trace)
  devtools: tokenFactory.meta('devtools'),
  // global scoped tools (shared across apps)
  tools: tokenFactory.meta('tools'),
  // global scoped resources (shared across apps)
  resources: tokenFactory.meta('resources'),
  // global scoped skills (shared across apps)
  skills: tokenFactory.meta('skills'),
  // server-level plugins (instantiated per scope)
  plugins: tokenFactory.meta('plugins'),
  // server-level adapters (instantiated per scope)
  adapters: tokenFactory.meta('adapters'),
  // custom flows every scope registers
  flows: tokenFactory.meta('flows'),
  // pagination configuration
  pagination: tokenFactory.meta('pagination'),
  // outbound this.fetch() configuration
  fetch: tokenFactory.meta('fetch'),
  storage: tokenFactory.meta('storage'),
  // elicitation configuration
  elicitation: tokenFactory.meta('elicitation'),
  // skills HTTP configuration
  skillsConfig: tokenFactory.meta('skillsConfig'),
  // ext-apps configuration
  extApps: tokenFactory.meta('extApps'),
  // sqlite storage configuration
  sqlite: tokenFactory.meta('sqlite'),
  // UI kit configuration
  ui: tokenFactory.meta('ui'),
  // jobs and workflows configuration
  jobs: tokenFactory.meta('jobs'),
  idempotency: tokenFactory.meta('idempotency'),
  files: tokenFactory.meta('files'),
  // default package loader for ESM apps
  loader: tokenFactory.meta('loader'),
  // rate limiting, concurrency control, and timeout
  throttle: tokenFactory.meta('throttle'),
  // observability (tracing, structured logging, request logs)
  observability: tokenFactory.meta('observability'),
  // health and readiness endpoints
  health: tokenFactory.meta('health'),
  // /metrics endpoint (issue #397)
  metrics: tokenFactory.meta('metrics'),
  // MCP Registry domain proof, server card and AI Catalog
  registry: tokenFactory.meta('registry'),
  // channels configuration (Claude Code notifications)
  channels: tokenFactory.meta('channels'),
  // events configuration (MCP Events extension)
  events: tokenFactory.meta('events'),
  // authorities configuration (RBAC/ABAC/ReBAC)
  authorities: tokenFactory.meta('authorities'),
  // background tasks configuration (MCP 2025-11-25 tasks spec)
  tasks: tokenFactory.meta('tasks'),
  // output validation policy (e.g., reject non-finite numeric output)
  output: tokenFactory.meta('output'),
  input: tokenFactory.meta('input'),
  // per-client answer shaping, keyed by a clientInfo.name glob
  clients: tokenFactory.meta('clients'),
};
