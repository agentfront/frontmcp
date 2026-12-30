/**
 * The browser bundle of a FrontMCP server that create() builds in a web page (#827): what an app's bundler ships
 * for `create()` + one tool, from the built packages and without the optional peers. A feature the SDK loads on
 * demand must stay out of it until the config asks for it; what utils and auth load on demand stays out too.
 *
 * Needs the packages built: `nx run-many -t build -p sdk plugin-webmcp`.
 */
import { resolve } from 'node:path';

import {
  bundleForBrowser,
  bundleWithVite,
  DEFAULT_CONFIG_MODULES,
  fixtureDir,
  importChain,
  inputSizes,
  leakedFeatures,
  SERVER_MODULES,
  type BrowserBundle,
  type ViteBuild,
} from './helpers/browser-bundle';

const BUDGETS: Array<{ entry: string; label: string; maxBytes: number }> = [
  // +3,221 and +3,216 bytes, the 1.13.2 batch: producer-backed resource keys (#1354, +2,033 / +2,027), the
  // http.userContent option and its warning (#1364, +943 / +944), the client metadata a transparent server publishes
  // (#1360, +166) and the people session store option (#1355, +79). Then +237 and +236: keep-alive comments on every
  // MCP stream (#1484, +151 / +151), the closest declared key at any depth (#1486, -13 / -13) and the review fixes on
  // the stack (+99 / +98). Then +102 and +102: the read-only DirectMcpServer.scope getter (#1492). Then +3,945 and
  // +3,952: the redis option's cluster, cluster-seed-node and client forms and the client check they parse with (#1503),
  // then +665 and +668: the check names the FrontMcpRedisClient methods a client of your own lacks. Then +2,358 and
  // +2,357: the server's enabled map, onError and the surface hash a tools/call sends back (#1352), then +104 and +104:
  // no widget tool name completes for a ui://widget/ resource that is off. Then +1,493 and +1,504: the principal a
  // token speaks for, and the typed auth_time, azp and client_id (#1363), then +437 and +438: a principal's optional
  // fields checked, and the principal told by the subject claimsMapping.userId resolves. Then +30 and +30: the shared
  // server's changes (#1349). Then +282 and +282: detached workflows, workflow cancel and machine-wide admission
  // (#1351). Then +1,549 and +1,544: starting a server on an existing container (#1356). Then +120 and +120: its review
  // fixes, one onReady() per instance and the disposal check at acquisition. Then +9 and +9: one ready pass in build
  // order, and the disposal check after it. Then +152 and +152: the decorator skips its auto-start in a browser, and
  // bootstrap() refuses there. Then +159 and +160: a session end's deadline before its publish, route handler runs,
  // shared onReady() runs and the container's CONTEXT providers (review follow-ups). Then +114 and +114: a host-mounted
  // route answers an error when its guard throws. Then +542 and +542: the task runner's in-process mark and enabled
  // switches on agents and discovery. Then +432 and +433: one caller identity on every transport, with the resolved
  // principal. Then +54 and +54: remote mode asks before it gives an unlisted client a code. Then +218 and +216: bearer
  // routes refuse anonymous callers unless they opt in. Then +17 and +17: people sessions under the server's key
  // prefix. Then +361 and +361: the default user-content sandbox, listen streams that end with their token, and per-
  // request providers of a container. Then +54 and +54: a session ended on every instance. Then +142 and +142: detached
  // run limits and event hook state without signing secrets. Then +2,662 and +2,654: limits on resource subscriptions
  // and materialized template keys. Then +410 and +410: callers keyed by issuer and subject, and key prefixes kept in
  // Redis listings. Then +926 and +929: the JSON content type check and the session limits of the MCP transport. Then
  // +396 and +398: owners of runtime-registered jobs, input rules on parsed arguments and ipFilter on /metrics. Then
  // +414 and +414: a resource read under another spelling of its URI. Then +171 and +170: the review follow-ups of the
  // 1.14 stack. Then +503 and +503: encoded reserved characters kept apart in resource URIs. Then +84 and +84: the mark
  // on FrontMCP's own HTTP handlers, which the node:http host serves without Express (#948). Then -12 and -12: the
  // flow middleware writes its response after its own error handling. Then +699 and +698: the future option, the
  // server's notices, getRequestListener() and FrontMcpInstance.createRequestListener() (#1539). Then +115 and +115:
  // createRequestListener() shuts its server down when the host has no request listener. Then +710 and +709: web-
  // standard http.routes, fetch: (request) => Response, and the Response writer they share with the Node renderer (#1583).
  // Then +214 and +214: the http.landingPage option and the check for a browser opening the MCP URL (#1579)
  // Then +257 and +257: the auth.clientCredentials option and the dcr.clients fields it reads (#1574), checked on the server only.
  // Then +256 and +254: measured once the 1.15 branches were stacked on one another. Then +298 and +294: future.reservedClaims
  // and the notice naming verifier claims that tell a person from a machine (#1574)
  // Then +272 and +272: a fetched Response without the encoding headers fetch decoded, and a failed cancel handled. Then
  // +298 and +297: zstd counted as decoded only where the runtime's fetch() decodes it
  // Then -123 and -160: auth's schemas from @frontmcp/auth/schemas, and createDirect parsing only the options given (#948)
  // Then +269 and +269: the skills extension declared only where skill:// resources are served, with directoryRead, and
  // the call that publishes a runtime skill under a name the Agent Skills rules allow, removing a superseded skill at
  // its path (#1642); the rest of the SEP-2640 code loads on first use
  // Then +600 and +597: the caller's tenant (auth.tenant, #1630) on the auth info, this.auth.user.tenantId, the
  // authorities' user.tenantId, the tenant in per-user keys and partitionBy: 'tenant'; reading it from the token loads
  // with session verification
  // Then +10 and +10: the serverless decorator records its config, which a Worker's session Durable Object builds from
  // (#1620); the session router and the Worker code are in @frontmcp/edge
  // Then +63 and +63: auth.tokenStorage takes { adapter }, a StorageAdapter such as the Worker's auth store (#1620)
  // Then +63 and +63: auth.tokenStorage takes { adapter }, a StorageAdapter such as the Worker's auth store (#1620),
  // then +59 and +59: the adapter's lifecycle and storage methods checked, so a partial one is refused at startup
  // Then +253 and +253: authProvidersVault.storage taken as given, checked when the vault connects it, and the browser's
  // refusal of a Redis or SQLite storage (#1631)
  // Then +385 and +385: on a server with authProvidersVault, the CredentialChanges a plugin listens to, loaded with
  // import() then, and the lifecycle methods of this.authProviders on a server without it (#1631)
  // Then +53 and +53: the storedTtl option of a provider (#1631)
  // Then +288 and +284: a tool's authProviders check answers with the connect page of a provider that declares connect,
  // which the server serves when one does (#1631)
  // Then +29 and +29: the authProvidersVault.source option, checked when the vault starts (#1631)
  // Then +176 and +176: a connect link used once with five tries, and the origins option of an auth provider, whose
  // check loads with the first request that sends a credential to a listed origin (#1631)
  // Then +89 and +89: the browser's check of authProvidersVault.storage skips a vault that is off (#1631)
  // Then +51 and +51: this.fetch() sends a credential through the fetch its destination check answers, and one caller's
  // credential changes run one after another (#1631)
  // Then +10 and +10: LocalStorageAdapter.writesPlaintext, which KeyPersistence reads before it stores key material
  // Then measured at the top of the 1.15.x batch, with every branch stacked: 10 bytes below the budgets summed above
  // Then +236 and +236: a session id accepted only as the server spelled it, and a second DELETE of an ended session refused
  // Then +289 and +289: a DELETE records the end only of its own termination, and only after a certain cleanup
  // Then +111 and +111: the authProvidersVault key ring, so a rotated VAULT_SECRET keeps stored credentials
  // Then +83 and +83: createHandler() and createRequestListener() build their HTTP host with serve: false too, and
  // shut the server down when preparing it fails
  // Then +10,500 and +10,502: the 1.15.2 fixes (error reporting, entry points, hooks, providers,
  // registries, agents, jobs, skills, channels, auth modes, observability, types and packaging), measured together
  // Then +111 and +111: jobs.defaultWorkflowTimeoutMs sets the timeout of every workflow that sets none
  // Then +3,620 and +3,618: zod 4.6.1 -> 4.6.7
  // Then +8,697 and +8,701: fast-uri 3.1.0 -> 3.1.9 and ajv 8.20.0 under the MCP SDK, refreshed for their advisories
  // Then -1,067 and -1,064: one copy each of @noble/ciphers and @noble/hashes (2.2.0)
  // Then +933 and +933: session end listeners, so Remember clears an ended session's memory, and auth.reopenEndedSessions
  // Then +992 and +989: the dev machine-id file checked (lstat, owner, mode) and created with O_EXCL
  // Then +1,205 and +1,200: a publicAccess bare name matches an entry only when one app has it, counted over every
  // app's entries with remote apps loaded first, and one startup warning per bare name more than one app has
  // Then +598 and +598: a bare publicAccess name in the namespace of a remote app that did not load counts as shared,
  // and entries are told apart by owner, so a full name two owners share matches neither
  // Then -28 and -28: entries counted one by one, not by owner
  // Then +150 and +150: start() loads the server-address check when a listener starts, so the bundle leaves it out
  // Then +275 and +276: remembered approvals and per-caller state name a user of another issuer by issuer and subject
  // Then +47 and +47: a pending elicitation fallback names a signed-in caller apart from the owners recorded before
  // Then +372 and +374: the token names the issuer of a user from another issuer (sub_id), and per-caller keys use it
  // Then +293 and +295: grants record who named their user, and local mode names its own users in sub_id
  // Then +4 and +4: CodeCall budgets count the user claimsMapping.userId names
  // Then +283 and +283: rate-limit and concurrency partitions name a user of another issuer by issuer and subject
  // Then +664 and +664: forwarded headers taken only when they are a scheme and a host, and the request Host checks
  // Then +793 and +793: each stateless HTTP request is served on its own
  // Then +1,414 and +1,411: a sign-in finishes at its own app, keeps its claims, and its ticket stays out of the text
  // Then +46 and +46: in-memory caches and stores filled by callers without a token are bounded
  // Then +308 and +307: webhook channels check their sender, and channel-reply needs a subscribed session
  // Then +1,827 and +1,828: startup warnings and opt-ins for sign-in, NODE_ENV, rate limits, tenants and remotes
  // Then +140 and +144: a stateless request keeps its platform, chosen in a flow stage, and the sign-in policy moves into @frontmcp/auth
  // Then +37 and +37: the incrementalAuth.requireSignIn option key
  // Then +512 and +511: the priority of an event's webhook deliveries and the slots reserved for high priority (#2128)
  // Then +123 and +123: the warning about an unused top-level sqlite counts the signed requests kept in it
  // Then +6,538 and +6,560: the work of a caller in a request that names them (live views, event and webhook checks,
  // nested requests, a late callTool()), and shared work outside every request, plus 1,024 bytes of room
  // Then +5,418 and +5,410: one list of a class's hooks for legacy and standard decorators, and before/after options that
  // form a cycle relaxed step by step, with a warning
  // Then +5,113 and +5,473: one rule for who a caller named in process is, a session for each of them, and the
  // registrations of connections with one session id, plus 1,024 bytes of room
  // Then +115 and +115: a list of nested problems that several unions share is counted once
  // Then +559 and +555: @modelcontextprotocol/sdk 1.32.2 -> 1.32.3
  // Then +11,793 and +11,803: large inputs name their first problems only, plus 600 bytes of room
  // Then +600 and +600: a validator for the output schemas of each list of tools a client gets
  // Then +1,041 and +1,041: the functions of a schema run as often for a large input as for a small one
  // Then +1,603 and +1,601: the 1.15.14 fixes, measured together (+1,206 and +1,203), with 600 bytes of room
  // Then +63,500 and +63,500: the second part of the 1.15.14 fixes and its settings, measured together
  { entry: 'create-tool.ts', label: 'create() + one tool', maxBytes: 1_502_875 },
  { entry: 'create-webmcp-tool.ts', label: 'create() + WebMcpPlugin + one tool', maxBytes: 1_510_441 },
];

