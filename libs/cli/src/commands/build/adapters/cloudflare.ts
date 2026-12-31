import { createRequire } from 'module';
import * as path from 'path';

import { vercelKvRemovedMessage } from '@frontmcp/utils';

import type { CloudflareDeployment, DeploymentTarget } from '../../../config/frontmcp-config.types';
import type { AdapterBuildContext, AdapterTemplate } from '../types';
import { securityHeadersEnvSetupLines } from '../../../config/security-headers-env';
import { entryPathEnvLine } from './http-entry-path';
import { addCronTrigger, environmentsWithoutCron } from './wrangler-cron-trigger';
import { addCpuLimit } from './wrangler-cpu-limit';
import { addDurableObjectBindings, type DurableObjectClassBinding } from './wrangler-durable-objects';
import { addStorageBindings, type StorageBinding } from './wrangler-storage-bindings';
import {
  mergeWranglerToml,
  readWranglerCompatibilityDate,
  renderWranglerToml,
  type ManagedWranglerFields,
} from './wrangler-toml';

/**
 * `nodejs_compat` gives the Worker the Node API surface the SDK runtime needs
 * (node:*, Buffer, process, streams). Without it the Worker fails to load, so
 * the adapter always emits it.
 */
const REQUIRED_COMPATIBILITY_FLAG = 'nodejs_compat';

/**
 * Mirrors `[vars]` and secrets into `process.env`. Cloudflare enables this by
 * default only for compatibility dates on or after 2025-04-01, and the adapter
 * defaults to an earlier date, so emit it explicitly (#536).
 */
const POPULATE_PROCESS_ENV_FLAG = 'nodejs_compat_populate_process_env';

/** The flag a user sets to deliberately keep `process.env` empty. */
const OPT_OUT_PROCESS_ENV_FLAG = 'nodejs_compat_do_not_populate_process_env';

/**
 * The Upstash client behind `redis: { provider: 'upstash' }` sends
 * `cache: 'no-store'`, which Workers reject before this date (#710).
 */
const UPSTASH_MIN_COMPATIBILITY_DATE = '2024-11-11';

/**
 * Late enough for `nodejs_compat` to turn on `nodejs_compat_v2` (2024-09-23)
 * and for Upstash to run. A wrangler.toml keeps the date it pins.
 */
const DEFAULT_COMPATIBILITY_DATE = UPSTASH_MIN_COMPATIBILITY_DATE;

/** Where the build target is documented; the build prints it once. */
export const CLOUDFLARE_DOCS_URL = 'https://frontmcp.dev/reference/deployment/cloudflare-workers';

const DEFAULT_WORKER_NAME = 'frontmcp-worker';

const DEFAULT_WORKER_MAIN = 'dist/cloudflare/index.js';

const EDGE_PACKAGE = '@frontmcp/edge';

const DEFAULT_SESSION_BINDING = 'FRONTMCP_SESSIONS';

const DEFAULT_SESSION_CLASS = 'FrontMcpSession';

const DEFAULT_AUTH_STORE_BINDING = 'FRONTMCP_AUTH_STORE';

const DEFAULT_AUTH_STORE_CLASS = 'FrontMcpAuthStore';

const DEFAULT_RUNS_BINDING = 'FRONTMCP_RUNS';

const DEFAULT_RUNS_CLASS = 'FrontMcpRun';
/** The Durable Object binding `createDecoratedWorker()` reaches the streams of other places over by default. */
const DEFAULT_HUB_BINDING = 'FRONTMCP_HUB';
/** The name the entry exports the class of `notifications` under by default. */
const DEFAULT_HUB_CLASS = 'FrontMcpHub';

const DEFAULT_STORE_BINDING = 'FRONTMCP_STORE';

const DEFAULT_STORE_CLASS = 'FrontMcpStore';

const DEFAULT_KV_BINDING = 'FRONTMCP_KV';

const DEFAULT_D1_BINDING = 'FRONTMCP_DB';

const DEFAULT_D1_DATABASE_NAME = 'frontmcp';

const DEFAULT_CLOCK_CRON = '* * * * *';

