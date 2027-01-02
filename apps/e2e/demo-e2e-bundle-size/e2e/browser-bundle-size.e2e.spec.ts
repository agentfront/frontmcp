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
  // Then -14,425 and -14,429: the MCP SDK v2 (#1475), whose browser build validates with @cfworker/json-schema, so
  // Ajv and fast-uri leave the bundle
  // Then +4,015 and +4,013: the error contract (#1704): outcome and publicData() per class, toMcpAnswer, ToolError
  // Then +219 and +219: every method answered through the error contract (#1704)
  // Then +1,696 and +1,699: the tools/call gate (#1704): a hidden or unknown tool is -32602, a tool-only task -32021
  // Then -1,638 and -1,638: errors the user must act on (#1704): URL elicitation, one camelCase _meta, old schemas removed
  // Then +1,276 and +1,276: CalledToolError for a failed this.callTool() (#1704)
  // Then +1,575 and +1,577: HTTP refusals as JSON-RPC envelopes from the error contract (#1704)
  // Then +60 and +60: the review fixes (#1704): a call from an older list that showed the tool, handled() stays terminal
  // Then +2,683 and +2,681: the second review round (#1704): direct calls pass the tools/call gate, URL elicitation
  // only where the server enables it and the method can ask, telemetry without connect links
  // Then +302 and +302: the third review round (#1704): the lists each session was given, a direct call's own request
  // Then +2,980 and +2,979: server providers built once per server, perEndpoint and their startup errors (#1706)
  // Then +3,146 and +3,144: an app's list hooks run on its own app's slice (#1706)
  // Then -1,431 and -1,434: servingMode 'hybrid' served as 'static' (#1706)
  // Then +318 and +319: namespaced names joined through NAMESPACED_NAME_SEPARATOR, and the 128-character check (#1706)
  // Then -61 and -62: owner-prefixed names are owner.name, through one helper (#1706)
  // Then -2,259 and -2,255: the 1.15 future flags are the 2.0 behaviour, their 1.x paths and warnings removed
  // Then +7 and +7: the 1.15.2 opt-ins are the 2.0 defaults
  // Then +139 and +136: one port precedence for the server and the CLI
  // Then +5,250 and +5,247: any Standard Schema or JSON Schema as a tool's input and output (#1627)
  // Then +451 and +449: the same schemas on jobs, agents and workflows (#1627)
  // Then +1,011 and +1,023: the Standard Schema entries on the dotted names of #1706, measured together
  // Then +800 and +800: a production server that serves HTTP sets auth explicitly (#1633)
  // Then +350 and +349: a production server gets a server-wide rate and concurrency limit per caller (#1633)
  // Then +2,437 and +2,437: a production server lists the state it keeps in memory at startup (#1624)
  // Then +437 and +436: this.fetch applies fetch.egress, loaded on its first request (#1645)
  // Then +52 and +52: a provider without origins sends its credential nowhere through this.fetch (#1693)
  // Then +1 and +1: the secure defaults of #1633, #1624, #1645 and #1693 on the joined stack, measured together
  // Then +892 and +892: the 2.0 host (#1582), with the warning for a removed or unknown future flag
  // Then -55 and -47: schemas the SDK and @frontmcp/guard define at load are built on first use (#1623)
  // Then -955 and -955: the 2.0 host, optional peers and lazy schemas on the joined stack, measured together
  // Then +409 and +407: the redis option's Upstash provider in place of Vercel KV, and the refusal naming BC2-052
  // Then +601 and +602: storage configs and the skills cache refuse Vercel KV (BC2-052), KV_REST_API_* not read
  // Then -33 and -33: refusal messages no longer list Vercel KV
  // Then +1 and 0: the Vercel KV removal on the joined stack, measured together
  // Then +322 and +321: in-process clients get the HTTP authInfo, and isError results from DirectMcpServer.callTool() (#1705)
  // Then +509 and +508: connect links bound to the signed-in browser, with an optional confirmation code (#1694)
  // Then +43 and +43: global authProviders get no caller identity and refuse a caller's refresh (#1692)
  // Then +329 and +329: VAULT_SECRET_REQUIRED, the remedy of a vault on a shared store without VAULT_SECRET (BC2-025)
  // Then +2,210 and +2,214: credential values resolved in a request are redacted from the tool's answer (BC2-072)
  // Then +275 and +275: credential use events, and the opt-in authProvidersVault.audit log (#1672)
  // Then +1,869 and +1,869: onRevoke, and the vault's per-caller index of credentials on stores with sets (#1674)
  // Then +53 and +53: authProvidersVault.onStoreError (#1676)
  // Then +535 and +527: several connections per user and provider, and a tool's authProviders connection (#1678)
  // Then +11 and +19: the credentials work of #1705 and #1672-#1694 on the joined stack, measured together
  // Then -1,577 and -1,578: the final Skills extension, the cache defaults and the removals (#1647, #1643, #1644)
  // Then +447 and +445: a stdio caller's identity from auth.stdio (#1625)
  // Then +331 and +333: ID-JAG identity assertions at the token endpoint (#1614)
  // Then +329 and +327: DPoP-bound access tokens (#1614)
  // Then -1 and +0: the auth chain on the joined stack, measured together (#1625, #1614)
  // Then +851 and +851: rate limits, tasks and stores take the Cloudflare D1 and Durable Object stores (#1632)
  // Then +591 and +589: flows registered from @FrontMcp({ flows }) and @App({ flows }) (#1707)
  // Then +30 and +30: an agent's tools reach the tools its model may call (#1707)
  // Then +278 and +278: skillsConfig.embeddings, skill search by embeddings (#1707)
  // Then +135 and +135: remote mode's dcr policy and its per-IP registration limit (#1707)
  // Then +1,458 and +1,458: the built-in request, session, tool call and auth counters (#1707)
  // Then +5,189 and +5,190: idempotency keys, file-based registration and their follow-ups (#1638, #1639)
  // Then +943 and +949: configs and app metadata parsed with the schemas of the keys they set (#948)
  // Then +766 and +769: tool metadata parsed with the schemas of the keys it sets (#948)
  // Then +172 and +172: z.instanceof(Object) passes a stand-in without building it (#948)
  // Then +8 and +8: .loose() is a deferred chain method of lazy-zod (#948)
  // Then +772 and +778: configs parse http and transport options by the keys they set (#948)
  // Then +204 and +205: the well-known discovery flows load with their first request (#948)
  // Then +394 and +388: stand-ins keep fewer fields and parse without zod's JIT, and leftovers leave startup (#948)
  // Then +9,159 and +9,163: the review fixes of the 2.0 stack (name collisions, async output checks, flow owners)
  // Then +325 and +321: the review follow-ups (consent bound to the registered app, agent authorities on one parse)
  // Then +142 and +141: the #1773 review fixes (quoted Content-Type parameters, the landing page under throttle.global)
  // Then +3,390 and +3,392: the #1783, #1803, #1823 and #1839 review fixes (ID-JAG endpoint checks, idempotent replays)
  // Then +771 and +776: the last #1839 review fixes (name groups, refused structuredContent, global providers in app flows)
  // Then +611 and +611: the #1839 re-review fixes (connect links with a code where no browser binds them, idempotent UI replays)
  // Then +1,087 and +1,087: the 2.0 review alignment (idempotent refusals kept, in-place output edits parsed again)
  // Then -472 and -470: the #1851 review fixes (an idempotent key settled from the answer finalize sends)
  // Then +1,702 and +1,702: the #1851 re-review fixes (idempotent input checkpoints, whole refusals replayed)
  // Then +92 and +92: the #1851 completion and checkpoint fixes (a kept completion, a refusal for an unstored result)
  // Then +292 and +292: global providers built one at a time, each after those it depends on (#1846)
  // Then +7 and +7: the #1846 and #1850 review fixes (the last definition of a token, an owed cleanup swapped atomically)
  // Then +264 and +264: CORS preflights answered by the http:request flow (#1842)
  // Then +42 and +42: fetch.egress.strict (#1843)
  // Then +302 and +302: the confirmation code shown by form elicitation to a client without URL elicitation (#1849)
  // Then +258 and +259: TypeBox schemas recognised and listed without their markers (#1841)
  // Then +1 and 0: the TypeBox schemas on the joined stack, measured together
  // Then +828 and +828: a prompt's argsSchema, listed as its arguments and parsed asynchronously (#1841)
  // Then +935 and +935: a resource template's paramsSchema, checked against its variables and parsed per read (#1841)
  // Then +45 and +45: elicitation forms of any schema library, their checks loaded with the first question (#1841)
  // Then +4,913 and +4,905: the MCP files extension (#1833): the files option, the resolveFiles stage, upload_required answers
  // Then -2 and -4: the MCP files extension on the joined stack, measured together
  // Then +130 and +130: an accepted answer with no content to a form with no fields (#1849)
  // Then +1,191 and +1,194: @noble/hashes and @noble/ciphers 2.2 to 2.4 (+1,001 and +174 of it)
  // Then +1,145 and +1,145: providers told when a session ends (onSessionEnd), and an ended anonymous id given a new session
  // Then +1,063 and +1,064: the dev machine id file read and written only when it is the user's own
  // Then +2,423 and +2,419: resources in publicAccess, checked on read, subscribe, completion and the listings
  // Then +211 and +211: auth.reopenEndedSessions refused by name (BC2-157), and one vault secret lookup
  // Then -4 and -4: this.elicit() asks inside the request turn, and only the in-memory wait steps aside (#1869)
  // Then -313 and -313: the browser build loads @frontmcp/observability only from registerOptionalModule() (#1944)
  // Then +1,450 and +1,450: idempotent takeover of a stopped server's call, output snapshots, input counts, job hand-off (#1942)
  // Then +1,366 and +1,365: a publicAccess bare name matches an entry only when one app has it, counted over every
  // app's tools, prompts and resources with remote apps loaded first, and one startup warning per shared bare name
  // Then +626 and +626: a bare publicAccess name in the namespace of a remote app that did not load counts as shared,
  // and entries are told apart by owner, so a full name two owners share matches neither
  // Then -28 and -28: entries counted one by one, not by owner
  // Then +84 and +84: start() loads the server-address check when a listener starts, so the bundle leaves it out
  // Then +394 and +394: setIfAbsent on the memory store and namespaced storage, which Remember's reindex uses
  // Then +16,133 and +16,131: the MCP SDK 2.5.0, whose server imports @opentelemetry/api (+26,107) for its opt-in
  // openTelemetry option, less the SDK code its own tree shaking now drops (-10,391)
  // Then -132 and -132: the deprecated aliases removed in 2.0 (hideFromDiscovery, platform, SESSION and REQUEST scopes)
  // Then +342 and +345: a provider scope other than GLOBAL or CONTEXT refused on every registration path (BC2-180)
  // Then +9,184 and +9,187: @noble/hashes and @noble/ciphers 2.4 to 2.5, whose hot loops are unrolled
  // Then +2 and +3: the two changes above measured together, as CI builds them
  // Then +48 and +50: completion/complete looks prompts up as prompts/get does and answers a refused reference at once
  // Then +244 and +244: an ID-JAG names only a tenant its issuer lists, and issuers sharing a tenant are refused
  // Then +3,184 and +3,165: auth.assertionGrants, its startup checks, and the token endpoint's header check (#2007)
  // Then +27 and +27: public, static and transparent mode refuse auth.idJag by name
  // Then +8,190 and +8,196: the 'wag' entry schema and its startup checks in the auth options (#2008)
  // Then +2,137 and +2,130: the workload principal, the wag redemption options and the grantEntry partition (#2009)
  // Then +485 and +485: the remoteAuth mode 'wag' option check and the remote error fields of RemoteAuthError (#2011)
  // Then +660 and +661: the auth.assertionGrants.registry options schema (#2010)
  // Then +54 and +54: registry.previousSecrets in the auth.assertionGrants.registry options schema (#2010)
  // Then +249 and +249: the WAG entry check of subscriptions, job runs and task continuations (#2013)
  // Then +322 and +322: remembered approvals and per-caller state name a user of another issuer by issuer and subject
  // Then +898 and +912: the token names the issuer of a user from another issuer (sub_id) and grants record who named it
  // Then +29 and +28: the sub_id claim name in a module of its own, and principalScopeIdentity takes the caller's subject
  // Then +285 and +285: rate-limit and concurrency partitions name a user of another issuer by issuer and subject
  // Then +959 and +959: a client IP read in one spelling per address (normalizeIp, #1975)
  // Then +3,900 and +3,911: tasks/update through the tasks:update flow, with its WAG entry check (#2023)
  // Then +40 and +40: the events.subscriptions.setupLeaseMs setting and its default
  // Then +652 and +652: forwarded headers taken only when they are a scheme and a host, and the request Host checks
  // Then +3,962 and +3,947: one transport per stateless request, sign-in checks and warnings, requireSignIn
  // Then +344 and +344: the event publish endpoint's tenant check, required metrics auth and one upstream session per caller
  // Then +231 and +233: a two-way channel message sent to each session by its id, the landing page counted per client IP
  // Then +838 and +836: production by default, the sign-in, tenant and incremental-grant defaults and the ticket's client
  // Then +510 and +510: the priority of an event's webhook deliveries and the slots reserved for high priority (#2128)
  // Then +98 and +94: the warning about an unused top-level sqlite counts the signed requests kept in it
  // Then +1,545 and +1,545: a request's async context captured and left, and requests made for a caller or for no one,
  // with 1,024 bytes to spare for the changes that use them
  // Then +1,736 and +1,736: the confirmation code of a connect page shown for `this.credentials` too, and an answer
  // without a link that says why (BC2-228)
  // Then +369 and +369: a token names when its grant started, and an "authorize this app" ticket carries it (BC2-229)
  // Then +1,353 and +1,356: a caller named with the issuer of its sign-in (`signInIssuer`), in rules too, and the tenants
  // another issuer may name (`issuerTenants`) (BC2-240, BC2-241, BC2-243)
  // Then +1,422 and +1,426: a call shows the confirmation code of a refusal its tool threw, with 1,024 bytes to spare
  // Then +3,225 and +3,225: the MCP SDK 2.6.0 (+3,217), which caps the validation issues of a list and hides extensions
  // only 2026-07-28 has from older sessions, and lazy-zod defers clone() (+8)
  // Then +954 and +958: which skill or remote template serves a `skill://` URI, with 1,024 bytes to spare
  // Then +2,923 and +2,921: the log writes an object as JSON does, and the skill documents list the tools of a caller
  // Then +505 and +505: a sign-in keeps the claims of authenticate(), and the key a token is bound to
  // Then +4,372 and +4,368: one rule for the apps a token names, and the registrant of a job
  // Then +679 and +669: the limits a task in a worker process takes its place in
  // Then +826 and +829: limits per caller, checked address lists and the bound of an answer of a remote app
  // Then +3,806 and +3,829: one answer for what a caller is not listed, and answers kept with their questions
  // Then +4,008 and +4,028: each caller's work in a request of its own (live views, event streams, webhook checks and
  // deliveries, nested requests, late calls), and shared work outside every request, with 1,024 bytes to spare
  // Then +1,345 and +1,332: sessions, keys and streams that name their caller and their server, with 1,024 bytes to spare
  // Then +1,678 and +1,677: a tool call that asks the client under keys of its own, with 1,024 bytes to spare
  // Then +2,360 for both: 2,170 bytes for a keyed surface hash, the active skills in the record of a session, and the
  // `tools:filter` flow, and 190 that restore the 1,024 bytes to spare
  // Then +2,727 and +2,724: one list of a class's hooks for legacy and standard decorators
  // Then +702 for both: the hooks of a lazy app held while it loads
  // Then +5,829 and +6,194: one rule for who a caller named in process is, a session for each caller of a page, and the
  // registrations of connections with one session id
  // Then +760 for both: task status and roots questions sent by connection
  // Then +346 for both: roots questions sent on the stream of their call, and their answers over Streamable HTTP
  // Then +245 with the WebMCP plugin: an error reads the same before and after the server is loaded
  // Then +3,266 and +3,264: the options of an id-jag entry with their startup checks, and what a refused call offers
  // Then +4,997 and +5,005: hooks of factories, packages, agents and shared instances, and startup errors for hooks
  // that never run
  // Then +2,415 and +2,409: whether an ID-JAG's person may still get what is pushed, and the options resolveIssuer and
  // resolvePerson
  // Then +22,091 and +22,104: the steps a `pattern` of a schema takes to match a text are counted before it is matched
  // (+21,383 and +21,374), with 1,024 bytes to spare
  // Then +4,421 and +4,407: which references of a schema are followed to count the steps, and the warning about others
  // Then +1,471 and +1,483: more forms of a $ref are followed, and what it takes to read a pattern has a limit
  // Then +1,578 and +1,578: one end for the work on all patterns of a schema, and patterns beside examples left out
  // Then +11,296 and +11,295: large inputs name their first problems only
  // Then +14,374 and +14,377: one order for checking a value with a JSON Schema, an estimate with some room
  // Then +557 and +555: the functions of a schema run as often for a large input as for a small one, 600 bytes of room
  // Then +515 and +516: the static credential of a remote app checked at the start, and the first problems of a large
  // input for schemas of Zod 4.5 and later, with 512 bytes to spare
  // Then +2,520 and +2,506: questions, jobs, idempotent results and events in a Worker's stores, and files in it (+403)
  // Then +625 and +627: used DPoP proofs and uploads in a store all instances read, and the refusal of a script as a job
  // Then +1,500 and +1,500: the conditions a task handed over to another host is written on, with 512 bytes to spare
  // Then +1,000 and +1,000: work on the clock of a host, and messages for a session that is held elsewhere, with 512
  // bytes to spare
  // Then +3,354 and +3,396: shared work that is started again when its request is gone, and the state of a retried run,
  // with 512 bytes to spare
  // Then +288 and +297: logs and errors that name an address by its host, with 512 bytes to spare
  // Then +1,400 and +1,400: changes that streams in other places hear of, with 512 bytes to spare
  // Then +2,086 and +2,111: a server or a request without sessions, which needs no session secret, with 512 bytes to spare
  // Then +333 and +361: what #2363, #2369, #2371 and #2373 brought, so that 512 bytes are to spare again
  // Then +1,216 and +1,216: widgets that follow the MCP Apps standard by default, with 512 bytes to spare
  // Then +332 and +332: every name a widget is read by, #2395 and #2399, with 512 bytes to spare
  // Then +184 and +184: pages of tools that share a name
  // Then +1,560 and +1,561: background tasks that finish or say why, with 512 bytes to spare
  // Then +600 and +600: a widget page belongs to the tool that clients can call, with 512 bytes to spare
  // Then +8,025 and +8,025: the repairs for 2.0.0-rc.4 (state per server name, limits on what the server reads,
  // approvals per call, remote tools, sessions, jobs and widgets), with 512 bytes to spare
  // Then +605 and +606: #2364, #2356, and MCP Events over HTTP with a position for each event, with 512 bytes to spare
  // Then +2,447 and +2,443: tasks of remote apps, the entries of skills and the pages of remote apps, with 512 bytes to
  // spare
  // Then +8,171 and +8,174: people signed in at remote apps through their identity provider, and machine clients whose
  // work ends with them, with 512 bytes to spare
  // Then +661 and +661: secrets on edge runtimes, and the length of the key for requestState, with 512 bytes to spare
  // Then +903 and +905: headers compared for a tool that only its call finds, and tokens for remote apps that end with
  // the client session, with 512 bytes to spare
  // Then +726 and +727: the environment variables of Vercel's edge runtime (#2433), with 512 bytes to spare
  // Then +12,146 and +12,171: the operator `empty` and what a rule does with a missing value, the hosts a fetch handler
  // answers, tokens that name their server, and the sessions, skills and limits of #2458, with 512 bytes to spare
  // Then +14,481 and +14,489: credentials found in an answer in each form a text writes them in (+7,770), limits on what
  // idempotent results, streams, client data and lists of remotes take, and more events options, with 512 bytes to spare
  { entry: 'create-tool.ts', label: 'create() + one tool', maxBytes: 1_684_095 },
  { entry: 'create-webmcp-tool.ts', label: 'create() + WebMcpPlugin + one tool', maxBytes: 1_692_012 },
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
// Then +58: Authorization headers parsed without a regex, and the other regexes made linear
// Then -13,664: the MCP SDK v2 (#1475)
// Then +7,742: the error contract (#1704): outcome and publicData() per class, toMcpAnswer, ToolError
// Then +217: every method answered through the error contract (#1704)
// Then +731: the tools/call gate (#1704): a hidden or unknown tool is -32602, a tool-only task -32021
// Then -398: errors the user must act on (#1704): URL elicitation, one camelCase _meta, old schemas removed
// Then +1,333: CalledToolError for a failed this.callTool() (#1704)
// Then +24: HTTP refusals as JSON-RPC envelopes from the error contract (#1704)
// Then +469: the job and workflow tools' error classes (#1704)
// Then +14: the review fixes (#1704): a call from an older list that showed the tool, handled() stays terminal
// Then +411: the second review round (#1704): direct calls pass the tools/call gate, URL elicitation checks
// Then +107: the third review round (#1704): the lists each session was given, a direct call's own request
// Then +800: server providers built once per server, perEndpoint and their startup errors (#1706)
// Then +22: an app's list hooks run on its own app's slice (#1706)
// Then +197: servingMode 'hybrid' served as 'static' (#1706)
// Then +63: namespaced names joined through NAMESPACED_NAME_SEPARATOR, and the 128-character check (#1706)
// Then +37: tool names an LLM provider accepts, mapped back to the server's names (#1706)
// Then -450: the 1.15 future flags are the 2.0 behaviour, their 1.x paths and warnings removed
// Then +7: the 1.15.2 opt-ins are the 2.0 defaults
// Then +774: any Standard Schema or JSON Schema as a tool's input and output (#1627)
// Then +178: the same schemas on jobs, agents and workflows (#1627)
// Then +416: the Standard Schema entries on the dotted names of #1706, measured together
// Then +889: a production server that serves HTTP sets auth explicitly (#1633)
// Then +136: a production server gets a server-wide rate and concurrency limit per caller (#1633)
// Then +288: a production server lists the state it keeps in memory at startup (#1624)
// Then +496: this.fetch applies fetch.egress, loaded on its first request (#1645)
// Then +174: a provider without origins sends its credential nowhere through this.fetch (#1693)
// Then -18: the secure defaults of #1633, #1624, #1645 and #1693 on the joined stack, measured together
// Then +158: MissingPackageError, the error a missing optional peer raises (#1646)
// Then +10: the 2.0 host, optional peers and lazy schemas on the joined stack, measured together
// Then +458: the redis option's Upstash provider in place of Vercel KV, and the refusal naming BC2-052
// Then +387: storage configs and the skills cache refuse Vercel KV (BC2-052), KV_REST_API_* not read
// Then -33: refusal messages no longer list Vercel KV
// Then +6: the Vercel KV removal on the joined stack, measured together
// Then +292: connect links bound to the signed-in browser, with an optional confirmation code (#1694)
// Then +825: VaultSecretRequiredError and its VAULT_SECRET_REQUIRED remedy (BC2-025)
// Then +493: credential factory, refresh and source errors logged without their message (#1675)
// Then +1,812: onRevoke, and the vault's per-caller index of credentials on stores with sets (#1674)
// Then +491: CredentialStoreUnavailableError and authProvidersVault.onStoreError (#1676)
// Then +719: several connections per user and provider, and a tool's authProviders connection (#1678)
// Then -23: the credentials work of #1705 and #1672-#1694 on the joined stack, measured together
// Then -221: the final Skills extension, the cache defaults and the removals (#1647, #1643, #1644)
// Then +320: a stdio caller's identity from auth.stdio (#1625)
// Then +329: ID-JAG identity assertions at the token endpoint (#1614)
// Then +312: DPoP-bound access tokens (#1614)
// Then -5: the auth chain on the joined stack, measured together (#1625, #1614)
// Then +644: rate limits, tasks and stores take the Cloudflare D1 and Durable Object stores (#1632)
// Then +569: flows registered from @FrontMcp({ flows }) and @App({ flows }) (#1707)
// Then +30: an agent's tools reach the tools its model may call (#1707)
// Then +134: remote mode's dcr policy and its per-IP registration limit (#1707)
// Then +14: the built-in request, session, tool call and auth counters (#1707)
// Then +8,448: idempotency keys, file-based registration and their follow-ups (#1638, #1639)
// Then +262: configs and app metadata parsed with the schemas of the keys they set (#948)
// Then +823: tool metadata parsed with the schemas of the keys it sets (#948)
// Then +159: z.instanceof(Object) passes a stand-in without building it (#948)
// Then +6: .loose() is a deferred chain method of lazy-zod (#948)
// Then +90: configs parse http and transport options by the keys they set (#948)
// Then +61: the well-known discovery flows load with their first request (#948)
// Then +356: stand-ins keep fewer fields and parse without zod's JIT, and leftovers leave startup (#948)
// Then +820: the review fixes of the 2.0 stack (name collisions, async output checks, flow owners)
// Then +101: the #1773 review fixes (quoted Content-Type parameters, the landing page under throttle.global)
// Then +1,790: the #1783, #1803, #1823 and #1839 review fixes (ID-JAG endpoint checks, idempotent replays)
// Then +20: the #1839 re-review fixes (connect links with a code where no browser binds them, idempotent UI replays)
// Then +29: the #1851 review fixes (an idempotent key settled from the answer finalize sends)
// Then +36: CORS preflights answered by the http:request flow (#1842)
// Then +72: a prompt's argsSchema (#1841)
// Then +36: a resource template's paramsSchema (#1841)
// Then +83: elicitation forms of any schema library (#1841)
// Then +1,098: the MCP files extension (#1833): the files option, the resolveFiles stage, upload_required answers
// Then +123: an accepted answer with no content to a form with no fields (#1849)
// Then -54: this.elicit() asks inside the request turn, and only the in-memory wait steps aside (#1869)
const VITE_INITIAL_CHUNK_MAX_BYTES = 834_547;