// +413 bytes, the 1.13.2 batch: producer-backed resource keys (#1354, +241), the client metadata a transparent server
// publishes (#1360, +166) and the people session store option (#1355, +6). Then +3,991: the redis option's cluster,
// cluster-seed-node and client forms (#1503), then +1,008: the client check names a custom client's missing methods.
// Then +2,064: the principal a token speaks for (#1363), then +513: its review fixes. Then +131: a server started on an
// existing container (#1356) and the runtime review fixes. Then +498: one caller identity on every transport, with the
// resolved principal. Then +54: remote mode asks before it gives an unlisted client a code. Then +259: the default
// user-content sandbox, listen streams that end with their token, and per-request providers of a container. Then +383:
// detached run limits and event hook state without signing secrets. Then +198: limits on resource subscriptions and
// materialized template keys. Then +490: the JSON content type check and the session limits of the MCP transport. Then
// +16: owners of runtime-registered jobs, input rules on parsed arguments and ipFilter on /metrics. Then +242: the
// review follow-ups of the 1.14 stack. Then +256: the auth.clientCredentials option and its dcr.clients fields (#1574). Then
// +41: measured once the 1.15 branches were stacked on one another. Then +102: future.reservedClaims and the notice naming
// verifier claims that tell a person from a machine (#1574). Then -41: auth's schemas from @frontmcp/auth/schemas (#948)
// Then +659: the caller's tenant (auth.tenant, #1630). Then +69: sign-in credentials kept for the caller's tenant
// Then +63: auth.tokenStorage takes { adapter }, a StorageAdapter such as the Worker's auth store (#1620)
// Then +63: auth.tokenStorage takes { adapter }, a StorageAdapter such as the Worker's auth store (#1620), then +59:
// the adapter's lifecycle and storage methods checked
// Then +399: authProvidersVault.storage taken as given, and the browser's refusal of a Redis or SQLite storage (#1631)
// Then +229: CredentialChanges on a server with authProvidersVault, and this.authProviders' lifecycle methods (#1631)
// Then +272: a connect link used once with five tries, and the origins option of an auth provider (#1631)
// Then +59: this.fetch() sends a credential through the fetch its destination check answers (#1631)
// Then +236: a session id accepted only as the server spelled it, and a second DELETE of an ended session refused
// Then +304: a DELETE records the end only of its own termination, and only after a certain cleanup
// Then +2,632: the 1.15.2 fixes, measured together
// Then +2,714: zod 4.6.1 -> 4.6.7
// Then +8,362: fast-uri 3.1.9 and ajv 8.20.0 under the MCP SDK
// Then -966: one copy each of @noble/ciphers and @noble/hashes
// Then +932: session end listeners and auth.reopenEndedSessions
// Then +973: the dev machine-id file checked and created with O_EXCL
// Then +207: forwarded headers taken only when they are a scheme and a host
// Then +278: a sign-in finishes at its own app, keeps its claims, and its ticket stays out of the text
// Then +46: in-memory caches and stores filled by callers without a token are bounded
// Then +644: startup warnings and opt-ins for sign-in, NODE_ENV, rate limits, tenants and remotes
// Then +169: a stateless request keeps its platform, chosen in a flow stage, and the sign-in policy moves into @frontmcp/auth
// Then +37: the incrementalAuth.requireSignIn option key
// Then +9,127: the work of a caller in a request that names them, shared work outside every request, and the module
// that names a session's caller, which the chunk shares with the sign-in code, plus 1,024 bytes of room
// Then +4,765: one rule for who a caller named in process is, and a session for each of them, plus 1,024 bytes of room
// Then +164: the choice of no channel that an in-process client takes to its next session, and its roots asked for again
// Then +115: a list of nested problems that several unions share is counted once
// Then +568: @modelcontextprotocol/sdk 1.32.2 -> 1.32.3
// Then +11,585: large inputs name their first problems only, plus 600 bytes of room
// Then +600: a validator for the output schemas of each list of tools a client gets
// Then +846: the functions of a schema run as often for a large input as for a small one
// Then +2,670: the 1.15.14 fixes, measured together (+2,492), with 600 bytes of room
// Then +6,759: the second part of the 1.15.14 fixes and its settings, with 600 bytes of room
const VITE_INITIAL_CHUNK_MAX_BYTES = 852_446;