const SHARED_TASK_STORES =
  "`tasks.storage: { type: 'cloudflare-d1' }` or `{ type: 'cloudflare-durable-object' }`, with its binding in " +
  'deployments[].storage';

/** The sessions Durable Object of a deployment that turns `sessions` on. */
function sessionsDurableObject(deployment?: DeploymentTarget): DurableObjectClassBinding | undefined {
  const sessions = (deployment as CloudflareDeployment | undefined)?.sessions;
  if (!sessions) return undefined;
  return {
    binding: sessions.binding ?? DEFAULT_SESSION_BINDING,
    className: sessions.className ?? DEFAULT_SESSION_CLASS,
  };
}

/** The auth store Durable Object of a deployment that turns `authStore` on. */
function authStoreDurableObject(deployment?: DeploymentTarget): DurableObjectClassBinding | undefined {
  const authStore = (deployment as CloudflareDeployment | undefined)?.authStore;
  if (!authStore) return undefined;
  return {
    binding: authStore.binding ?? DEFAULT_AUTH_STORE_BINDING,
    className: authStore.className ?? DEFAULT_AUTH_STORE_CLASS,
  };
}

/** The Durable Object class of the background runs of a deployment that turns `runs` on. */
function runsDurableObject(deployment?: DeploymentTarget): DurableObjectClassBinding | undefined {
  const runs = (deployment as CloudflareDeployment | undefined)?.runs;
  if (!runs) return undefined;
  return { binding: runs.binding ?? DEFAULT_RUNS_BINDING, className: runs.className ?? DEFAULT_RUNS_CLASS };
}

/** The Durable Object class that tells open streams what happens elsewhere, for a deployment with `notifications`. */
function hubDurableObject(deployment?: DeploymentTarget): DurableObjectClassBinding | undefined {
  const notifications = (deployment as CloudflareDeployment | undefined)?.notifications;
  if (!notifications) return undefined;
  return {
    binding: notifications.binding ?? DEFAULT_HUB_BINDING,
    className: notifications.className ?? DEFAULT_HUB_CLASS,
  };
}

/** The store Durable Object of a deployment whose `storage` names one. */
function storeDurableObject(deployment?: DeploymentTarget): DurableObjectClassBinding | undefined {
  const durableObject = (deployment as CloudflareDeployment | undefined)?.storage?.durableObject;
  if (!durableObject) return undefined;
  return {
    binding: durableObject.binding ?? DEFAULT_STORE_BINDING,
    className: durableObject.className ?? DEFAULT_STORE_CLASS,
  };
}

/** The Durable Object classes that the Worker exports, each with the option that asks for it. */
function durableObjectsOf(deployment?: DeploymentTarget): Array<DurableObjectClassBinding & { option: string }> {
  const durableObjects = {
    sessions: sessionsDurableObject(deployment),
    authStore: authStoreDurableObject(deployment),
    runs: runsDurableObject(deployment),
    notifications: hubDurableObject(deployment),
    'storage.durableObject': storeDurableObject(deployment),
  };
  return Object.entries(durableObjects).flatMap(([option, durableObject]) =>
    durableObject ? [{ option: `deployments[].${option}`, ...durableObject }] : [],
  );
}

/** Each name that more than one option gives, with those options. */
function sharedNamesOf(named: Array<{ option: string; name: string }>): Array<{ name: string; options: string }> {
  return [...new Set(named.map(({ name }) => name))].flatMap((name) => {
    const options = named.filter((other) => other.name === name).map(({ option }) => option);
    return options.length > 1 ? [{ name, options: options.join(' and ') }] : [];
  });
}

/** The KV namespace and D1 database bindings of a deployment's `storage`. */
function storageBindingsOf(deployment?: DeploymentTarget): StorageBinding[] {
  const storage = (deployment as CloudflareDeployment | undefined)?.storage;
  const bindings: StorageBinding[] = [];
  if (storage?.kv) {
    bindings.push({
      section: 'kv_namespaces',
      binding: storage.kv.binding ?? DEFAULT_KV_BINDING,
      fields: [['id', storage.kv.id]],
    });
  }
  if (storage?.d1) {
    bindings.push({
      section: 'd1_databases',
      binding: storage.d1.binding ?? DEFAULT_D1_BINDING,
      fields: [
        ['database_name', storage.d1.databaseName ?? DEFAULT_D1_DATABASE_NAME],
        ['database_id', storage.d1.databaseId],
      ],
    });
  }
  return bindings;
}