// What create() never needs: the parser behind @enclave-vm/ast (#885), the MCP client (#886) and server-only code
const NEVER_BUNDLED: Record<string, RegExp> = {
  'JavaScript parser': /(^|\/)node_modules\/(acorn|acorn-walk|astring)\//,
  'MCP client': /(^|\/)node_modules\/@modelcontextprotocol\/client\/|^libs\/protocol\/dist\/esm\/clients?\.mjs$/,
  'single-file utils and auth': /^libs\/(utils|auth)\/dist\/(esm\/index\.mjs|index\.js)$/,
  'CLI task runner':
    /^libs\/sdk\/dist\/browser\/task\/helpers\/cli-task-runner\.mjs$|^libs\/utils\/dist\/browser\/process\/(owned-process|child-process)\.mjs$/,
  'file log transport': /^libs\/sdk\/dist\/browser\/logger\/instances\/instance\.file-logger\.mjs$/,
  'stdio bridge': /^libs\/utils\/dist\/browser\/stdio-bridge\//,
  'storage change feed': /^libs\/utils\/dist\/browser\/storage\/change-feed\.mjs$/,
  'people sign-in': /^libs\/auth\/dist\/browser\/people\//,
  'shared server identity': /^libs\/auth\/dist\/browser\/shared-server\//,
  'auth pages': /^libs\/auth\/dist\/browser\/ui\//,
  'Redis and Upstash auth stores':
    /^libs\/auth\/dist\/browser\/(session\/(redis|upstash)-session\.store|cimd\/cimd-redis\.cache)\.mjs$/,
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
