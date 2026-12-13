export type Command =
  | 'dev'
  | 'build'
  | 'init'
  | 'doctor'
  | 'inspector'
  | 'create'
  | 'help'
  | 'version'
  | 'test'
  | 'socket'
  // Process Manager commands
  | 'start'
  | 'stop'
  | 'restart'
  | 'status'
  | 'list'
  | 'logs'
  | 'service'
  // Package Manager commands
  | 'install'
  | 'uninstall'
  | 'configure';

export type DeploymentAdapter = 'node' | 'vercel' | 'lambda' | 'cloudflare' | 'distributed';
export type BuildTarget =
  | 'cli'
  | 'node'
  | 'sdk'
  | 'browser'
  | 'cloudflare'
  | 'vercel'
  | 'lambda'
  | 'distributed'
  | 'mcpb';

export type RedisSetupOption = 'docker' | 'existing' | 'none';
export type PackageManagerOption = 'npm' | 'yarn' | 'pnpm';

export interface ParsedArgs {
  _: string[];
  outDir?: string;
  entry?: string;
  help?: boolean;
  runInBand?: boolean;
  watch?: boolean;
  verbose?: boolean;
  timeout?: number;
  coverage?: boolean;
  // Test --no-env flag (skip .env / .env.local loading)
  env?: boolean;
  // Test --replay <file> and --replay-ignore <paths>
  replay?: string;
  replayIgnore?: string[];
  // Build --target flag (unified build target)
  buildTarget?: BuildTarget;
  // Build --js flag (cli target: produce JS bundle instead of SEA binary)
  js?: boolean;
  // Build --no-clean flag (keep whatever is already in outDir)
  clean?: boolean;
  // Build --no-manifest (skip frontmcp.manifest.json) and --strict-lint (fail on a manifest lint finding)
  manifest?: boolean;
  strictLint?: boolean;
  // MCPB flags
  sea?: boolean;
  mergeFrom?: string;
  icon?: string;
  noDeterministic?: boolean;
  stageOnly?: boolean;
  // Create command flags
  yes?: boolean;
  target?: DeploymentAdapter;
  redis?: RedisSetupOption;
  cicd?: boolean;
  pm?: PackageManagerOption;
  // Socket command flags
  socket?: string;
  db?: string;
  background?: boolean;
  // Process Manager flags
  port?: number;
  force?: boolean;
  maxRestarts?: number;
  follow?: boolean;
  lines?: number;
  // `frontmcp dev` flags (issue #398)
  autoPort?: boolean;
  showConflict?: boolean;
  // Install flags
  registry?: string;
  /** `frontmcp install --confirm-addons`: no effect since 2.0, where it is the default; the install prints a notice. */
  confirmAddons?: boolean;
  // Create --nx flag
  nx?: boolean;
  // Issue #399 — `frontmcp dev` watch-aware stdio bridge
  stdio?: boolean;
  serve?: boolean;
  logFile?: string;
  bufferSize?: number;
  reloadDeadlineMs?: number;
  /** `frontmcp dev --events-file`: where the dev events go (default `.frontmcp/dev-events.jsonl`). */
  eventsFile?: string;
  /** `frontmcp dev --no-events`: write no dev events. */
  noEvents?: boolean;
  /** `frontmcp dev --tunnel [provider]`: a public URL for the dev server (`true` for the default provider). */
  tunnel?: string | boolean;
  /** `frontmcp dev --tunnel-domain`: the reserved domain the tunnel serves on. */
  tunnelDomain?: string;
  // Issue #400 — top-level config flag (forwarded from program.opts().config)
  config?: string;
  /** Internal: directory holding the resolved `frontmcp.config.*` (set by `build`). */
  configDir?: string;
  // Issue #400 — eject-mcp-config flags
  out?: string;
  dryRun?: boolean;
  // Issue #400 — skills install / export defaults via config
  provider?: 'claude' | 'codex';
  bundle?: 'recommended' | 'minimal' | 'full' | 'none';
  exportTarget?: 'cursor' | 'windsurf' | 'copilot';
}