// What create() never needs: the parser behind @enclave-vm/ast (#885), the MCP client (#886) and server-only code
const NEVER_BUNDLED: Record<string, RegExp> = {
  'JavaScript parser': /(^|\/)node_modules\/(acorn|acorn-walk|astring)\//,
  'MCP client':
    /(^|\/)node_modules\/@modelcontextprotocol\/sdk\/dist\/esm\/client\/|^libs\/protocol\/dist\/esm\/clients?\.mjs$/,
  'single-file utils and auth': /^libs\/(utils|auth)\/dist\/(esm\/index\.mjs|index\.js)$/,
  'CLI task runner':
    /^libs\/sdk\/dist\/browser\/task\/helpers\/cli-task-runner\.mjs$|^libs\/utils\/dist\/browser\/process\/(owned-process|child-process)\.mjs$/,
  'file log transport': /^libs\/sdk\/dist\/browser\/logger\/instances\/instance\.file-logger\.mjs$/,
  'stdio bridge': /^libs\/utils\/dist\/browser\/stdio-bridge\//,
  'storage change feed': /^libs\/utils\/dist\/browser\/storage\/change-feed\.mjs$/,
  'people sign-in': /^libs\/auth\/dist\/browser\/people\//,
  'shared server identity': /^libs\/auth\/dist\/browser\/shared-server\//,
  'auth pages': /^libs\/auth\/dist\/browser\/ui\//,
  'Redis and Vercel KV auth stores':
    /^libs\/auth\/dist\/browser\/(session\/(redis|vercel-kv)-session\.store|cimd\/cimd-redis\.cache)\.mjs$/,
};

