// The esbuild options of the CommonJS build (build-cjs). Its root takes src/lazy-subsystems.ts for ./subsystems, so a
// CommonJS process sets up jobs, workflows, channels, remote MCP and the ESM loader when it first reads their exports.
const path = require('node:path');

const { coldChunks } = require('./esbuild.cold-chunks');

const ROOT_ENTRY = path.join('libs', 'sdk', 'src', 'index.ts');

const sourcePaths = (...paths) => paths.map((sourcePath) => `libs/sdk/src/${sourcePath}`);

// Subsystems a server may never use, by the source paths each chunk takes (what index.js imports statically stays in it)
const COLD_CHUNKS = {
  events: sourcePaths('event/'),
  jobs: sourcePaths('job/', 'workflow/', 'duty/', 'worker/', 'offload/'),
  channels: sourcePaths('channel/'),
  remote: sourcePaths('remote-mcp/', 'esm-loader/', 'app/'),
  oauth: sourcePaths(
    'auth/flows/oauth.',
    'auth/flows/signin-binding.utils.ts',
    'auth/auth-ui/',
    'auth/vault/',
    'auth/federated-steps.ts',
    'auth/client-display-name.ts',
    'auth/consent-tools.helper.ts',
    'auth/required-providers.utils.ts',
    'auth/wag/wag-log-redaction.ts',
  ),
  // WAG redemption, loaded by a server with a wag entry (#2009)
  wag: sourcePaths('auth/wag/'),
  http: sourcePaths(
    'transport/',
    'server/',
    'scope/flows/',
    'scope/http-scope.helper.ts',
    'http-route/',
    'health/',
    'metrics/',
    'landing-page/',
    'auth/',
    // The transparent-mode WAG notice RemotePrimaryAuth imports, kept out of the wag chunk (#2012)
    'auth/wag/wag-upstream-notice.ts',
    'tool/ui/',
    'mcp-registry/',
    'signed-request/',
    'workflow/trigger/workflow-webhook.',
    'workflow/trigger/workflow-triggers.ts',
    'job/job-run-access.ts',
    'job/job-permission.guard.ts',
  ),
  // What chunks/http.js held that a server on the Streamable HTTP transport in public mode never runs (#948): UI tools,
  // the registry card, the landing page, SSE and IPC transports, event stores and stdio identity
  'http-extras': sourcePaths(
    'tool/ui/',
    'mcp-registry/',
    'landing-page/',
    'transport/stdio-revision-router.ts',
    'transport/event-stores/redis.event-store.ts',
    'transport/event-stores/event-store.factory.ts',
    'transport/adapters/polyfills/',
    'transport/adapters/sse-transport.ts',
    'transport/adapters/base-sse-transport.ts',
    'transport/ipc-server.transport.ts',
    'workflow/trigger/',
    'auth/stdio-identity.ts',
  ),
  'shared-server': sourcePaths('shared/'),
  elicitation: sourcePaths('elicitation/'),
  'direct-client': sourcePaths('direct/'),
  ha: sourcePaths('ha/', 'transport/bus/', 'transport/relay/'),
  'storage-sqlite': ['libs/storage-sqlite/'],
  clients: sourcePaths('event-client/', 'skill-client/'),
  // What `frontmcp build` finds a server's files with, and a Worker registers them with
  'bundled-files': sourcePaths('manifest/bundled-files.ts', 'manifest/server-files.ts'),
  // What only the host of a Cloudflare Worker gives a server
  'worker-host': sourcePaths('clock/server-clock.ts', 'notification/session-messages.ts', 'notification/change-hub.ts'),
  // Runs handed over to a place of their own, which the jobs of a server know of
  'background-runs': sourcePaths(
    'background-run/',
    'task/helpers/durable-object-task-runner.ts',
    'task/helpers/handed-over-tasks.ts',
    'task/runtime/handed-over-task.ts',
  ),
};

const LAZY_AUTH = 'lazy-auth';
// The facade reads the names @frontmcp/auth/schemas has from there, and loads @frontmcp/auth on the first read of any
// other name, which a server without auth or in public mode never makes (#948)
const LAZY_AUTH_FACADE = `import*as auth from "${LAZY_AUTH}:facade";
export*from "${LAZY_AUTH}:names";
const light=()=>require("@frontmcp/auth/schemas");
const loadAuth=()=>Object.setPrototypeOf(auth,require("@frontmcp/auth"));
const owner=(name)=>name in light()?light():loadAuth();
Object.setPrototypeOf(auth,new Proxy({},{get:(_,name)=>owner(name)[name],has:(_,name)=>name in light()||name in loadAuth()}));`;

const lazyAuth = {
  name: LAZY_AUTH,
  setup(build) {
    build.onResolve({ filter: /^@frontmcp\/auth$/ }, (args) =>
      args.namespace === LAZY_AUTH ? { path: args.path, external: true } : { path: 'facade', namespace: LAZY_AUTH },
    );
    build.onResolve({ filter: new RegExp(`^${LAZY_AUTH}:`) }, (args) => ({
      path: args.path.slice(LAZY_AUTH.length + 1),
      namespace: LAZY_AUTH,
    }));
    build.onLoad({ filter: /.*/, namespace: LAZY_AUTH }, (args) => ({
      contents: args.path === 'names' ? 'module.exports={};' : LAZY_AUTH_FACADE,
      loader: 'js',
    }));
  },
};

const lazySubsystems = {
  name: 'lazy-subsystems',
  setup(build) {
    let swapped = false;
    build.onResolve({ filter: /^\.\/subsystems$/ }, (args) => {
      if (!args.importer.endsWith(ROOT_ENTRY)) return undefined;
      swapped = true;
      return { path: path.join(args.resolveDir, 'lazy-subsystems.ts') };
    });
    build.onEnd(() => {
      if (!swapped) throw new Error(`${ROOT_ENTRY} no longer imports ./subsystems for lazy-subsystems to swap`);
    });
  },
};

module.exports = {
  minifyWhitespace: true,
  lineLimit: 200,
  outExtension: { '.js': '.js' },
  external: [
    '#semver',
    '#uipack-render',
    '#protocol-client',
    '@frontmcp/sdk',
    '@frontmcp/utils',
    '@frontmcp/di',
    '@frontmcp/lazy-zod',
    '@frontmcp/uipack',
    '@frontmcp/uipack/*',
    '@frontmcp/auth',
    '@frontmcp/guard',
    '@frontmcp/protocol',
    '@frontmcp/protocol/*',
    '@frontmcp/observability',
    '@frontmcp/host-express',
    '@opentelemetry/api',
    '@opentelemetry/sdk-trace',
    'ioredis',
    'jose',
    'reflect-metadata',
    'zod',
    'express',
    'cors',
    'raw-body',
    'content-type',
    '#import-computed',
  ],
  plugins: [
    lazyAuth,
    lazySubsystems,
    coldChunks({
      entry: ROOT_ENTRY.split(path.sep).join('/'),
      chunks: COLD_CHUNKS,
      analysisPlugins: [lazySubsystems],
      chunkPlugins: [lazyAuth],
    }),
  ],
};