function clockOf(deployment?: DeploymentTarget): CloudflareDeployment['clock'] {
  return (deployment as CloudflareDeployment | undefined)?.clock;
}

/** The expression of the Cron Trigger that calls the clock of the deployment. */
function clockCronOf(deployment?: DeploymentTarget): string | undefined {
  const clock = clockOf(deployment);
  return clock && (clock.cron ?? DEFAULT_CLOCK_CRON);
}

/** `content` with the Durable Object, KV namespace and D1 database bindings, and the Cron Trigger the deployment needs. */
function withWorkerBindings(content: string, deployment?: DeploymentTarget): string {
  const withBindings = addStorageBindings(
    addDurableObjectBindings(content, durableObjectsOf(deployment)),
    storageBindingsOf(deployment),
  );
  const withCronTrigger = addCronTrigger(withBindings, clockCronOf(deployment));
  return addCpuLimit(withCronTrigger, (deployment as CloudflareDeployment | undefined)?.runs?.cpuMs);
}

/** Whether the deployment uses `@frontmcp/edge`: sessions, the auth store, background runs, the clock, or Cloudflare stores. */
function usesEdge(deployment?: DeploymentTarget): boolean {
  const hasBindings = durableObjectsOf(deployment).length > 0 || storageBindingsOf(deployment).length > 0;
  return hasBindings || clockOf(deployment) !== undefined;
}

function isEdgeInstalled(cwd: string): boolean {
  try {
    createRequire(path.join(cwd, 'package.json')).resolve(`${EDGE_PACKAGE}/package.json`);
    return true;
  } catch {
    return false;
  }
}

function resolveWorkerMain(cwd: string, outDir?: string): string {
  if (!outDir) return DEFAULT_WORKER_MAIN;
  return path.relative(cwd, path.join(outDir, 'index.js')).split(path.sep).join('/');
}

/**
 * Resolve the final flag list.
 *
 * `wrangler deploy` rejects a config carrying both the populate and the opt-out
 * flag, so the opt-out always wins — including when the user lists both
 * themselves, which the earlier "don't auto-add" guard did not cover.
 */
export function resolveCompatibilityFlags(declared: readonly string[]): string[] {
  const optedOut = declared.includes(OPT_OUT_PROCESS_ENV_FLAG);
  const flags = [REQUIRED_COMPATIBILITY_FLAG, ...declared];
  if (!optedOut) flags.push(POPULATE_PROCESS_ENV_FLAG);
  const deduped = Array.from(new Set(flags));
  return optedOut ? deduped.filter((flag) => flag !== POPULATE_PROCESS_ENV_FLAG) : deduped;
}

function resolveManagedFields(main: string, deployment?: CloudflareDeployment): ManagedWranglerFields {
  const wrangler = deployment?.wrangler ?? {};

  return {
    name: wrangler.name ?? DEFAULT_WORKER_NAME,
    main,
    compatibilityDate: wrangler.compatibilityDate ?? DEFAULT_COMPATIBILITY_DATE,
    compatibilityFlags: resolveCompatibilityFlags(wrangler.compatibilityFlags ?? []),
  };
}

/** The import of the module that hands the SDK the server's widget and skill files, before the server is imported. */
function bundledFilesImport(context?: AdapterBuildContext): string {
  return context?.bundledFilesModule ? `import './${context.bundledFilesModule}';\n` : '';
}

/**
 * Cloudflare Workers adapter - edge deployment on Cloudflare.
 * Compiles to an ES Module Worker that routes the native Web `Request` into the
 * SDK's web-fetch handler (`getServerlessHandlerAsync` in worker mode) — no
 * Express, no Node `req`/`res` shim.
 *
 * It writes Durable Object bindings and a migration for `deployments[].sessions`,
 * `deployments[].authStore` (#1620), `deployments[].runs` and `deployments[].storage.durableObject`, and
 * the KV namespace and D1 database bindings of `deployments[].storage` (#1632). It
 * writes no R2 bindings or `[triggers] crons`, and since #535 it never deletes
 * bindings you add by hand.
 * Workers needing the managed auto-update Cron (`scheduled`) should use
 * `@frontmcp/edge` `createEdgeMcp`.
 * See https://frontmcp.dev/reference/deployment/cloudflare-workers.
 *
 * @see https://developers.cloudflare.com/workers/
 */