const sdkModule = (pattern: string) => new RegExp(`^libs/sdk/dist/browser/(${pattern})`);

const FEATURE_MODULES: Record<string, RegExp> = {
  agents: sdkModule('agent/(agent\\.instance|agent\\.scope|agent-execution-loop|flows/|adapters/)'),
  auth: sdkModule(
    'auth/(flows|instances|auth-ui|cimd|credentials|secure-store)/|auth/primary-auth\\.factory|front-mcp/authorities-engine',
  ),
  'auth providers vault':
    /^libs\/sdk\/dist\/browser\/auth\/vault\/auth-providers\.providers|^libs\/auth\/dist\/browser\/vault\/(auth-providers\.(registry|vault|accessor\.impl)|credential-cache|credential-loaders\/)/,
  channels: sdkModule('channel/(?!channel\\.utils)'),
  'distributed transport': sdkModule('ha/|transport/(bus|relay|event-stores)/'),
  duties: sdkModule('duty/'),
  workers: sdkModule('worker/'),
  elicitation: sdkModule('elicitation/(store|flows)/|elicitation/send-elicitation-result\\.tool'),
  events: sdkModule('event/(?!event\\.utils)'),
  health: sdkModule('health/'),
  'http routes': sdkModule('http-route/'),
  'http transport': sdkModule(
    'scope/(flows/http\\.|http-scope\\.helper)|transport/(flows/|adapters/|transport\\.registry|web-fetch-handler)|server/(custom-routes\\.helper|server\\.instance)',
  ),
  'ipc transport': sdkModule('transport/ipc-server\\.transport'),
  jobs: sdkModule('job/(?!job\\.utils)|workflow/'),
  'mcp registry': sdkModule('mcp-registry/flows/'),
  metrics: sdkModule('metrics/'),
  observability: sdkModule('scope/(observability-scope\\.helper|tracer-provider\\.utils)'),
  'persistent questions': sdkModule('elicitation/questions/(?!question-subject)'),
  'worker offload': sdkModule('offload/(offload-pool|offload-worker\\.source|read-in-worker|worker-resource\\.reader)'),
  'remote and esm entries': sdkModule('remote-mcp/|esm-loader/(?!package-specifier)'),
  'shared local server': sdkModule('shared/'),
  'signed requests': sdkModule('signed-request/'),
  skills:
    /^libs\/sdk\/dist\/browser\/skill\/(providers\/|session\/|hooks\/|sep-2640\/(?!sep-2640\.constants)|flows\/(?!filter-skills\.flow)|skill-md-parser)|(^|\/)node_modules\/(js-yaml|vectoriadb)\//,
  tasks: sdkModule(
    'task/(store/(?!task-backend\\.utils)|flows/|task\\.registry|helpers/(task-runner|cli-task-runner))',
  ),
  'tool ui':
    /^libs\/uipack\/dist\/esm\/(adapters|shell|bridge-runtime)\/|^libs\/sdk\/dist\/browser\/tool\/ui\/(ui-render|ui-resource\.handler|ui-option-warnings|ui-resource-template)\./,
};

function topInputs(bundle: BrowserBundle, count = 15): string {
  return inputSizes(bundle.metafile)
    .slice(0, count)
    .map(([input, bytes]) => `  ${bytes.toLocaleString('en-US').padStart(10)}  ${input}`)
    .join('\n');
}

describe('the browser bundle of create()', () => {
  const bundles = new Map<string, BrowserBundle>();
  let vite: ViteBuild;

  beforeAll(async () => {
    for (const { entry } of BUDGETS) {
      bundles.set(entry, await bundleForBrowser(resolve(fixtureDir, entry), DEFAULT_CONFIG_MODULES));
    }
    vite = await bundleWithVite(resolve(fixtureDir, 'create-tool.ts'));
  });

  it.each(BUDGETS)('keeps $label within its budget', ({ entry, label, maxBytes }) => {
    const bundle = bundles.get(entry) as BrowserBundle;
    process.stdout.write(
      `${label}: ${bundle.bytes.toLocaleString('en-US')} bytes minified, ${bundle.gzipBytes.toLocaleString('en-US')} gzipped (budget ${maxBytes.toLocaleString('en-US')})\n`,
    );
    if (bundle.bytes > maxBytes) {
      throw new Error(
        `${label} is ${bundle.bytes.toLocaleString('en-US')} bytes, over its ${maxBytes.toLocaleString('en-US')} budget. Largest inputs:\n${topInputs(bundle)}`,
      );
    }
  });

  it.each(BUDGETS)('leaves what create() never needs out of $label', ({ entry }) => {
    const bundle = bundles.get(entry) as BrowserBundle;
    const leaks = leakedFeatures(bundle.metafile, NEVER_BUNDLED);
    const leaked = [...leaks.keys()].sort();
    const importChains = Object.fromEntries(
      leaked.map((name) => [name, importChain(bundle.metafile, bundle.entryInput, (leaks.get(name) as string[])[0])]),
    );
    expect({ leaked, importChains }).toEqual({ leaked: [], importChains: {} });
  });

  it('reaches no feature module its config does not use', async () => {
    const bundle = await bundleForBrowser(resolve(fixtureDir, 'create-tool.ts'), SERVER_MODULES);
    const leaks = leakedFeatures(bundle.metafile, FEATURE_MODULES);
    const leaked = [...leaks.keys()].sort();
    const importChains = Object.fromEntries(
      leaked.map((feature) => [
        feature,
        importChain(bundle.metafile, bundle.entryInput, (leaks.get(feature) as string[])[0]),
      ]),
    );
    expect({ leaked, importChains }).toEqual({ leaked: [], importChains: {} });
  });

  it('keeps the initial chunk of a Vite app within its budget', () => {
    const { initialBytes, totalBytes } = vite;
    process.stdout.write(
      `Vite, create() + one tool: initial chunk ${initialBytes.toLocaleString('en-US')} bytes, all chunks ${totalBytes.toLocaleString('en-US')} (budget ${VITE_INITIAL_CHUNK_MAX_BYTES.toLocaleString('en-US')})\n`,
    );
    expect(initialBytes).toBeLessThanOrEqual(VITE_INITIAL_CHUNK_MAX_BYTES);
  });

  it('leaves what create() never needs out of the initial chunk of a Vite app', () => {
    const neverBundled = Object.values(NEVER_BUNDLED);
    expect(vite.initialModules.length).toBeGreaterThan(0);
    expect(vite.initialModules.filter((module) => neverBundled.some((pattern) => pattern.test(module)))).toEqual([]);
  });
});