export const cloudflareAdapter: AdapterTemplate = {
  // ES Module format — modern Cloudflare Workers (and `nodejs_compat`) require
  // the Module Worker shape (`export default { fetch }`). The legacy CommonJS
  // `module.exports` is interpreted as a Service Worker, where `nodejs_compat`
  // cannot externalize Node builtins and the build fails.
  moduleFormat: 'esnext',

  bundlesServerFiles: true,

  // Emitted as `serverless-setup.js` and imported FIRST by the entry, so the
  // env flags are set before the user module's `@FrontMcp` decorator evaluates
  // (ESM import evaluation is ordered, and the decorator reads these at import
  // time). FRONTMCP_WORKER selects FrontMCP's Web-standard fetch handler.
  //
  // #539 — `transport.http.path` configures the CLI (dev, inspector, generated
  // client URLs) while the server reads `@FrontMcp({ http: { entryPath } })`,
  // which defaults to `/`. Nothing reconciled the two, so a project that only
  // set the documented `transport.http.path` got a worker serving a different
  // path than every other command in the toolchain. Propagating it through
  // FRONTMCP_HTTP_ENTRY_PATH reuses the seam `frontmcp dev` already uses (#446):
  // it supplies the *default*, so an explicit decorator `entryPath` still wins.
  getSetupTemplate: (context?: AdapterBuildContext) => {
    const entryPathLine = entryPathEnvLine(context);
    return `// Auto-generated — sets env before the @FrontMcp decorator runs.
process.env.FRONTMCP_SERVERLESS = '1';
process.env.FRONTMCP_DEPLOYMENT_MODE = 'serverless';
process.env.FRONTMCP_WORKER = '1';
${entryPathLine}${securityHeadersEnvSetupLines(context?.securityHeadersEnv ?? {})}`;
  },

  // #536 — `[vars]` and `wrangler secret put` values arrive as the second
  // argument to `fetch`; they are NOT in `process.env` unless the
  // nodejs_compat_populate_process_env flag applies. Without a bridge every
  // `process.env.MY_API_KEY` read returns undefined in production while working
  // fine under `frontmcp dev`, which loads .env.
  //
  // A worker that set `nodejs_compat_do_not_populate_process_env` asked for the
  // opposite, and the flag only suppresses Cloudflare's own population at module
  // evaluation — bridging anyway would put the secrets it excluded back into
  // `process.env` on the first request, one layer further down where the
  // operator cannot see it. So the opt-out drops the bridge entirely; bindings
  // stay reachable through the `env` argument the handler already forwards.
  getEntryTemplate: (mainModulePath: string, deployment?: DeploymentTarget, context?: AdapterBuildContext) => {
    const declaredFlags = (deployment as CloudflareDeployment | undefined)?.wrangler?.compatibilityFlags ?? [];
    const bridgeEnv = !declaredFlags.includes(OPT_OUT_PROCESS_ENV_FLAG);

    const bridgeDeclaration = bridgeEnv
      ? `let envBridged = false;

// Only string bindings are copied — KV/D1/R2/Durable Object bindings are objects
// and are reachable through the \`env\` argument forwarded below. Existing values
// win, so a value the platform already populated is never clobbered.
function bridgeEnvToProcess(env) {
  if (envBridged || !env) return;
  envBridged = true;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    // Per-key so one rejected assignment cannot skip the remaining bindings.
    try {
      if (process.env[key] === undefined) process.env[key] = value;
    } catch {
      // A runtime that freezes process.env still serves requests; bindings stay
      // reachable through the env argument forwarded below.
    }
  }
}
`
      : `// This worker declares ${OPT_OUT_PROCESS_ENV_FLAG}, so bindings are
// deliberately NOT mirrored into process.env. Read them from the \`env\` argument
// forwarded to the handler below.
`;

    const bridgeCall = bridgeEnv ? '    bridgeEnvToProcess(env);\n' : '';

    // #768 — workerd's require() cannot reach bundled modules, so optional peers
    // the SDK would require() lazily are imported here and handed to it.
    const optionalPeers = context?.optionalPeers ?? [];
    const optionalPeerImports = optionalPeers
      .map((moduleName, index) => `import * as optionalPeer${index} from '${moduleName}';\n`)
      .join('');
    const optionalPeerRegistrations = optionalPeers
      .map((moduleName, index) => `registerOptionalModule('${moduleName}', optionalPeer${index});\n`)
      .join('');
    const sdkImports = optionalPeers.length
      ? 'getServerlessHandlerAsync, registerOptionalModule'
      : 'getServerlessHandlerAsync';

    const sessions = sessionsDurableObject(deployment);
    const authStore = authStoreDurableObject(deployment);
    const runs = runsDurableObject(deployment);
    const hub = hubDurableObject(deployment);
    const store = storeDurableObject(deployment);
    const storageBindings = storageBindingsOf(deployment);
    const clock = clockOf(deployment);
    if (usesEdge(deployment)) {
      const sdkImport = optionalPeers.length ? "import { registerOptionalModule } from '@frontmcp/sdk';\n" : '';
      const workerOptions = [
        sessions && `sessions: { binding: '${sessions.binding}' }`,
        authStore && `authStore: { binding: '${authStore.binding}' }`,
        clock && `clock: ${JSON.stringify(clock)}`,
        runs && `runs: { binding: '${runs.binding}' }`,
        hub && `notifications: { binding: '${hub.binding}' }`,
        bridgeEnv && 'bridgeEnv: bridgeEnvToProcess',
      ].filter(Boolean);
      const description = [
        sessions &&
          `// Sessions are on (deployments[].sessions): each session's requests reach the\n` +
            `// Durable Object bound as ${sessions.binding}, which keeps its server and transport.\n`,
        authStore &&
          `// The auth store is on (deployments[].authStore): local and remote auth keep\n` +
            `// pending sign-ins and refresh tokens in the Durable Object bound as ${authStore.binding}.\n`,
        clock &&
          `// The clock is on (deployments[].clock): the Cron Trigger in wrangler.toml calls scheduled(),\n` +
            `// which does the work that no request starts.\n`,
        runs &&
          `// Background runs are on (deployments[].runs): each one runs in a Durable Object\n` +
            `// of its own, of the class bound as ${runs.binding}.\n`,
        hub &&
          `// Notifications are passed on (deployments[].notifications): the Durable Object bound as\n` +
            `// ${hub.binding} tells open streams what happens in other isolates and objects.\n`,
        (store || storageBindings.length > 0) &&
          `// Cloudflare stores are on (deployments[].storage): the server's cloudflare-kv,\n` +
            `// cloudflare-d1 and cloudflare-durable-object stores read their bindings from env.\n`,
      ]
        .filter(Boolean)
        .join('');
      const classExports = [
        sessions && `export const ${sessions.className} = worker.SessionDurableObject;\n`,
        authStore && `export const ${authStore.className} = worker.AuthStoreDurableObject;\n`,
        runs && `export const ${runs.className} = worker.RunDurableObject;\n`,
        hub && `export const ${hub.className} = worker.HubDurableObject;\n`,
        store && `export const ${store.className} = worker.StorageDurableObject;\n`,
      ]
        .filter(Boolean)
        .join('');
      return `// Auto-generated Cloudflare Workers entry point (ES Module / Module Worker).
// Generated by: frontmcp build --target cloudflare
//
${description}import './serverless-setup.js';
${bundledFilesImport(context)}${optionalPeerImports}import '${mainModulePath}';
${sdkImport}import { createDecoratedWorker } from '${EDGE_PACKAGE}';

${optionalPeerRegistrations}${bridgeDeclaration}
const worker = createDecoratedWorker({ ${workerOptions.join(', ')} });

${classExports}
export default {
  async fetch(request, env, ctx) {
${bridgeCall}    return worker.fetch(request, env, ctx);
  },
${clock ? `  async scheduled(event, env, ctx) {\n${bridgeCall}    await worker.scheduled(event, env, ctx);\n  },\n` : ''}};
`;
    }

    return `// Auto-generated Cloudflare Workers entry point (ES Module / Module Worker).
// Generated by: frontmcp build --target cloudflare
//
// The Worker receives the native Web Request and the SDK routes it straight
// into the MCP WebStandard transport (Request/Response). No Express, no Node
// req/res shim.
import './serverless-setup.js';
${bundledFilesImport(context)}${optionalPeerImports}import '${mainModulePath}';
import { ${sdkImports} } from '@frontmcp/sdk';

${optionalPeerRegistrations}let handlerPromise = null;

${bridgeDeclaration}
export default {
  async fetch(request, env, ctx) {
${bridgeCall}    if (!handlerPromise) {
      handlerPromise = getServerlessHandlerAsync();
    }
    // In worker mode the stored handler is a Web fetch handler:
    // (Request, ctx?, env?) => Promise<Response>. Forwarding ctx and env is what
    // makes ctx.waitUntil and non-string bindings reachable from a tool (#536).
    const handler = await handlerPromise;
    return handler(request, ctx, env);
  },
};
`;
  },

  // #375 — fail the build when the user's @FrontMcp config references
  // Node-only storage providers that can't run on Workers.
  //
  // Round 1 only inspected the runtime-evaluated config object. The reporter's
  // failure case was `sqlite: process.env.REDIS_HOST ? {…} : { sqlite: {…} }` —
  // a ternary that may evaluate to `undefined` at decorator-load time (so the
  // runtime check sees nothing) but still ships the Node-only branch in the
  // bundled worker. Round 2 also inspects `info.keysSeenInSource`, which is
  // collected by walking the @FrontMcp({...}) source expression — that captures
  // the property name regardless of whether its value is a literal, a ternary,
  // or a function call. If `sqlite`/`redis` appear at all, fail loud and tell
  // the user how to gate them at the source level.
  validate: (decoratorConfig, info) => {
    const errors: string[] = [];
    const warnings: string[] = [];

    const sqliteIsLiteral =
      decoratorConfig?.['sqlite'] !== undefined &&
      typeof decoratorConfig['sqlite'] === 'object' &&
      decoratorConfig['sqlite'] !== null;
    const redisIsLiteral =
      decoratorConfig?.['redis'] !== undefined &&
      typeof decoratorConfig['redis'] === 'object' &&
      decoratorConfig['redis'] !== null;
    const sqliteSeen = sqliteIsLiteral || !!info?.keysSeenInSource?.includes('sqlite');
    // `provider: 'upstash'` talks to an HTTP endpoint (fetch), so it runs on
    // Workers; only the TCP clients (ioredis) are incompatible. The evaluated
    // config says which provider it is; when the entry could not be evaluated,
    // a literal `redis: { provider: 'upstash' }` in the source says it too
    // (#680 — that config used to be refused with advice to write itself). A
    // `redis` key whose value cannot be read either way is still rejected.
    const redisProvider = redisIsLiteral
      ? (decoratorConfig?.['redis'] as Record<string, unknown>)['provider']
      : decoratorConfig === undefined
        ? info?.redisProviderInSource
        : undefined;
    const redisIsHttp = redisProvider === 'upstash';
    const redisIsVercelKv = redisProvider === 'vercel-kv';
    const redisSeen =
      !redisIsHttp && !redisIsVercelKv && (redisIsLiteral || !!info?.keysSeenInSource?.includes('redis'));

    if (redisIsVercelKv) {
      errors.push(vercelKvRemovedMessage("redis.provider 'vercel-kv'", "redis: { provider: 'upstash' }"));
    }

    if (sqliteSeen) {
      errors.push(
        'sqlite storage is not supported on --target cloudflare (no fs / native modules on Workers). ' +
          'Even an env-gated `sqlite: process.env.X ? {...} : undefined` still ships the Node-only ' +
          'branch in the worker bundle. Use Cloudflare KV / Durable Objects, or move the sqlite ' +
          'config behind a build-time `define` so the bundler can dead-code-eliminate it.',
      );
    }
    if (redisSeen) {
      errors.push(
        redisIsLiteral || decoratorConfig !== undefined || info?.redisProviderInSource !== undefined
          ? 'ioredis-style `redis` storage is not supported on --target cloudflare (no Node net). ' +
              'Even an env-gated `redis: process.env.X ? {...} : undefined` still ships the Node-only ' +
              "branch in the worker bundle. Use `redis: { provider: 'upstash' }` (HTTP), or move the redis " +
              'config behind a build-time `define` so the bundler can dead-code-eliminate it.'
          : // The entry could not be evaluated, so the build cannot tell which provider `redis` is.
            '`redis` is configured, but the build could not evaluate the entry to see which provider ' +
              "it uses, and the source does not spell it out as `redis: { provider: 'upstash' }`. " +
              'Only the HTTP upstash provider runs on Workers (ioredis needs Node net): write the ' +
              'provider as that literal in @FrontMcp({...}), or fix what keeps the entry from loading.',
      );
    }

    // #538 — background tasks need a distributed store on an edge runtime, and
    // `createTaskStore` throws when one is missing. The throw happens inside
    // per-request scope initialization, so the worker answers 500 to *every*
    // request including /healthz. Tasks now default off on edge (see
    // `Scope.initialize`), which leaves only the explicitly-requested case —
    // catch that here rather than at the first production request.
    const tasks = decoratorConfig?.['tasks'] as Record<string, unknown> | undefined;
    // `tasks.store: false` keeps tasks in memory, whatever store the server or `tasks.storage` names
    const inheritsStore = tasks?.['store'] !== false;
    const taskStorage = (inheritsStore ? tasks?.['storage'] : undefined) as { type?: unknown } | undefined;
    const taskRedis = tasks?.['redis'] ?? (inheritsStore ? decoratorConfig?.['redis'] : undefined);
    const hasSharedTaskStore = Boolean(taskRedis) || (taskStorage !== undefined && taskStorage.type !== 'memory');
    const asksForTasks =
      tasks?.['enabled'] === true || (tasks?.['strict'] === true && tasks['enabled'] !== false && hasSharedTaskStore);
    if (asksForTasks) {
      if (taskStorage?.type === 'cloudflare-kv') {
        errors.push(
          "`tasks.storage: { type: 'cloudflare-kv' }` can't keep tasks: KV is eventually consistent and has no " +
            `compare-and-set. Set ${SHARED_TASK_STORES}.`,
        );
      } else if (!hasSharedTaskStore) {
        errors.push(
          '`tasks: { enabled: true }` has no store that the isolates of a Worker share. ' +
            `Set ${SHARED_TASK_STORES}.`,
        );
      }
      if (!runsDurableObject(info?.deployment)) {
        errors.push(
          '`tasks.enabled: true` or `tasks.strict: true` asks for background tasks, and nothing runs them: a ' +
            'Worker stops after its answer. Add `runs: {}` to the cloudflare entry of `deployments` in ' +
            'frontmcp.config (it needs the secret MCP_SESSION_SECRET), or leave both out to run every tool in its call.',
        );
      }
    }

    if (usesEdge(info?.deployment)) {
      if (!isEdgeInstalled(info?.cwd ?? process.cwd())) {
        errors.push(
          `deployments[].sessions, deployments[].authStore, deployments[].runs, deployments[].clock and deployments[].storage ` +
            `use @frontmcp/edge, but ${EDGE_PACKAGE} is not installed. Install it: npm install ${EDGE_PACKAGE}`,
        );
      }
      const durableObjects = durableObjectsOf(info?.deployment);
      const classNames = durableObjects.map(({ option, className }) => ({ option, name: className }));
      for (const { name, options } of sharedNamesOf(classNames)) {
        errors.push(
          `${options} name one class, "${name}", which the Worker can export only once. Give each its own \`className\`.`,
        );
      }
      const bindings = [
        ...durableObjects.map(({ option, binding }) => ({ option, name: binding })),
        ...storageBindingsOf(info?.deployment).map(({ section, binding }) => ({
          option: section === 'kv_namespaces' ? 'deployments[].storage.kv' : 'deployments[].storage.d1',
          name: binding,
        })),
      ];
      for (const { name, options } of sharedNamesOf(bindings)) {
        errors.push(`${options} name one binding, "${name}", which can stand for only one. Give each its own \`binding\`.`);
      }
      if (info?.existingConfig !== undefined) withWorkerBindings(info.existingConfig, info.deployment);
    }

    const auth = decoratorConfig?.['auth'] as Record<string, unknown> | undefined;
    const authMode = auth?.['mode'];
    const keepsAuthState = authMode === 'local' || authMode === 'remote';
    const sharedTokenStorage = auth?.['tokenStorage'] !== undefined && auth['tokenStorage'] !== 'memory';
    if (keepsAuthState && !authStoreDurableObject(info?.deployment) && !sharedTokenStorage) {
      warnings.push(
        `@FrontMcp auth mode "${authMode}" keeps pending sign-ins, codes and refresh tokens in each isolate's memory, ` +
          'so a sign-in whose steps reach different isolates fails. Set deployments[].authStore: {} in frontmcp.config, ' +
          "or auth.tokenStorage (such as { adapter: new CloudflareDurableObjectStorageAdapter() } from '@frontmcp/edge').",
      );
    }
    if (authStoreDurableObject(info?.deployment) && decoratorConfig && !keepsAuthState) {
      warnings.push(
        `deployments[].authStore keeps the state of local and remote auth, but @FrontMcp auth mode is ` +
          `${authMode === undefined ? 'not set' : `"${authMode}"`}, which keeps none: the auth store stays empty.`,
      );
    }

    if (errors.length) {
      throw new Error(
        `[--target cloudflare] config incompatible with Cloudflare Workers:\n  - ${errors.join('\n  - ')}`,
      );
    }

    if (redisIsHttp) {
      // The build keeps a date wrangler.toml already pins, so that is the one the Worker runs with.
      const compatibilityDate =
        (info?.existingConfig && readWranglerCompatibilityDate(info.existingConfig)) ??
        (info?.deployment as CloudflareDeployment | undefined)?.wrangler?.compatibilityDate ??
        DEFAULT_COMPATIBILITY_DATE;
      if (compatibilityDate < UPSTASH_MIN_COMPATIBILITY_DATE) {
        warnings.push(
          `redis: { provider: 'upstash' } needs compatibility_date ${UPSTASH_MIN_COMPATIBILITY_DATE} or later on Workers ` +
            `(its Upstash client sends cache: 'no-store', which earlier dates reject), but the Worker runs with ` +
            `${compatibilityDate}: every storage call will fail. Raise compatibility_date in wrangler.toml.`,
        );
      }
    }
    return warnings;
  },

  // #374 — always reconcile wrangler.toml with the build output. Skipping when
  // the file already exists left users with a wrangler.toml that pointed at
  // dist/index.js while the build emitted dist/cloudflare/index.js, and
  // wrangler deploy silently failed.
  //
  // #535 — "reconcile" used to mean "overwrite from a four-line template",
  // which renamed the worker and deleted every binding. `mergeConfig` below
  // now rewrites only the managed keys.
  alwaysWriteConfig: true,

  // #374 round-2 — merge `frontmcp.config.deployments[].wrangler.{name,
  // compatibilityDate, compatibilityFlags}` into the rendered TOML so values
  // declared in the user's config actually reach `wrangler deploy`. Defaults
  // preserved when the field is absent or no deployment was matched.
  getConfig: (cwd, deployment, outDir) =>
    withWorkerBindings(
      renderWranglerToml(resolveManagedFields(resolveWorkerMain(cwd, outDir), deployment as CloudflareDeployment)),
      deployment,
    ),

  mergeConfig: (existing, cwd, deployment, outDir) => {
    const merged = mergeWranglerToml(
      existing,
      resolveManagedFields(resolveWorkerMain(cwd, outDir), deployment as CloudflareDeployment),
      resolveCompatibilityFlags,
    );
    const warnings = [...merged.warnings, ...environmentsWithoutCron(existing, clockCronOf(deployment))];
    return { warnings, content: withWorkerBindings(merged.content, deployment) };
  },

  configFileName: 'wrangler.toml',
};
