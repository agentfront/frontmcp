# Upgrading to FrontMCP 2.0

This guide moves a FrontMCP 1.x project to 2.0. It is written to be handed to a coding agent as it is: copy the page
(on frontmcp.dev, "Copy page" gives this Markdown), or print the copy that matches your CLI with
`npx frontmcp@2 upgrade --guide`. People can follow it the same way.

It has four phases: check the project, bump the packages and let `frontmcp upgrade` apply its automatic fixes, go
through every breaking change, then verify. Each breaking change has the same three parts: **Applies when** (how to
tell whether your project is affected), **Change** and **Verify**. The rationale and every detail of an entry are in
[`BREAKING_CHANGES.v2.md`](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md), linked from the
entry; [`breaking-changes.v2.json`](https://github.com/agentfront/frontmcp/blob/main/breaking-changes.v2.json) holds
the same entries for tools.

## For coding agents

**Goal.** Move this project from FrontMCP 1.x to 2.0. Afterwards it installs, type-checks, builds, passes the tests it
passed before, and serves the same tools, resources and prompts, except where an entry below changes them on purpose.

**Rules.**

1. Work on a new branch (Phase 1). Commit at the end of each phase, so each phase can be reviewed and reverted alone.
2. Record a baseline before you change anything (Phase 1, step 6): install, type-check, tests, build, and the tools,
   resources and prompts the server lists. Keep the outputs to compare with.
3. Change only what this guide says. Don't refactor, rename, reformat or upgrade unrelated dependencies, and don't turn
   on the optional features listed at the end.
4. After each phase, run the checks again (install, type-check, tests). Fix what the phase broke before going on.
5. Never delete, skip or weaken a test to make it pass. A test that asserts 1.x behaviour an entry changes is updated
   to the 2.0 behaviour that entry describes; name the entry in the report.
6. Go through every entry of Phase 3 in order. Run its **Applies when** check. If it doesn't apply, record "not
   applicable" with the check you ran, and go on.
7. Stop and ask the project owner, rather than guess, when an entry applies and the change needs a decision only they
   can make (which `auth` mode production uses, which hosts `this.fetch` may reach, which resources anonymous callers
   may read, secrets such as `VAULT_SECRET`), or when you can't tell whether it applies. Report the entry, what you
   found and the options it gives.
8. Hosts, secrets and limits in the examples are placeholders. Never write a secret into the repository.
9. Some entries change what MCP clients receive. Check the clients and tests in this repository, and list the clients
   you can't check (other teams, published apps) in the report.

**Searches** use ripgrep (`rg`), which skips what git ignores (`node_modules`, build output). Without it, use
`grep -rnE --exclude-dir={node_modules,dist,.git}` with the same pattern. Search the whole repository: source, tests,
scripts, configs and docs.

**Report at the end:**

- The FrontMCP version before and after, and the package manager.
- The automatic fixes `frontmcp upgrade` applied, with their files, and the places it listed for you to change.
- For each entry: **applied** (what changed, in which files), **not applicable** (the check you ran), or **needs a
  decision** (what and why).
- The checks before and after: install, type-check, tests (passed, failed, skipped), build, and the tool, resource and
  prompt lists, with every difference explained by an entry.
- Warnings the 2.0 server still logs at startup.
- Tests you changed, and why.

## Phase 1: Preconditions

**1. Node.js.** `node --version` prints 24 or later. FrontMCP 1.15 and 2.0 both need Node.js 24 (`engines.node`
`>=24.0.0`).

**2. A clean tree and a new branch.**

```bash
git status --porcelain            # prints nothing
git switch -c upgrade/frontmcp-2
```

**3. The package manager.** The lockfile decides it, in the order `frontmcp upgrade` checks: `bun.lockb` (bun),
`pnpm-lock.yaml` (pnpm), `yarn.lock` (yarn), `package-lock.json` (npm); npm without one. Use it for every install
command below. The examples use npm: `pnpm add`, `yarn add` and `bun add` do the same.

**4. The FrontMCP packages and their versions.**

```bash
# Every package.json that names a FrontMCP package, workspaces included
rg -n -g 'package.json' '"(frontmcp|@frontmcp/[^"]+)"\s*:'
# The MCP SDK packages the project lists itself
rg -n -g 'package.json' '"@modelcontextprotocol/[^"]+"\s*:'
# The versions installed
npm ls frontmcp @frontmcp/sdk            # pnpm why @frontmcp/sdk, yarn why @frontmcp/sdk
```

Record every package, the file and the spec. All FrontMCP packages move together, to one version. A spec that is not a
version or a `^`/`~` range (`workspace:*`, `latest`, a path) is left as it is by `frontmcp upgrade`: note it, and
bump it by hand in Phase 2. An Nx workspace with `@frontmcp/nx` reads BC2-156 before Phase 2.

**5. Move to the latest 1.15.x first.** On a version before 1.15.5:

```bash
npx frontmcp@1.15 upgrade --to 1.15 --dry-run    # what changes
npx frontmcp@1.15 upgrade --to 1.15              # writes package.json files and code, then installs
```

This applies the 1.x automatic fixes of the releases you cross (`mock-oauth-server-lenient`, `better-sqlite3-dependency`
and `direct-mcp-server-scope` from 1.14) and lists the 1.x entries of
[`BREAKING_CHANGES.v1.md`](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v1.md) to read. Make
the tests pass on 1.15.x and commit before going on.

**6. Record the baseline,** on 1.15.x:

```bash
npm install
npx tsc --noEmit -p tsconfig.json         # or the project's own typecheck script (Nx: npx nx run-many -t typecheck)
npm test                                  # or frontmcp test
npm run build                             # or npx frontmcp build --target <your target>
npx frontmcp check                        # boots the server in process: "<entry>: N tools, N resources, N prompts"
```

Then start the server as the project does (`npm run dev`, `npx frontmcp dev`, or the built `node dist/main.js`),
keep its log, and list what it serves from a client. With an HTTP server, the URL is the one its `MCP HTTP (...) on
<host>:<port>` startup line names (logged at `info` level), followed by `http.entryPath` (the root, `/`, unless set):

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:3000/ --transport http --method tools/list > baseline-tools.json
npx @modelcontextprotocol/inspector --cli http://localhost:3000/ --transport http --method resources/list > baseline-resources.json
npx @modelcontextprotocol/inspector --cli http://localhost:3000/ --transport http --method resources/templates/list > baseline-templates.json
npx @modelcontextprotocol/inspector --cli http://localhost:3000/ --transport http --method prompts/list > baseline-prompts.json
```

A stdio server: `npx @modelcontextprotocol/inspector --cli node dist/main.js --method tools/list`. A server that
requires a token: add `--header "Authorization: Bearer <token>"`. Keep these files out of the commit.

1.15 logs a one-time notice the first time code meets a behaviour 2.0 changes, and each notice says what 2.0 does
(most name their entry or link into `BREAKING_CHANGES.v2.md`). Collect them from the server log and the test output,
and use them in Phase 3:

```bash
rg -n '2\.0|BC2-|BREAKING_CHANGES\.v2' server.log test-output.log
```

**Optional, on 1.15:** turn on the 2.0 behaviour early and run the tests. The `future` flags become the 2.0 behaviour
and the opt-ins become the 2.0 defaults; 2.0 no longer accepts the flags (a JS or JSON config that sets one starts with
a warning naming its entry, a TypeScript config fails to compile), so delete them once the tests pass.

| On 1.15                                                  | Entry                     |
| -------------------------------------------------------- | ------------------------- |
| `future: { builtInHost: true }`                          | BC2-001                   |
| `future: { reservedClaims: true }`                       | BC2-007                   |
| `future: { finalizeHookAnswers: true }`                  | BC2-011                   |
| `future: { uniqueFlowNames: true }`                      | BC2-012                   |
| `future: { finalizeAfterStream: true }`                  | BC2-013                   |
| `future: { strictAvailableWhen: true }`                  | BC2-014                   |
| `future: { uniqueEntryNames: true }`                     | BC2-015                   |
| `future: { strictThrottleStorage: true }`                | BC2-016                   |
| `future: { strictRequestHost: true }` (1.15.9)           | BC2-210, BC2-211, BC2-212 |
| `federatedAuth.subjectFrom: 'provider'` (1.15.9)         | BC2-217                   |
| `auth.tenantRequired: true` (1.15.9)                     | BC2-218                   |
| `incrementalAuth.requireSignIn: true` (1.15.9)           | BC2-219                   |
| `transport.sessions.missingSessionStatus: 400`           | BC2-020                   |
| `health.keepLegacyRoute: true`                           | BC2-021                   |
| `transport.http.preferEnvPort`, ConfigPlugin `applyPort` | BC2-022                   |
| `auth.foreignTokens: 'anonymous'`                        | BC2-023                   |
| `providerConfig.discoveryEnabled: true`                  | BC2-024                   |
| CachePlugin `singleFlight: true`, `keyBy: keyByGrants`   | BC2-046, BC2-047          |
| `observability.tracing.exportFromEnv: true`              | BC2-048                   |
| Anthropic adapter `keepThinking: true`                   | BC2-049                   |
| Workflow `startStepsWhenReady: true`                     | BC2-050                   |

## Phase 2: Bump the packages and apply the automatic fixes

**1. Preview.** Run the 2.0 CLI; it knows the 2.0 entries and their fixes, and moves every FrontMCP package in every
package.json it finds (the root and its npm, yarn or pnpm workspaces) to one version:

```bash
npx frontmcp@2 upgrade --to 2 --dry-run
```

It prints the packages it moves (`left as is:` for the specs it can't move), the automatic fixes it would apply with
their files, the places a fix found and left for you (`Left for you to change:`), and every other 2.0 entry with its
link, and changes nothing. `--to` takes a version (`2.0.0`) or an npm dist-tag or range of `frontmcp` (`2` is the
latest 2.x); `--guide` prints this guide.

**2. Apply.**

```bash
npx frontmcp@2 upgrade --to 2
```

It writes the package.json files and the code changes, then runs the package manager's install. Then bump by hand
each spec it left as it is, to the same version, and install again. The automatic fixes need `typescript` in the
project; without it the CLI says `No automatic fix ran` and lists every entry for you. A 2.0 pre-release project gets
the fixes again, and they leave code they already changed as it is.

In the same edit as the FrontMCP packages, it raises each package below that a package.json lists at a lower version
to the range 2.0 takes for it, keeping the spec's `^`, `~` or exact form, and prints them under `Peers raised`: npm's
install would otherwise refuse the new FrontMCP packages (`ERESOLVE`). It adds none the project doesn't list.

- `@enclave-vm/ast@^2.21.10`, `@enclave-vm/browser@^2.21.10`, `@enclave-vm/core@^2.21.10` and `undici@^8.14.1` (BC2-173)
- `ioredis@^6.2.0` (BC2-195)
- `openai@^6.0.0` and `@anthropic-ai/sdk@^0.104.0` (BC2-200)
- `@opentelemetry/core@^3.1.2`, `@opentelemetry/resources@^3.1.2`, `@opentelemetry/sdk-node@^0.302.0` and
  `@opentelemetry/exporter-trace-otlp-http@^0.302.0` (BC2-201)
- `pino@^9.0.0` (BC2-202)
- `@mui/material@^9.0.0`, `recharts@^3.0.0`, `react-markdown@^10.0.0`, `react-pdf@^11.0.0`, `pdfjs-dist@^6.2.108`,
  `jest@^30.0.0` and `@jest/globals@^30.0.0` (BC2-204)
- `zod@^4.6.1` (BC2-356)

Without the CLI, move them in the install that moves FrontMCP, naming only the ones your package.json lists, for
example `npm i @frontmcp/sdk@^2.0.0 ioredis@^6.2.0` (`yarn add` or `pnpm add` with the same specifiers).

**3. What the automatic fixes change.** Each fix edits TypeScript and JavaScript source (not Markdown, JSON or YAML),
and only code it can read as a literal; what it can't read, it lists.

| Fix                         |         | What it changes                                                                                                                                                      | What stays for you                                                                            |
| --------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `serving-mode-hybrid`       | BC2-043 | `servingMode: 'hybrid'` becomes `'static'`, in the same quotes                                                                                                       | JSON and YAML configs; tests that read `ui/component` or expect `hasToolUI()` to be false     |
| `esm-app-namespace`         | BC2-044 | each `App.esm()` without `namespace` or `name` gets `namespace: '<full package name>'`, which keeps its 1.x tool names and app id                                    | the calls it lists: a specifier or options built at runtime, and standalone apps (their path) |
| `vercel-kv-to-upstash`      | BC2-052 | `'vercel-kv'` becomes `'upstash'`, a `vercelKv` block `upstash`, a config that read `KV_REST_API_*` by default names them; adds `@upstash/redis` beside `@vercel/kv` | the configs it lists, environment variables, removing `@vercel/kv`                            |
| `removed-session-options`   | BC2-053 | deletes `session` and `transport.sessionMode` from `@FrontMcp({...})`                                                                                                | a `session.platformDetection` you meant, which moves to `transport.platformDetection`         |
| `orchestrated-auth-aliases` | BC2-055 | imports and uses of the `Orchestrated*` aliases take the names they aliased                                                                                          | nothing                                                                                       |
| `plugin-tool-names`         | BC2-056 | a string that is exactly a 1.x CodeCall or dashboard tool name (`'codecall:execute'`) gets the dotted name                                                           | the longer strings and templates it lists (prompts), and Markdown, JSON and YAML              |
| `reopen-ended-sessions`     | BC2-157 | deletes `auth.reopenEndedSessions` from each `@FrontMcp` and `@App` config literal                                                                                   | nothing                                                                                       |
| `provider-scope-context`    | BC2-180 | `ProviderScope.SESSION` and `ProviderScope.REQUEST` become `ProviderScope.CONTEXT`, where imported from `@frontmcp/di` or `@frontmcp/sdk`                            | JavaScript `scope: 'session'` or `'request'` strings                                          |
| `tool-hide-from-discovery`  | BC2-181 | a tool's `hideFromDiscovery: true` becomes `visibility: 'hidden'`, and `false` is deleted, in `@Tool({...})` and `tool({...})`                                       | the values it lists                                                                           |
| `availability-platform-os`  | BC2-182 | `platform` becomes `os` in `availableWhen: {...}` literals, and `.platform` read off `getRuntimeContext()` or a `runtimeContext`                                     | a `platform` beside an `os` (listed, to merge), SKILL.md frontmatter                          |
| `codecall-max-steps`        | BC2-184 | `vm.maxSteps` becomes `vm.maxToolCalls` in `CodeCallPlugin.init({...})`                                                                                              | reads of `error.stack`, `error.toolInput` and `error.details` in `codecall.execute` results   |

**4. Review the diff.** `git diff` shows exactly what the CLI changed: package.json files, the lockfile and the fixed
source. Check each change against the table, and keep the `Left for you to change` list for Phase 3. Then run the
checks (install, type-check, tests) and commit. Type errors and failing tests here are expected: Phase 3 fixes them.

**5. Packages FrontMCP no longer installs for you.** 2.0 makes several packages optional peers, which a package
manager installs only when your project lists them. Phase 3 says which ones your project needs: `express`, `cors`
and `@frontmcp/host-express` (BC2-002), `croner`, `ioredis` and `vectoriadb` (BC2-051), `@upstash/redis`
(BC2-052), `@modelcontextprotocol/client` (BC2-163), `@frontmcp/plugin-skilled-openapi` in a managed
Worker (BC2-165), the `@enclave-vm/*` and `undici` ranges Skilled OpenAPI takes (BC2-173), ioredis 6 for Redis
(BC2-195), and `@opentelemetry/sdk-trace` 3 in place of
`@opentelemetry/sdk-trace-base` for tracing (BC2-201). FrontMCP 2.0 runs on the MCP SDK v2 (`@modelcontextprotocol/core` and `server` 2.6.0), not
`@modelcontextprotocol/sdk` 1.x (BC2-017): keep an `@modelcontextprotocol/sdk` you list only if your own code
imports it. `@frontmcp/adapters` no longer installs `openapi-types` (BC2-207): list it if your own code
imports it.

## Phase 3: The breaking changes, entry by entry

Every entry of the catalog, in its order: first the changes, then the removals. For each one, run **Applies when**,
then make the **Change** and run **Verify** where it applies. Entries `frontmcp upgrade` fixes name the fix, and say
what is left for you.

Find the entries of an area:

| Area                                                           |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Packages and installation                                      | BC2-002, BC2-017, BC2-051, BC2-052, BC2-156, BC2-158, BC2-159, BC2-160, BC2-162, BC2-163, BC2-164, BC2-167, BC2-168, BC2-169, BC2-173, BC2-195, BC2-196, BC2-200, BC2-201, BC2-202, BC2-203, BC2-204, BC2-207, BC2-356, BC2-380                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| The HTTP host and routes                                       | BC2-001, BC2-002, BC2-003, BC2-004, BC2-005, BC2-006, BC2-021, BC2-130, BC2-231, BC2-256, BC2-290, BC2-296, BC2-359, BC2-455, BC2-456, BC2-514                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Configuration and ports                                        | BC2-022, BC2-161, BC2-267, BC2-487                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| MCP protocol and types                                         | BC2-013, BC2-017, BC2-018, BC2-019, BC2-230, BC2-281, BC2-282, BC2-291, BC2-292, BC2-336, BC2-348, BC2-350, BC2-363, BC2-386, BC2-387, BC2-480, BC2-481, BC2-482, BC2-483, BC2-484, BC2-486, BC2-490, BC2-491, BC2-492, BC2-538, BC2-540, BC2-544, BC2-547, BC2-548                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| What clients see: codes and errors                             | BC2-020, BC2-029, BC2-030, BC2-031, BC2-032, BC2-033, BC2-034, BC2-035, BC2-036, BC2-037, BC2-110, BC2-120, BC2-246, BC2-272, BC2-282, BC2-283, BC2-287, BC2-290, BC2-292, BC2-298, BC2-299, BC2-320, BC2-323, BC2-347, BC2-386, BC2-387, BC2-455, BC2-511, BC2-515, BC2-516, BC2-544                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Production defaults                                            | BC2-026, BC2-027, BC2-028, BC2-080, BC2-170, BC2-213, BC2-214, BC2-216, BC2-217, BC2-263, BC2-274, BC2-283, BC2-290, BC2-297, BC2-320, BC2-370, BC2-437, BC2-456, BC2-485, BC2-486, BC2-487, BC2-512                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Authentication and sessions                                    | BC2-007, BC2-023, BC2-024, BC2-026, BC2-070, BC2-080, BC2-151, BC2-153, BC2-155, BC2-157, BC2-170, BC2-186, BC2-206, BC2-209, BC2-210, BC2-211, BC2-212, BC2-213, BC2-215, BC2-217, BC2-218, BC2-219, BC2-229, BC2-240, BC2-241, BC2-242, BC2-243, BC2-254, BC2-258, BC2-260, BC2-261, BC2-262, BC2-263, BC2-264, BC2-265, BC2-266, BC2-270, BC2-271, BC2-275, BC2-280, BC2-284, BC2-285, BC2-286, BC2-287, BC2-294, BC2-318, BC2-323, BC2-324, BC2-326, BC2-327, BC2-332, BC2-336, BC2-339, BC2-343, BC2-344, BC2-345, BC2-361, BC2-362, BC2-364, BC2-371, BC2-372, BC2-374, BC2-376, BC2-377, BC2-379, BC2-382, BC2-390, BC2-391, BC2-392, BC2-393, BC2-394, BC2-395, BC2-396, BC2-397, BC2-398, BC2-399, BC2-438, BC2-486, BC2-496, BC2-510, BC2-526, BC2-528, BC2-532, BC2-533, BC2-536, BC2-537, BC2-543, BC2-545, BC2-549, BC2-550, BC2-551 |
| Credentials (authProviders and the vault)                      | BC2-009, BC2-010, BC2-025, BC2-071, BC2-072, BC2-073, BC2-074, BC2-075, BC2-152, BC2-224, BC2-228, BC2-243, BC2-260, BC2-301, BC2-332, BC2-361, BC2-377, BC2-486, BC2-502, BC2-531, BC2-552, BC2-553, BC2-559                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Rate limits                                                    | BC2-016, BC2-027, BC2-032, BC2-208, BC2-223, BC2-243, BC2-247, BC2-288, BC2-292, BC2-293, BC2-294, BC2-296, BC2-361, BC2-377, BC2-509, BC2-513, BC2-527, BC2-539                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Tools, hooks, flows and schemas                                | BC2-011, BC2-012, BC2-014, BC2-015, BC2-042, BC2-057, BC2-140, BC2-141, BC2-142, BC2-150, BC2-181, BC2-182, BC2-250, BC2-251, BC2-255, BC2-271, BC2-276, BC2-335, BC2-338, BC2-347, BC2-349, BC2-357, BC2-358, BC2-365, BC2-370, BC2-453, BC2-504, BC2-505, BC2-556                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| In-process clients and LLM adapters                            | BC2-038, BC2-039, BC2-040, BC2-049, BC2-163, BC2-200, BC2-273, BC2-274, BC2-284, BC2-325, BC2-327, BC2-332, BC2-453, BC2-484, BC2-495                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Apps, providers and names                                      | BC2-041, BC2-044, BC2-045, BC2-056, BC2-180, BC2-215, BC2-245, BC2-250, BC2-251, BC2-252, BC2-257, BC2-297, BC2-298, BC2-299, BC2-355, BC2-359, BC2-378, BC2-397, BC2-454, BC2-491, BC2-542, BC2-560                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Skills                                                         | BC2-008, BC2-252, BC2-263, BC2-266, BC2-272, BC2-314, BC2-315, BC2-318, BC2-319, BC2-378, BC2-381, BC2-493, BC2-494, BC2-495, BC2-496, BC2-499, BC2-503, BC2-508, BC2-546                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| UI and React                                                   | BC2-043, BC2-159, BC2-160, BC2-185, BC2-189, BC2-203, BC2-204, BC2-237, BC2-244, BC2-272, BC2-295, BC2-316, BC2-383, BC2-384, BC2-385, BC2-434, BC2-435, BC2-436, BC2-454, BC2-497, BC2-498, BC2-506                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Plugins: cache, Remember, CodeCall, dashboard, Skilled OpenAPI | BC2-046, BC2-047, BC2-056, BC2-120, BC2-151, BC2-154, BC2-157, BC2-165, BC2-173, BC2-184, BC2-195, BC2-206, BC2-216, BC2-225, BC2-226, BC2-227, BC2-232, BC2-236, BC2-237, BC2-238, BC2-239, BC2-240, BC2-243, BC2-248, BC2-300, BC2-301, BC2-302, BC2-303, BC2-304, BC2-305, BC2-306, BC2-319, BC2-324, BC2-325, BC2-326, BC2-327, BC2-330, BC2-331, BC2-332, BC2-333, BC2-337, BC2-339, BC2-340, BC2-342, BC2-346, BC2-353, BC2-354, BC2-360, BC2-361, BC2-375, BC2-377, BC2-381, BC2-450, BC2-451, BC2-452, BC2-501, BC2-504, BC2-506, BC2-507, BC2-517, BC2-518, BC2-519, BC2-520, BC2-521, BC2-522, BC2-523, BC2-524, BC2-525, BC2-534, BC2-535, BC2-554, BC2-555, BC2-557, BC2-558, BC2-560                                                                                                                                                 |
| Observability                                                  | BC2-048, BC2-187, BC2-201, BC2-202, BC2-214, BC2-310, BC2-311, BC2-312, BC2-313                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Jobs and workflows                                             | BC2-035, BC2-050, BC2-235, BC2-253, BC2-283, BC2-322, BC2-339, BC2-357, BC2-369, BC2-388, BC2-457, BC2-505, BC2-529, BC2-541                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| CLI, build and Nx                                              | BC2-156, BC2-162, BC2-164, BC2-166, BC2-172, BC2-188, BC2-190, BC2-191, BC2-192, BC2-204, BC2-205, BC2-216, BC2-313, BC2-317, BC2-366, BC2-367, BC2-433, BC2-500, BC2-530, BC2-550                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Servers in the browser                                         | BC2-076, BC2-185, BC2-321, BC2-326, BC2-342                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Channels                                                       | BC2-220, BC2-221, BC2-222, BC2-259, BC2-320, BC2-321, BC2-361                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Removed APIs                                                   | BC2-008, BC2-043, BC2-052, BC2-053, BC2-054, BC2-055, BC2-157, BC2-180, BC2-181, BC2-182, BC2-183, BC2-184, BC2-185, BC2-186, BC2-187, BC2-188, BC2-189, BC2-372                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

### Changes

#### BC2-001: The built-in host serves every Node server

**Package:** `@frontmcp/sdk` | **Severity:** high | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-001-the-built-in-host-serves-every-node-server)

**Applies when:** the server runs on Node.js over HTTP and sets no `http.hostFactory`, and it has a `handler` route in
`http.routes`, middleware of its own, `http.userContent`, `future.builtInHost`, or imports Express host internals:

```bash
rg -n 'handler\s*:|userContent|builtInHost|loadExpressHost|ExpressHostModule|ExpressHostAdapter|UserContentListener'
rg -n '\.sendFile\(|\.cookie\(|res\.type\(|res\.set\(|req\.ip\b|req\.app\b'
```

**Change:** on the built-in host an Express-only member throws `HttpHostFeatureError`, and a path only Express's
router matches (`/files/*rest`) is refused at startup. Port such a route to a `fetch` route (BC2-005), or set headers
with `res.setHeader()`; or keep Express explicitly. Delete `future.builtInHost`. Import `ExpressHostAdapter`,
`UserContentListener` and `DEFAULT_EXPRESS_BODY_LIMIT` from `@frontmcp/host-express`, and write the module type as
`typeof import('@frontmcp/host-express')`. `http.userContent` needs `@frontmcp/host-express`, `express` and `cors`.

```ts
// 2.0, to keep Express (npm i @frontmcp/host-express express cors); installing the package alone changes nothing
import { expressHost } from '@frontmcp/host-express';

@FrontMcp({ http: { hostFactory: expressHost(), routes: [{ method: 'GET', path: '/report', handler: (req, res) => res.sendFile(reportPath) }] } })
```

**Verify:** the startup line reads `MCP HTTP (node:http) on <host>:<port>` (`(Express)` with `expressHost()`), each
route answers as in the baseline, and the log has no `HttpHostFeatureError` and no warning naming BC2-001.

#### BC2-002: express, cors, raw-body and content-type are not peers of @frontmcp/sdk

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-002-express-cors-raw-body-and-content-type-are-not-peers-of-frontmcpsdk)

**Applies when:** your own code imports `express`, `cors`, `raw-body` or `content-type` (or their types), or the
server uses `expressHost()` or `http.userContent`:

```bash
rg -n "from ['\"](express|cors|raw-body|content-type)['\"]|require\(['\"](express|cors|raw-body|content-type)['\"]\)|expressHost|userContent"
```

**Change:** `@frontmcp/sdk` no longer brings them. List each package your code imports in your own `dependencies`
(`@types/cors` in `devDependencies` if you type `cors`). For the Express host or `http.userContent`:
`npm i @frontmcp/host-express express cors`. `http.cors` on the built-in host needs no package.

**Verify:** after `rm -rf node_modules && npm install`, the type-check passes and the server starts; `npm ls express
cors` lists them only under the packages that declare them.

#### BC2-003: getHandler() returns a Node request listener

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-003-gethandler-returns-a-node-request-listener)

**Applies when:** code calls `getHandler()` or `FrontMcpInstance.createHandler()` and uses the result as an Express app
(`app.use()`, a wrapper that takes an Express app): `rg -n 'getHandler\(|createHandler\('`. The entries
`frontmcp build` writes for Lambda and Vercel are not affected.

**Change:** on the built-in host they return the Node request listener `(req, res)`. Where code needs the Express app,
serve the server on `http: { hostFactory: expressHost() }` (BC2-001), where they still return it. Where the result is
called as `(req, res)`, nothing changes.

```ts
// 2.0: the Node listener, with close()
http.createServer(await FrontMcpInstance.createRequestListener(config)).listen(3000);
```

**Verify:** the type-check passes and an `initialize` request through your wrapper answers as in the baseline.

#### BC2-004: Form bodies and Express 4 query strings are flat fields, and JSON must be UTF-8

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-004-form-bodies-and-express-4-query-strings-are-flat-fields-and-json-must-be-utf-8)

**Applies when:** on the built-in host, a `handler` route or a hook reads a form body (`application/x-www-form-urlencoded`)
or a query string as nested objects (`req.body.b.c`, `req.query.filter.status`), or, on any host, a client sends JSON
in a charset other than UTF-8: `rg -n 'req\.(body|query)\.[A-Za-z_]+\.|req\.(body|query)\[[^]]+\]\[|charset=(utf-16|iso-8859|latin1|windows-)'`.

**Change:** read nested keys as flat keys, and send JSON as UTF-8. A repeated field is an array.

```ts
// 1.x (Express qs): a=1&b[c]=2 -> { a: '1', b: { c: '2' } }
const c = req.body.b.c;
// 2.0: -> { a: '1', 'b[c]': '2' }
const c = req.body['b[c]'];
```

**Verify:** the route's tests with a form body pass, and a JSON body with `charset=utf-16` answers 415.

#### BC2-005: Web-standard routes are the default style of http.routes

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-005-web-standard-routes-are-the-default-style-of-httproutes)

**Applies when:** `http.routes` has `handler: (req, res) => ...` routes: `rg -n 'handler\s*:'` inside `http.routes`.

**Change:** a `handler` route still runs on the built-in host with FrontMCP's request and response (`status()`,
`json()`, `send()`, `redirect()`, `setHeader()`, `write()`, `end()`). Port a route that uses another Express member to
a `fetch` route (or keep it on `expressHost()`, BC2-001); porting the others is optional.

```ts
// 1.x
routes: [{ method: 'GET', path: '/status/:id', handler: (req, res) => res.json({ id: req.params.id }) }];
// 2.0
routes: [
  { method: 'GET', path: '/status/:id', fetch: async (request, { params }) => Response.json({ id: params.id }) },
];
```

**Verify:** each route answers as in the baseline (`curl -i <server>/status/7`).

#### BC2-006: The landing page is on by default

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-006-the-landing-page-is-on-by-default)

**Applies when:** the server serves HTTP and doesn't set `http.landingPage` (`rg -n 'landingPage'`), and something
opens the MCP URL with `Accept: text/html` expecting the 1.x error answer (a probe, a test).

**Change:** nothing, if the page is welcome: a browser that opens the MCP URL now gets a page with the server's name and
the tools an anonymous caller may list. MCP clients are answered as before. To keep the 1.x answer:

```ts
@FrontMcp({ http: { landingPage: false } })
```

**Verify:** `curl -s -H 'Accept: text/html' <server-url>` returns the page, or the 1.x answer with `landingPage: false`.

#### BC2-007: FrontMCP alone sets the claims that tell a person from a machine

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-007-frontmcp-alone-sets-the-claims-that-tell-a-person-from-a-machine)

**Applies when:** a local-mode `auth.authenticate()` verifier returns a claim named `gty`, `idtyp`, `client_id`,
`azp`, `cid` or `appid`; the config sets `future.reservedClaims`; or code passes options to
`reservePrincipalClaims()`. Check the verifiers `rg -n 'authenticate\s*[:(]'` finds for those claim names, and
`rg -n 'reservedClaims|reservePrincipalClaims|ReservePrincipalClaimsOptions'`. 1.15 logs
`auth.authenticate returned the claim ...` once when a verifier returns one.

**Change:** 2.0 drops these claims from the verifier's `claims`. Give such a claim a name of your own and read it under
that name; delete `future.reservedClaims`; call `reservePrincipalClaims(claims)` with the claims alone.

```ts
// 1.x
auth: { mode: 'local', authenticate: async () => ({ ok: true, sub: 'ada', claims: { client_id: 'ada' } }) }
// 2.0
auth: { mode: 'local', authenticate: async () => ({ ok: true, sub: 'ada', claims: { upstream_client_id: 'ada' } }) }
```

**Verify:** after a person signs in, a tool reads `this.auth.principal.kind === 'person'`, and code that read the old
claim reads the new name.

#### BC2-009: AuthProvidersAccessor requires the credential lifecycle methods

**Package:** `@frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-009-authprovidersaccessor-requires-the-credential-lifecycle-methods)

**Applies when:** code types an object as `AuthProvidersAccessor` or `AuthProvidersLifecycleAccessor` (a test double,
an accessor registered under `AUTH_PROVIDERS_ACCESSOR`): `rg -n 'AuthProvidersAccessor|AuthProvidersLifecycleAccessor|AUTH_PROVIDERS_ACCESSOR'`.

**Change:** give it `set()`, `rotate()`, `revoke()` and `revokeAll()`, and write `AuthProvidersAccessor` where it
says `AuthProvidersLifecycleAccessor` (now an alias).

```ts
// 2.0
const accessor: AuthProvidersAccessor = { ...accessorOf115, set, rotate, revoke, revokeAll };
```

**Verify:** the type-check passes.

#### BC2-010: authProviders credentials go only to the origins their provider lists

**Package:** `@frontmcp/auth` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-010-authproviders-credentials-go-only-to-the-origins-their-provider-lists)

**Applies when:** a tool sends a provider's credential with `this.fetch(url, { credentials: { provider } })`, and that
provider in `authProvidersVault.providers` has no `origins` (or an empty list). `rg -n 'credentials\s*:\s*\{'` finds
the calls; 1.15 logs `authProvidersVault provider "<name>" lists no origins` at startup for each such provider.

**Change:** list the origins of the URLs each provider's credential is sent to. A provider read only through `get()` or
`headers()` needs nothing. A provider on localhost or a private network also needs `fetch.egress` (BC2-028).

```ts
// 2.0: without origins, this.fetch() refuses with CREDENTIAL_ORIGIN_NOT_ALLOWED
{ name: 'crm', scope: 'user', loading: 'lazy', factory, origins: ['https://api.crm.example'] } // or 'https://*.crm.example'
```

**Verify:** each such tool call succeeds, and no test or log shows `CREDENTIAL_ORIGIN_NOT_ALLOWED`.

#### BC2-011: A hook's answer to a tool call is the tool's output

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-011-a-hooks-answer-to-a-tool-call-is-the-tools-output)

**Applies when:** a hook on `tools:call-tool` calls `ctx.respond(value)` (or `ctx.state.toolContext.respond(value)`)
before the tool has an output, such as a cache that answers with a stored output, or the config sets
`future.finalizeHookAnswers`: `rg -n 'finalizeHookAnswers|respond\('` in hook and plugin classes. 1.15 logs
`A hook answered tool "..." with ctx.respond()` once.

**Change:** such an answer is now the tool's output: checked against `outputSchema` and sent as `content` and
`structuredContent`. Answer with the tool's output value, or with a complete result that has a `content` array; on a tool
with an object `outputSchema` that result also needs matching `structuredContent`, unless `validateStructuredContent`
is `'warn'`. Delete `future.finalizeHookAnswers`.

```ts
// 2.0: the client gets structuredContent { id: 'T-1', status: 'open' }
@ToolHook.Will('execute') answer(ctx) { ctx.respond({ id: 'T-1', status: 'open' }); }
```

**Verify:** a call the hook answers returns `structuredContent` that matches the tool's `outputSchema`.

#### BC2-012: A flow name another class registered is refused

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-012-a-flow-name-another-class-registered-is-refused)

**Applies when:** code registers a flow (`scope.registryFlows()`, `@Flow({ name })`) under a name another class
registered, a built-in flow such as `tools:list-tools` included, or sets `future.uniqueFlowNames`:
`rg -n 'registryFlows\(|@Flow\(|uniqueFlowNames'`.

**Change:** give your flow a name of its own, or change the built-in flow with hooks on its stages. Delete the flag.

**Verify:** the server starts without `FlowNameConflictError`.

#### BC2-013: A streamed 2026-07-28 request closes once its stream ends

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-013-a-streamed-2026-07-28-request-closes-once-its-stream-ends)

**Applies when:** a hook on the `audit`, `metrics`, `releaseSemaphore`, `releaseQuota` or `finalize` stage of
`http:request` exists, or the config sets `future.finalizeAfterStream`: `rg -n "http:request|finalizeAfterStream"`,
then look at the stages the hooks name.

**Change:** under MCP 2026-07-28 these stages now run once a streamed response ends, after the tool. Make sure such a
hook doesn't rely on running before the tool. Delete the flag.

**Verify:** for a streamed tool call (one that reports progress or logs), the hook's record comes after the tool's own
log lines.

#### BC2-014: An availableWhen value FrontMCP never reports fails startup

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-014-an-availablewhen-value-frontmcp-never-reports-fails-startup)

**Applies when:** an `availableWhen` (on a tool, resource, prompt, skill or other entry, SKILL.md frontmatter included)
names a value FrontMCP never reports, or the config sets `future.strictAvailableWhen`: `rg -n 'availableWhen|strictAvailableWhen'`.
The values FrontMCP reports: `os` the Node `process.platform` values (`darwin`, `linux`, `win32`, ...) and `browser`;
`runtime` `node`, `bun`, `deno`, `edge`, `browser`; `deployment` `distributed`, `serverless`, `standalone`, `browser`;
`provider` `bare`, `docker`, `vercel`, `lambda`, `cloudflare`, `netlify`, `azure`, `gcp`, `fly`, `render`, `railway`;
`target` `unknown`, `node`, `distributed`, `cli`, `vercel`, `lambda`, `cloudflare`, `browser`, `sdk`, `mcpb`.

**Change:** use a value from that list (startup now fails with `EntryValidationError` instead of hiding the entry
everywhere). Delete the flag.

```ts
// 1.x: never available
@Tool({ name: 'export_to_disk', inputSchema: {}, availableWhen: { runtime: ['nodejs'] } })
// 2.0
@Tool({ name: 'export_to_disk', inputSchema: {}, availableWhen: { runtime: ['node'] } })
```

**Verify:** the server starts, and `tools/list` lists the entry where it should be available.

#### BC2-015: Two available entries of one app under one name fail startup

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-015-two-available-entries-of-one-app-under-one-name-fail-startup)

**Applies when:** two tools, or two prompts, of one app (or of the server) have the same name and are both available,
or the config sets `future.uniqueEntryNames`. Names declared twice in the project:

```bash
rg -o --no-filename -r '$1' "(?:@Tool|@Prompt|tool|prompt)\(\{\s*name:\s*['\"]([^'\"]+)['\"]" | sort | uniq -d
```

1.15 logs a one-time startup warning for each such pair.

**Change:** rename one of them, or give them `availableWhen` values that don't overlap. Delete the flag.

**Verify:** the server starts without `EntryValidationError`, and `tools/list` and `prompts/list` show both names.

#### BC2-016: A throttle.storage with keys it does not read stops startup

**Package:** `@frontmcp/guard` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-016-a-throttlestorage-with-keys-it-does-not-read-stops-startup)

**Applies when:** `throttle.storage` has keys a `StorageConfig` doesn't have (the top-level `redis` shape:
`provider`, `host`, `port`, `url`), the config sets `future.strictThrottleStorage`, or code passes
`rejectUnknownStorageKeys` to `createGuardManager()`: `rg -n -A4 'throttle\s*:'` and look at `storage`, and
`rg -n 'strictThrottleStorage|rejectUnknownStorageKeys'`.

**Change:** write the storage as a `StorageConfig`; delete the flag and the argument.

```ts
// 1.x: taken without a word, and built as per-instance memory
throttle: { enabled: true, storage: { provider: 'redis', host: 'redis.internal' } }
// 2.0
throttle: { enabled: true, storage: { type: 'redis', redis: { config: { host: 'redis.internal' } } } }
```

**Verify:** the server starts without `GUARD_STORAGE_UNKNOWN_KEYS`.

#### BC2-017: FrontMCP runs on the MCP SDK v2

**Package:** `@frontmcp/protocol` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-017-frontmcp-runs-on-the-mcp-sdk-v2)

**Applies when:** your code imports `@modelcontextprotocol/sdk` (`rg -n '@modelcontextprotocol/sdk'`), or tests that
use `McpClient` from `@frontmcp/testing` assert an error message starting `MCP error <code>: `, a timeout code
`-32001`, or the page count of `listTools()`, `listResources()`, `listResourceTemplates()` or `listPrompts()`.

**Change:** import MCP types from `@frontmcp/sdk` (or `@frontmcp/protocol`), or list the MCP SDK package your code
imports in your own dependencies. In tests: an error built from a server's response has the server's message without
the prefix; a timeout fails with an `SdkError` whose `code` is `REQUEST_TIMEOUT`; the list calls without params return
every page.

```ts
// 1.x: found through FrontMCP's dependency on the SDK v1
import type { GetPromptResult } from '@modelcontextprotocol/sdk/types.js';

// 2.0
import type { GetPromptResult } from '@frontmcp/sdk';
```

**Verify:** `rg -n '@modelcontextprotocol/sdk'` finds only imports of a package your package.json lists, the
type-check passes and the `McpClient` tests pass.

#### BC2-018: Capability values are typed as JSON objects

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-018-capability-values-are-typed-as-json-objects)

**Applies when:** code builds `ServerCapabilities`, `ClientCapabilities` or an `InitializeResult`'s `capabilities` with
`experimental`, `extensions`, `logging` or `completions` values typed as an interface or `Record<string, unknown>`:
`rg -n 'ServerCapabilities|ClientCapabilities|InitializeResult'`.

**Change:** type such a value with a `type` alias of JSON-typed fields (an interface has no index signature), or a
literal. Nothing changes at runtime.

```ts
// 1.x
interface AcmeSettings {
  region: string;
}
// 2.0
type AcmeSettings = { region: string };
const capabilities: ServerCapabilities = { experimental: { acme: settings } };
```

**Verify:** the type-check passes (no TS2322 on those values).

#### BC2-019: A tool's input-schema properties are typed as JSON values

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-019-a-tools-input-schema-properties-are-typed-as-json-values)

**Applies when:** code builds a `ListToolsResult` or MCP `Tool` objects by hand with `inputSchema.properties` typed
`Record<string, object>` or `Record<string, unknown>`: `rg -n 'ListToolsResult|Record<string, (object|unknown)>'`.
Tools declared with `@Tool` are not affected.

**Change:** give the properties JSON-typed values, or a literal.

```ts
// 1.x
const properties: Record<string, object> = { a: { type: 'number' } };
// 2.0
const properties = { a: { type: 'number' } };
const result: ListToolsResult = { tools: [{ name: 'add', inputSchema: { type: 'object', properties } }] };
```

**Verify:** the type-check passes.

#### BC2-020: A request without a session id is answered 400

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-020-a-request-without-a-session-id-is-answered-400)

**Applies when:** a client or test sends a request other than `initialize` without an `Mcp-Session-Id` and checks the
HTTP status, or the config sets `missingSessionStatus`: `rg -n 'missingSessionStatus|Session not initialized|SESSION_NOT_INITIALIZED'`.

**Change:** such a request is now answered HTTP 400 (the same JSON-RPC error `-32600`, now with
`data.code: SESSION_NOT_INITIALIZED`). Have the client read the 400, or keep 200 for clients that need it:

```ts
@FrontMcp({ transport: { sessions: { missingSessionStatus: 200 } } })
```

**Verify:** a `tools/list` POST without a session id gets HTTP 400 (200 with the option) and
`error.data.code: "SESSION_NOT_INITIALIZED"`.

#### BC2-021: health.enabled: false keeps GET /health

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-021-healthenabled-false-keeps-get-health)

**Applies when:** the config sets `health: { enabled: false }` and a probe or test expects `GET /health` to answer 404:
`rg -n -A2 'health\s*:'`.

**Change:** `GET /health` now answers 200 `{ status: 'ok' }` with health off (`/healthz` and `/readyz` still 404). To
keep the 404: `health: { enabled: false, keepLegacyRoute: false }`.

**Verify:** `curl -i <server>/health` gives the status your probes expect.

#### BC2-022: One port precedence, with the process environment first

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-022-one-port-precedence-with-the-process-environment-first)

**Applies when:** the port is set in more than one place (`PORT` in the environment or a `.env` file, `http.port` in
code, `transport.http.port` in frontmcp.config, a deployment's `server.http.port`), or the project sets
`preferEnvPort`, `applyPort` or ConfigPlugin's `envPrecedence`:

```bash
rg -n 'preferEnvPort|applyPort|envPrecedence|\bport\s*:'
rg -n -uu -g '.env*' -g '!node_modules' '^PORT='
```

**Change:** 2.0 has one order: `frontmcp dev --port`, then `PORT` in the environment, then `PORT` in `.env`, then
`http.port`, then the CLI config port, then 3000. So a `PORT` the platform sets now wins over `http.port` in code.
Remove `transport.http.preferEnvPort` and ConfigPlugin's `applyPort` (ignored, with a notice). If the server must listen
on the port in code although `PORT` is set, unset `PORT` for it. ConfigPlugin without a schema now serves the
environment's value over `.env`; `envPrecedence: 'file'` keeps the 1.x order for `ConfigService`.

**Verify:** in each environment you run, the startup line `MCP HTTP (...) on <host>:<port>` names the port you expect,
and no notice names BC2-022.

#### BC2-023: A token from another issuer is anonymous only where anonymous callers are admitted

**Package:** `@frontmcp/auth` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-023-a-token-from-another-issuer-is-anonymous-only-where-anonymous-callers-are-admitted)

**Applies when:** the server is in `public` mode and callers may send a bearer token it doesn't verify (a token from
another issuer, or one of its own for another resource or expired): `rg -n "mode:\s*['\"]public|foreignTokens"`.

**Change:** a JWT from an issuer the server doesn't know is now served as an anonymous caller (or 401 with
`WWW-Authenticate` when `publicAccess` admits no tool and no prompt). A JWT of the server's own that fails a check is
always 401. Nothing to change if that is what you want. To answer 401 to every token the server doesn't verify:

```ts
auth: { mode: 'public', foreignTokens: 'reject' }
```

Clients that send the server's own tokens issued for another resource get a token for this server.

**Verify:** a request with a JWT from another issuer is answered as anonymous (or 401 with `foreignTokens: 'reject'`),
and a JWT signed with the server's key for another audience gets 401 with `WWW-Authenticate`.

#### BC2-024: Remote mode reads its provider's endpoints from the provider's metadata

**Package:** `@frontmcp/auth` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-024-remote-mode-reads-its-providers-endpoints-from-the-providers-metadata)

**Applies when:** the server uses `auth: { mode: 'remote' }` and its `providerConfig` doesn't set all of
`authEndpoint`, `tokenEndpoint`, `userInfoEndpoint` and `jwksUri` (or `jwks`): `rg -n -A8 "mode:\s*['\"]remote"`.

**Change:** remote mode now reads the endpoints it isn't given from the provider's metadata, and startup fails without
it. Check that `curl <provider>/.well-known/openid-configuration` (or `/.well-known/oauth-authorization-server`)
answers with an `issuer` equal to `provider`. If it doesn't, set the endpoints, or keep the 1.x appended paths:

```ts
auth: { mode: 'remote', provider: 'https://login.example.com/tenant', clientId: 'desk', providerConfig: { discoveryEnabled: false } }
```

**Verify:** the server starts, and a sign-in reaches the provider's authorize page.

#### BC2-025: The authProviders vault requires VAULT_SECRET

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-025-the-authproviders-vault-requires-vault_secret)

**Applies when:** `authProvidersVault` keeps credentials in a shared store (an `authProvidersVault.storage` other than
`'memory'`, or a Redis or SQLite `auth.tokenStorage` without `useSharedStorage: false`), and `VAULT_SECRET` (or
`authProvidersVault.keys`) isn't set on every instance: `rg -n 'authProvidersVault|tokenStorage|useSharedStorage'`, and
`rg -n -uu -g '!node_modules' 'VAULT_SECRET'` for where the environment is set. A 1.15 server without it logs
`... encrypts the credentials in ... with a key derived from JWT_SECRET`.

**Change:** set `VAULT_SECRET` to the value `JWT_SECRET` has, on every instance, and the credentials stored so far read
as before. This is a secret: ask the owner to set it where the environment is managed. A vault on a store of its own
process needs nothing.

```bash
VAULT_SECRET=<the value of JWT_SECRET>
# later, to move to a new secret
VAULT_SECRET=<new>  VAULT_SECRET_PREVIOUS=<the value of JWT_SECRET>
```

**Verify:** with `NODE_ENV=production` the server starts (without it: `VAULT_SECRET_REQUIRED`), and a credential stored
before a restart is served after it.

#### BC2-026: A production server sets auth explicitly

**Package:** `@frontmcp/sdk` | **Severity:** high | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-026-a-production-server-sets-auth-explicitly)

**Applies when:** a server that serves HTTP with `NODE_ENV=production` has a `@FrontMcp({...})` without `auth` (for a
`splitByApp` server: any `@App` without `auth`). `rg -n '@FrontMcp\(|splitByApp'`, then check each config for `auth`.
`runStdio()`, `createDirect()`, `connect()`, the CLI and `runUnixSocket()` are not checked.

**Change:** add the mode you mean. This is the owner's decision: `{ mode: 'public' }` keeps the server open to anyone,
as 1.x served it; `transparent`, `local`, `remote` or `static` require a token.

```ts
// 1.x: no auth means public mode, in production too
@FrontMcp({ info, apps: [CrmApp] })
// 2.0
@FrontMcp({ info, apps: [CrmApp], auth: { mode: 'public' } })
```

**Verify:** the server starts with `NODE_ENV=production` (without `auth` it stops with `AUTH_MODE_REQUIRED`).

#### BC2-027: A production server has a server-wide rate limit by default

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-027-a-production-server-has-a-server-wide-rate-limit-by-default)

**Applies when:** a server that serves HTTP with `NODE_ENV=production`, on a port or on a Unix socket, has no
`throttle`, or `throttle.enabled: true` without `global` or `globalConcurrency`: `rg -n -A6 'throttle\s*:'`.

**Change:** it now allows each caller 600 requests a minute and 20 tool and agent calls at once. Ask the owner whether
one caller needs more; if so, set the limits, or turn them off. Behind a load balancer, set `FRONTMCP_TRUST_PROXY=1`
so anonymous callers aren't counted as one; on a Unix socket they always are. With several instances, give
`throttle.storage` a Redis store.

```ts
throttle: {
  enabled: true,
  global: { maxRequests: 3_000, windowMs: 60_000, partitionBy: 'caller' },
  globalConcurrency: { maxConcurrent: 50, partitionBy: 'caller' },
}
// or, as 1.x: throttle: { enabled: false }
```

**Verify:** with `NODE_ENV=production`, the `GuardManager initialized` log line shows `hasGlobalRateLimit` and
`hasGlobalConcurrency` as you intend, and load tests that passed before pass.

#### BC2-028: this.fetch refuses private, loopback and metadata addresses by default

**Package:** `@frontmcp/sdk` | **Severity:** high | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-028-thisfetch-refuses-private-loopback-and-metadata-addresses-by-default)

**Applies when:** a tool, resource, prompt, agent or job calls `this.fetch()` with a URL on localhost, a private
network (RFC 1918, IPv6 unique local, carrier-grade NAT), a cluster-internal name or a cloud metadata address, or tests
call a local mock server through it: `rg -n 'this\.fetch\(|\.fetch\(' -g '!node_modules'`, then check where each URL
comes from (literals, environment variables, config). 1.x logs nothing for these.

**Change:** `this.fetch` now refuses those destinations with `EGRESS_DENIED`. Allow what the server must reach; the
hosts are the owner's decision. Link-local and metadata addresses are never opened by `allowPrivate`.

```ts
@FrontMcp({ fetch: { egress: { allow: ['orders.internal', '10.20.0.0/16'] } } })
// or every loopback and private address
@FrontMcp({ fetch: { egress: { allowPrivate: true } } })
```

**Verify:** the tests and the calls that reach internal services pass, no log shows `EGRESS_DENIED` for them, and a
call to `http://169.254.169.254/` is refused with `EGRESS_DENIED`.

#### BC2-029: One error contract: the error class decides the answer

**Package:** `@frontmcp/sdk` | **Severity:** high | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-029-one-error-contract-the-error-class-decides-the-answer)

**Applies when:** a client or test reads error codes or messages (`SERVER_ERROR`, `-32602` for a rate limit or timeout,
`data.status`), a tool, resource or prompt passes a message meant for the model in a plain `Error`, or a custom error
class shapes its JSON-RPC answer:

```bash
rg -n "SERVER_ERROR|data\??\.status|FEATURE_OFF|LAZY_APP_LOAD_FAILED|toJsonRpcError|APPROVAL_REQUIRED|_meta\??\.code|data\??\.code"
rg -n "this\.fail\(new Error|throw new Error\("
```

**Change:** the error's class now decides its answer, thrown or passed to `this.fail()`; see
"[What each error answers in 2.0](#what-each-error-answers-in-20)" for every case. A plain `Error` from a tool is
`TOOL_EXECUTION_ERROR` (was `SERVER_ERROR` through `this.fail()`), and its message stays masked in production. A message
for the model goes through `this.fail('message')` or `ToolError`, which the client reads in production too. A custom
error class lists the fields a client may read in `publicData()`.

```ts
// 1.x: the model reads "Internal FrontMCP error ..." in production
this.fail(new Error(`City "${city}" not found`));
// 2.0
this.fail(`City "${city}" not found; did you mean Paris?`);
throw new ToolError(`City "${city}" not found`, { code: 'CITY_NOT_FOUND' });
```

**Verify:** client tests pass against the 2.0 server, and with `NODE_ENV=production` an expected failure of a tool
shows its message, not `Internal FrontMCP error`.

#### BC2-030: An unknown tool is answered with -32602

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-030-an-unknown-tool-is-answered-with--32602)

**Applies when:** a client or test calls an unknown or hidden tool and reads an `isError` result with
`TOOL_NOT_FOUND` or `ENTRY_UNAVAILABLE`, a client of a 2026-07-28 server calls a `taskSupport: 'required'` tool
without the tasks extension, or a plugin hooks `tools:call-tool` to see unknown tools:
`rg -n 'TOOL_NOT_FOUND|ENTRY_UNAVAILABLE|STALE_TOOL_LIST'`.

**Change:** such a call is now a JSON-RPC error `-32602` with `data.code: TOOL_NOT_FOUND`, answered before any hook.
`connect()` and `DirectMcpServer.callTool()` reject with it; `@frontmcp/testing`'s `toBeError('TOOL_NOT_FOUND')`
matches it.

```ts
// 2.0, @frontmcp/testing: matches the isError result of 1.x and the JSON-RPC error of 2.0
expect(await mcp.tools.call('purge_cache', {})).toBeError('TOOL_NOT_FOUND');
```

**Verify:** the tests that call unknown tools pass; a raw client reads `error.code === -32602` and
`error.data.code === 'TOOL_NOT_FOUND'`.

#### BC2-031: Credentials and authorization the user must give use URL elicitation or an isError result

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-031-credentials-and-authorization-the-user-must-give-use-url-elicitation-or-an-iserror-result)

**Applies when:** tools need `authProviders` credentials the user connects, or apps use progressive authorization, and
a client or test reads the 1.x answer, or code calls the removed methods:

```bash
rg -n "auth_url|authorization_required|required_scopes|session_mode|supports_incremental|elicit_id|pending_auth_id"
rg -n "ToolCredentialsRequiredError|AuthorizationRequiredError|toAuthorizationRequiredData|toElicitResponse|getUserFacingMessage|authorizationRequiredDataSchema|elicitResponseSchema"
```

**Change:** a client without URL-mode elicitation now gets an `isError` result with the link in the text and camelCase
`_meta` (`code`, `tool`, `providers` or `app`, `authUrl`, `requiredScopes`, `signInRequired`). A client that declares
URL-mode elicitation is asked with `-32042` (2025-11-25) or an `input_required` result (2026-07-28), with
`elicitation: { enabled: true }` on the server. Read the new fields; drop the removed methods
(`authorizationRequiredMetaSchema` describes the new `_meta`).

**Verify:** a call without the credential returns `isError` with `_meta.code: TOOL_CREDENTIALS_REQUIRED` and
`_meta.authUrl`, and the tests that pinned the old message pass with the new text.

#### BC2-032: -32029 is removed, and a session not found answers -32600

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-032--32029-is-removed-and-a-session-not-found-answers--32600)

**Applies when:** a client or test matches `-32029`, treats `-32001` or `-32000` as "session not found", or `-32001`
as an IP refusal: `rg -n '32029|-3200[01]\b'`.

**Change:** a global rate limit is HTTP 429 with `Retry-After`, `-32603` and `data.code: RATE_LIMIT_EXCEEDED`; a
session the server doesn't hold is HTTP 404, `-32600`, `SESSION_NOT_FOUND`; an IP `throttle.ipFilter` rejects is 403,
`-32003`, `IP_REJECTED`. Match on the HTTP status or `data.code`.

**Verify:** the tests pass, and `rg -n '32029'` finds nothing.

#### BC2-033: this.callTool() rejects with CalledToolError

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-033-thiscalltool-rejects-with-calledtoolerror)

**Applies when:** a tool calls `this.callTool()` inside a `try`/`catch`, or a client or test reads the inner tool's
code from the caller's result: `rg -n 'callTool\(|originalError|FlowControl'`.

**Change:** a failed call rejects with `CalledToolError` (`CALLED_TOOL_FAILED`): `cause` is the inner error,
`innerCode` its code, `innerTool` its name. Signals the client must handle pass through unwrapped.

```ts
// 1.x
catch (error) { if (error instanceof FlowControl) throw error; const code = error.originalError.code; }
// 2.0
catch (error) {
  if (passesThroughCallTool(error)) throw error;
  if (error instanceof CalledToolError) return { failed: error.innerTool, code: error.innerCode };
  throw error;
}
```

To answer the inner tool's error as the caller's own, rethrow `error.cause`.

**Verify:** the type-check passes, and a test of a failing inner call reads `_meta.code: CALLED_TOOL_FAILED` and
`_meta.innerCode`.

#### BC2-034: HTTP refusals on the MCP endpoint are JSON-RPC errors

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-034-http-refusals-on-the-mcp-endpoint-are-json-rpc-errors)

**Applies when:** a client or test parses `{ error }` or plain text from the MCP endpoint (401, 403, 404 on `DELETE`,
415, 500, 503), or code uses `httpRespond.rpcError`, `sessionExpired`, `sessionNotFound` or `noValidSessionError`:

```bash
rg -n "httpRespond\.|Internal Server Error|['\"]error['\"]\s*:\s*['\"](Unauthorized|Forbidden)|Session not found"
```

**Change:** every refusal on the MCP endpoint is a JSON-RPC error envelope with `data.code`, at the same HTTP status
(OAuth endpoints, health and your `http.routes` keep their formats). Read `error.code` and `error.data.code`. Build a
refusal with `mcpRefusal(error, { id })` and the error classes (`SessionNotFoundError`, `IpRejectedError`, ...).

```ts
// 2.0
return mcpRefusal(new SessionNotFoundError(), { id });
```

**Verify:** the client tests pass, and an unauthenticated POST gets 401 with a JSON-RPC body whose `data.code` is
`UNAUTHORIZED` and the same `WWW-Authenticate`.

#### BC2-035: Job and workflow errors have their own classes

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-035-job-and-workflow-errors-have-their-own-classes)

**Applies when:** the server has jobs or workflows on, and a client or test reads the refusals of `get_job_status`,
`get_workflow_status`, `cancel_job`, `register_workflow` or `remove_workflow`:
`rg -n 'get_job_status|get_workflow_status|cancel_job|register_workflow|remove_workflow'`.

**Change:** read `_meta.code`: `JOB_RUN_NOT_FOUND` for an unknown run (with `_meta.runId`), `JOB_ALREADY_EXISTS` for a
taken name, `JOBS_DISABLED` while jobs are off, `INVALID_INPUT` for removing a workflow declared in code.

**Verify:** `get_job_status({ runId: 'no-such-run' })` answers `_meta.code: JOB_RUN_NOT_FOUND`, and the tests pass.

#### BC2-036: OpenAPI adapter errors carry `_meta.code`

**Package:** `@frontmcp/adapters` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-036-openapi-adapter-errors-carry-_metacode)

**Applies when:** the project uses the OpenAPI adapter and a client or test reads `_meta.errorCode` or
`OPENAPI_ERROR`: `rg -n 'errorCode|OPENAPI_ERROR'`.

**Change:** read `_meta.code` (`OPENAPI_UPSTREAM_ERROR`, `OPENAPI_REDIRECT_NOT_FOLLOWED`); an argument of the wrong
shape is now `INVALID_INPUT` with a public message.

**Verify:** `rg -n 'errorCode|OPENAPI_ERROR'` finds nothing, and an upstream 404 answers `_meta.code:
OPENAPI_UPSTREAM_ERROR` with `_meta.status: 404`.

#### BC2-037: TaskConcurrencyLimitError's code is TASK_CONCURRENCY_LIMIT

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-037-taskconcurrencylimiterrors-code-is-task_concurrency_limit)

**Applies when:** a client or test of a server with tasks waits on `CONCURRENCY_LIMIT` for the per-caller task cap
(`tasks.maxConcurrentPerSession`): `rg -n 'CONCURRENCY_LIMIT|maxConcurrentPerSession'`.

**Change:** check `TASK_CONCURRENCY_LIMIT` (with `maxConcurrent`) as well.

**Verify:** a task over the cap answers `_meta.code: TASK_CONCURRENCY_LIMIT`, and the tests pass.

#### BC2-038: create(), createDirect() and connect() see the HTTP authInfo

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-038-create-createdirect-and-connect-see-the-http-authinfo)

**Applies when:** code calls tools through `create()`, `createDirect()` or `connect()` without naming a caller, or
compares `authInfo.user.sub` with `'direct'`:
`rg -n "createDirect\(|\bcreate\(|\bconnect\(|connect(OpenAI|Claude|LangChain|VercelAI)\(|['\"]direct['\"]"`.

**Change:** a request that names no caller now runs as the anonymous caller an HTTP request without a token gets
(`this.auth.isAnonymous` is true, `user`-scoped `authProviders` aren't loaded, `authorities` see no user). Name the
caller where a tool needs one, and read `this.auth.isAnonymous` instead of comparing with `'direct'`.

```ts
// 2.0
await server.callTool('whoami', {}, { authContext: { user: { sub: 'service' } } });
const client = await connect(config, { session: { user: { sub: 'service' } } });
```

**Verify:** the in-process tests pass, and a tool called without a caller reads `this.auth.isAnonymous === true`.

#### BC2-039: DirectMcpServer.callTool() answers as connect() and MCP clients get it

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-039-directmcpservercalltool-answers-as-connect-and-mcp-clients-get-it)

**Applies when:** code catches a failed `server.callTool()` on a `create()` or `createDirect()` server (including
`executeJob()`, `getJobStatus()` and the workflow methods): `rg -n -B3 -A6 'callTool\('` around `try`/`catch` or
`.rejects`.

**Change:** a tool error no longer throws: the call resolves to the `isError` result. An unknown tool, a malformed call
and a missing client capability still reject.

```ts
// 2.0
const result = await server.callTool('create-note', { title: 42 });
if (result.isError) throw new ToolCallError('create-note', result); // to keep a rejection
```

**Verify:** a test that expected a rejection from a failing tool reads `result.isError === true` and
`result._meta.code`, and passes.

#### BC2-040: The LLM adapters return tool results in one shape

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-040-the-llm-adapters-return-tool-results-in-one-shape)

**Applies when:** code uses `connectOpenAI()`, `connectLangChain()` or `connectVercelAI()` and reads `callTool()`
results or the tool names of the formatted list: `rg -n 'connectOpenAI|connectLangChain|connectVercelAI'`.

**Change:** OpenAI and LangChain clients return a string (the text parts); parse JSON yourself. The Vercel AI client
returns one JSON value (`structuredContent`, else the text parsed). A tool whose name a provider refuses (a `.` or `:`,
over 64 characters) is listed under a stand-in name (`status-tools.get_status` becomes `status-tools_get_status`), which
`callTool()` takes back; `providerToolNamesFor(tools, platform)` maps names both ways.

```ts
// 1.x: an object for some tools
const weather = await client.callTool('get_weather', { city: 'Paris' });
// 2.0: always the text
const weather = JSON.parse((await client.callTool('get_weather', { city: 'Paris' })) as string);
```

**Verify:** the adapter tests pass, and the listed names match `^[a-zA-Z0-9_-]{1,64}$`.

#### BC2-041: Server providers are one instance per server

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-041-server-providers-are-one-instance-per-server)

**Applies when:** the server has a `standalone` app or `splitByApp`, and providers in `@FrontMcp({ providers })`; or any
server provider injects `ScopeEntry`, `FrontMcpContextStorage`, `OffloadService` or `EventPublisher`; or an `@App`'s
providers set `perEndpoint`: `rg -n 'standalone|splitByApp|perEndpoint|ScopeEntry|FrontMcpContextStorage|OffloadService|EventPublisher'`.

**Change:** a server provider is now built once for the whole server; its `onBootstrap()`, `onReady()` and
`onShutdown()` run once. Ask whether each one keeps state that must differ per endpoint; mark those `perEndpoint: true`
or move them to the app's `providers`. Remove `perEndpoint` from `@App({ providers })`.

```ts
// 2.0: one instance per endpoint, as in 1.x
@Provider({ name: 'endpoint-cache', perEndpoint: true })
class EndpointCache {
  constructor(scope: ScopeEntry) {}
}
```

**Verify:** the server starts (a shared provider that injects an endpoint token stops it with
`ServerProviderScopeTokenError`), and each shared provider's `onBootstrap()` logs once.

#### BC2-042: An app's plugin hooks see only that app's entries

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-042-an-apps-plugin-hooks-see-only-that-apps-entries)

**Applies when:** a plugin installed on an `@App({ plugins })` has list hooks (`ListToolsHook`, `ListResourcesHook`,
`ListResourceTemplatesHook`, `ListPromptsHook`, `skills:filter`), or two different plugins contribute a tool under one
name: `rg -n 'ListToolsHook|ListResourcesHook|ListResourceTemplatesHook|ListPromptsHook|skills:filter'`.

**Change:** such a hook now sees only its app's entries. Ask whether each needs other apps' entries (a dedupe, a reorder,
a catalog of the whole list); give those `appliesTo: 'all-apps'`, or install the plugin on the server. Rename one of two
plugin tools that share a name.

```ts
// 2.0: a hook that must see every app's tools
@ListToolsHook.Did('findTools', { appliesTo: 'all-apps' }) hideEverywhere(ctx) { /* the whole list */ }
```

**Verify:** `tools/list` keeps the other apps' entries in their places compared with the baseline, and the server
starts (two plugin tools under one name stop it with `EntryValidationError`).

#### BC2-044: An ESM app's default namespace is its unscoped package name

**Package:** `@frontmcp/sdk` | **Severity:** medium | **Automatic fix:** `esm-app-namespace` | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-044-an-esm-apps-default-namespace-is-its-unscoped-package-name)

**Applies when:** an `App.esm()` sets neither `namespace` nor `name`: `rg -n 'App\.esm\('`.

**Change:** `frontmcp upgrade` (`esm-app-namespace`) gives each such call `namespace: '<full package name>'`, which
keeps the 1.x tool prefix and app id. Look at the calls it listed (a specifier or options built at runtime, standalone
apps) and set `namespace` there yourself; for a standalone app, `name: '@acme/status-tools'` also keeps its 1.x path.
Or choose a short namespace on purpose and update the clients that stored the names.

```ts
// what frontmcp upgrade adds
App.esm('@acme/status-tools@^1', { namespace: '@acme/status-tools' });
```

**Verify:** the server starts (two apps with one default id stop it with `DuplicateAppIdError`), and `tools/list`
shows the names the clients expect (dotted, BC2-045).

#### BC2-045: Namespaced names use . instead of :

**Package:** `@frontmcp/sdk` | **Severity:** high | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-045-namespaced-names-use--instead-of-)

**Applies when:** any name joins a namespace or an app id and a name with `:`. Always check: the baseline tool, resource
and prompt lists show such names (`status:get_status`, `billing:refund`), and code, tests and configs store them:

```bash
rg -n "callTool\(\s*['\"][^'\"]+:[^'\"]+['\"]"
rg -n 'publicAccess|toolPatterns|grantSessionApproval|authorities|allowList|allowedTools'
```

Then search for each `:` name from the baseline lists.

**Change:** write them with `.` (`billing.refund`, `status.get_status`); a `:` name is now an unknown tool. Shorten a
namespace that makes a tool name longer than 128 characters. Approvals and remembered values stored under a 1.x name
are read until 3.0, so they need nothing. Flow names (`tools:call-tool`), URIs, scopes and storage keys keep their `:`.

```ts
// 1.x
await this.callTool('billing:refund', input);
// 2.0
await this.callTool('billing.refund', input);
```

**Verify:** the server starts (no `TOOL_NAME_TOO_LONG`, `TOOL_NAME_COLLISION` or `ToolAliasConflictError`), `tools/list`
shows the baseline names with `.` for `:`, and each test that calls them passes.

#### BC2-046: Concurrent identical cache misses run once

**Package:** `@frontmcp/plugin-cache` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-046-concurrent-identical-cache-misses-run-once)

**Applies when:** the project uses `CachePlugin.init(...)` without `singleFlight`: `rg -n -A4 'CachePlugin\.init\('`.

**Change:** concurrent identical cache misses now run the tool once and share its result (on Redis, across
instances). Nothing to change for most tools. For a cached tool whose concurrent calls must each run (a counter, a side
effect), keep 1.x:

```ts
CachePlugin.init({ type: 'redis', config: { host: 'cache', port: 6379 }, singleFlight: false });
```

**Verify:** three identical concurrent calls to a slow cached tool run it once, and each gets its result.

#### BC2-047: The cache key holds the tenant and granted permissions

**Package:** `@frontmcp/plugin-cache` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-047-the-cache-key-holds-the-tenant-and-granted-permissions)

**Applies when:** the project uses `CachePlugin` without `partition`, or added `keyBy: keyByGrants` on 1.15:
`rg -n 'CachePlugin|keyByGrants|partition\s*:'`.

**Change:** the cache key now holds the caller's tenant, granted scopes, roles and permissions, and the apps their token
names, so 1.x entries are missed once after the upgrade. Nothing to change for most servers. Drop `keyBy: keyByGrants`
(now the default). Where every grant of a caller must share an entry, as in 1.x:

```ts
CachePlugin.init({ type: 'memory', partition: 'caller' });
```

**Verify:** one user calling a cached tool with two sets of scopes gets an entry each, and a repeat with the same
scopes is a hit.

#### BC2-048: OTEL_EXPORTER_OTLP_ENDPOINT alone exports traces

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-048-otel_exporter_otlp_endpoint-alone-exports-traces)

**Applies when:** tracing is on (`observability: { tracing: ... }`), no TracerProvider is registered, and
`OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set for the server's process:
`rg -n 'tracing|setupOTel'` and `rg -n -uu -g '!node_modules' 'OTEL_EXPORTER_OTLP_(TRACES_)?ENDPOINT'`.

**Change:** the variable alone now exports spans over OTLP/HTTP. Install the exporter
(`npm i @opentelemetry/exporter-trace-otlp-http @opentelemetry/sdk-trace`, BC2-201), or, if this server must not export,
keep 1.x:

```ts
@FrontMcp({ observability: { tracing: { exportFromEnv: false } } })
```

A Cloudflare Worker with these options sends data to the collector that did not leave it in 1.x: its traces, with the
variable set, and its request logs, with an `otlp` sink in `observability.logging`. They hold what they hold on Node:
the subject of the caller's token, resource addresses with their query, user agents, names a caller sent, error messages
and stacks, and in logs at level Debug the request's headers with the caller's address. `redactFields` applies to the attributes of log lines, not to
traces. `tracing: { executionSpans: false }` leaves the subject, the resource addresses and the errors of calls out of the
traces, and `logging: { includeStacks: false }` the stacks out of the logs. `exportFromEnv: false` keeps the traces in, and
taking the `otlp` sink out keeps the logs in. For traces the Worker needs `@opentelemetry/sdk-trace` alone: `frontmcp build --target cloudflare` bundles it
when it is installed, and an entry of your own calls `registerOptionalModule('@opentelemetry/sdk-trace', sdkTrace)`.

**Verify:** the startup log shows `observability: exporting traces over OTLP to <endpoint>` (nothing with
`exportFromEnv: false`).

#### BC2-049: The Anthropic adapter keeps a thinking model's thinking blocks

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-049-the-anthropic-adapter-keeps-a-thinking-models-thinking-blocks)

**Applies when:** an agent or code uses the Anthropic adapter: `rg -n "AnthropicAdapter|provider:\s*['\"]anthropic"`.

**Change:** a thinking model's `thinking` blocks are kept and sent back with the tool results, and a request refused
because of `temperature` is sent again without it. Nothing to change, unless code relies on that refusal failing the
call:

```ts
llm: { provider: 'anthropic', model, apiKey, temperature: 0.2, keepThinking: false }
```

**Verify:** the agent tests pass.

#### BC2-050: Ready workflow steps start without waiting for their batch

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-050-ready-workflow-steps-start-without-waiting-for-their-batch)

**Applies when:** a `@Workflow` has steps that rely on the order of the batches, not on `dependsOn`: `rg -n -A12 '@Workflow\('`.

**Change:** a step now starts as soon as the steps it depends on are done. Give a step that must wait for another a
`dependsOn` naming it, or keep the 1.x batches with `startStepsWhenReady: false` on the workflow.

```ts
@Workflow({ name: 'export', steps: [{ id: 'fast', jobName: 'fast' }, { id: 'follow', jobName: 'follow', dependsOn: ['fast'] }] })
```

**Verify:** the workflow tests pass, with the same step results and run outcome.

#### BC2-051: Optional parts of @frontmcp/sdk are optional peer dependencies

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-051-optional-parts-of-frontmcpsdk-are-optional-peer-dependencies)

**Applies when:** the server uses a `cron` schedule (a duty or workflow), Redis storage (`redis` config, `REDIS_URL` or
`REDIS_HOST`), or `skills/search`, and package.json doesn't list `croner`, `ioredis` or `vectoriadb`:

```bash
rg -n "cron\s*:|redis\s*:|REDIS_URL|REDIS_HOST|skills/search|searchSkills"
rg -n -g 'package.json' '"(croner|ioredis|vectoriadb)"'
```

**Change:** add the ones the server uses to your own `dependencies`.

```bash
npm i croner ioredis vectoriadb   # only the ones you use
```

**Verify:** after `rm -rf node_modules && npm install`, the server starts, and a scheduled run, a Redis-backed session
and a skill search work; no `MISSING_PACKAGE` or `ioredis is required` error.

#### BC2-056: CodeCall's and the dashboard's tools are named with .

**Package:** `@frontmcp/plugin-codecall, @frontmcp/plugin-dashboard` | **Severity:** high | **Automatic fix:** `plugin-tool-names` | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-056-codecalls-and-the-dashboards-tools-are-named-with-)

**Applies when:** the project uses CodeCall or the dashboard and names their tools with `:` anywhere: tests, clients,
allow-lists, approval or budget rules, system prompts, skill instructions, docs:

```bash
rg -nP 'codecall:(search|describe|execute|invoke|searchSkills|searchKnowledge|resume|status|cancel|keep|recall)(?![:\w])|dashboard:(graph|list-tools|list-resources)'
```

**Change:** `frontmcp upgrade` (`plugin-tool-names`) rewrites each TypeScript or JavaScript string that is exactly one
of these names. Change the strings and templates it listed (a prompt, say), and Markdown, JSON and YAML, by hand.
Provider names (`codecall:config`) and audit events (`codecall:execution:start`) keep their `:`. A run paused before the
upgrade that names another tool by a 1.x `owner:name` isn't resumed: run its script again.

```ts
// 2.0
await mcp.tools.call('codecall.execute', { script });
```

**Verify:** the search finds nothing, `tools/list` shows `codecall.search`, `codecall.describe`, `codecall.execute` and
the others, and the dashboard page loads its graph.

#### BC2-057: Entry schemas take any Standard Schema or JSON Schema, and parseInput() is async

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-057-entry-schemas-take-any-standard-schema-or-json-schema-and-parseinput-is-async)

**Applies when:** code calls `parseInput()` on a tool, job or agent entry, reads `tool.inputSchema` or
`metadata.inputSchema` as a Zod raw shape (passes it to `z.object()`), or uses the cache plugin's `ValidatedInputs`:
`rg -n 'parseInput\(|\.inputSchema\b|ZodRawShape|ValidatedInputs'`. Tools declared with Zod need no change.

**Change:** `await` `parseInput()` (and `ValidatedInputs`); narrow `inputSchema` before reading it as a raw shape, or
read the listed JSON Schema with `getInputJsonSchema()`.

```ts
// 1.x
const args = tool.parseInput({ name: 'forecast', arguments: { city: 'Paris' } });
// 2.0
const args = await tool.parseInput({ name: 'forecast', arguments: { city: 'Paris' } });
const listed = tool.getInputJsonSchema();
```

**Verify:** the type-check passes.

#### BC2-070: Connect links open only in a browser signed in as their user

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-070-connect-links-open-only-in-a-browser-signed-in-as-their-user)

**Applies when:** the server is in `local` or `remote` mode and users connect credentials through connect links
(`authProvidersVault` providers with a `connect` page, or `this.credentials`), and some users never sign in to the
server in a browser (client-credentials tokens, tokens from `additionalIssuers`), or tests open connect links over
plain HTTP: `rg -n "mode:\s*['\"](local|remote)|authProvidersVault|this\.credentials|/oauth/connect"`.

**Change:** a connect link now opens only in a browser signed in to the server as the link's user. Nothing to change
where users open links in the browser they signed in with. For users who never sign in in a browser, and for tests:

```ts
auth: { mode: 'local', connect: { requireSignedInBrowser: false } }
```

A test can instead sign in with the cookie jar it opens the link with. During a rolling upgrade a link made by a 1.x
instance fails on a 2.0 one, and the reverse: the user runs the tool again.

**Verify:** a connect link opened in a private window answers 403 `signed_in_browser_required`, and the same link works
in the browser the user signed in with.

#### BC2-071: Global authProviders credentials are independent of the caller

**Package:** `@frontmcp/auth` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-071-global-authproviders-credentials-are-independent-of-the-caller)

**Applies when:** an `authProvidersVault` provider has `scope: 'global'`, and its `factory` or `refresh` reads the
caller (`userSub`, `userEmail`, `userName`, `userKey`, `sessionId`), or a tool calls `refresh(name)` or
`get(name, { forceRefresh: true })` on it: `rg -n "scope:\s*['\"]global|forceRefresh|authProviders\.refresh\("`.

**Change:** a global provider gets no caller. A factory that needs the caller becomes `scope: 'user'` (or
`'session'`); a real server credential reads its secret from the environment. A global provider that tools refresh
(after a 401) sets `refreshableByCaller: true`. A factory that reads `ctx.sessionId` handles `undefined`.

```ts
// 2.0
{ name: 'crm', scope: 'user', loading: 'lazy', factory: async ({ userSub }) => ({ type: 'bearer', token: await tokenOf(userSub) }) }
{ name: 'search', scope: 'global', loading: 'lazy', refreshableByCaller: true, factory: async () => ({ type: 'bearer', token: await mintSearchToken() }) }
```

**Verify:** the type-check passes, and a tool that refreshes a global provider without `refreshableByCaller` throws
`CREDENTIAL_CHANGE_REFUSED` while the stored credential stays.

#### BC2-072: Credentials stay out of tool results, and serialize redacted

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-072-credentials-stay-out-of-tool-results-and-serialize-redacted)

**Applies when:** a tool returns, throws or logs a value it read with `this.authProviders.get()`, `getMany()`,
`headers()` or `refresh()`, or code serializes a resolved credential (`JSON.stringify(resolved.credential)` for a cache
key): `rg -n 'authProviders\.(get|getMany|headers|refresh)\('` and look at what each tool does with the result.

**Change:** such values now reach the client and logs as `[REDACTED]`. Send credentials with
`this.fetch(url, { credentials: { provider } })` or `headers()`, and keep them out of results and errors. Hash a spread
copy (`{ ...resolved.credential }`) where you built a key from one. A server whose tools must answer with a credential
(a token-minting tool) sets `authProvidersVault: { redactToolResults: false }`.

```ts
// 2.0: send the credential instead of returning it
const response = await this.fetch('https://api.github.com/user', { credentials: { provider: 'github' } });
return await response.json();
```

**Verify:** a tool that returns a credential it read answers `[REDACTED]` and the server logs one warning naming the
tool and the provider; the other tools' tests pass.

#### BC2-073: Credential factory, refresh and source errors are logged and answered without their message

**Package:** `@frontmcp/auth` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-073-credential-factory-refresh-and-source-errors-are-logged-and-answered-without-their-message)

**Applies when:** code catches what `this.authProviders.get()`, `headers()`, `revoke()`, `revokeAll()` or
`this.fetch(url, { credentials })` throw and reads the factory's or the source's own error (its class, message or a
property), or a test pins a factory's message in a tool's answer: `rg -n -B2 -A8 'authProviders\.|credentials\s*:'`
around `catch`.

**Change:** those calls now throw `CredentialProviderFailedError` (`CREDENTIAL_PROVIDER_FAILED`) with `provider`,
`stage` and `failure` (`{ name, code, status }`), and its message names only the provider. Handle upstream detail inside
the factory. To read the original messages while debugging, run with `FRONTMCP_LOG_LEVEL=debug`.

```ts
// 2.0
try {
  await this.authProviders.get('crm');
} catch (error) {
  if (error instanceof CredentialProviderFailedError && error.failure.status === 401) this.fail('Reconnect the CRM');
  throw error;
}
```

**Verify:** the type-check passes, and a tool whose factory throws answers
`The credential of auth provider "<name>" could not be loaded (error ID: ...)`.

#### BC2-074: revokeAll() and deleteUser() find credentials through a per-caller index

**Package:** `@frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-074-revokeall-and-deleteuser-find-credentials-through-a-per-caller-index)

**Applies when:** you removed providers from `authProvidersVault.providers` while 1.x kept credentials for them in a
shared store (Redis, SQLite), a script lists `authproviders:*` keys, or code switches over `CredentialUseType` or
`CredentialFailureStage`: `rg -n 'authproviders:|CredentialUseType|CredentialFailureStage'`, and
`git log -p -S'authProvidersVault'` for removed providers.

**Change:** `revokeAll()` and `deleteUser()` now find credentials through a per-caller index. For removed providers,
set `authProvidersVault: { legacyKeyScan: true }` until their 1.x credentials expire (the longest `storedTtl`, else
`defaultCacheTtl`), then remove it. Scripts skip keys ending in `#index` (sets on Redis). A switch handles
`'revoke'` (`CredentialFailureStage`) and `'revoke-error'` (`CredentialUseType`).

**Verify:** `revokeAll()` for a test user removes their credentials, and on Redis `MONITOR` shows
`SMEMBERS ...#index` and no `SCAN`.

#### BC2-075: authProviders provider names can't hold ":"

**Package:** `@frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-075-authproviders-provider-names-cant-hold-)

**Applies when:** a provider name in `authProvidersVault.providers`, or in a tool's `authProviders`, holds `:`:
`rg -n "name:\s*['\"][^'\"]*:[^'\"]*['\"]"` near `authProvidersVault` and `authProviders`.

**Change:** rename the provider everywhere (`crm:eu` to `crm-eu`); its users connect it again. Where the names stood
for several accounts of one service, use one provider with `connections: true` and name the connection.

```ts
// 2.0
@FrontMcp({ authProvidersVault: { providers: [{ name: 'crm', scope: 'user', loading: 'lazy', connections: true, factory }] } })
const eu = await this.authProviders.get('crm', { connection: 'eu' });
```

**Verify:** the server starts (a name with `:` stops it with `a provider name cannot hold ":"`).

#### BC2-076: Browser key records in IndexedDB are encrypted at rest

**Package:** `@frontmcp/utils` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-076-browser-key-records-in-indexeddb-are-encrypted-at-rest)

**Applies when:** a browser app calls `createKeyPersistence()` with `type: 'auto'` or `'indexeddb'`, builds a
`KeyPersistence` on `new IndexedDBStorageAdapter()`, reads `frontmcp:keys:*` from IndexedDB itself, or is served over
plain `http://` other than localhost: `rg -n 'createKeyPersistence\(|IndexedDBStorageAdapter|frontmcp:keys:'`.

**Change:** nothing for a page over HTTPS: its first 2.0 load encrypts the 1.x records. Over plain `http://`, pass
`encryptionKey` (32 bytes kept outside browser storage) or serve over HTTPS. Read keys through
`createKeyPersistence()`, and give an `IndexedDBStorageAdapter` that holds keys an `encryptionKey`.

```ts
// 2.0, over plain http://
const keys = await createKeyPersistence({ type: 'indexeddb', encryptionKey });
```

**Verify:** after one page load, the `frontmcp` database's `kv` store holds only `frontmcp:keys-v2:*` entries with an
empty `v` and an `_enc` field, and the page still reads its keys.

#### BC2-080: A DPoP-bound access token is never accepted as a bearer token

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-080-a-dpop-bound-access-token-is-never-accepted-as-a-bearer-token)

**Applies when:** the server is in `transparent`, `local` or `remote` mode and the identity provider issues
DPoP-bound access tokens for it (their payload has `cnf.jkt`). Decode a token a client gets for this server and look
for `cnf`; or ask the owner how the provider is configured.

**Change:** such a token is now accepted only with the `DPoP` scheme and a proof. Set `auth.dpop` and have clients send
proofs (`dpopFetch()` from `@frontmcp/auth`), or configure the provider to issue bearer tokens for this server.

```ts
auth: { mode: 'transparent', provider: 'https://auth.example.com', dpop: {} }
```

**Verify:** a request with a bound token sent as `Bearer` gets 401 `invalid_token`; with `DPoP` and a proof, it is
served.

#### BC2-110: An authorities refusal names the entry only

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-110-an-authorities-refusal-names-the-entry-only)

**Applies when:** a client or test reads `deniedBy`, `denial`, `entryType` or `entryName` from an `AUTHORITY_DENIED`
answer, or expects a `completion/complete` the caller's `authorities` refuse to fail:
`rg -n 'deniedBy|denial|entryType|entryName|AUTHORITY_DENIED'`.

**Change:** the answer now names the entry only (`Access denied to Tool "<name>"`), with `requiredScopes` when
`authorities.scopeMapping` names them; the reason is in the server log. An `@Agent`'s model reads a refused tool of
the agent the same way. A refused completion answers `{ completion: { values: [] } }`. Read `requiredScopes`, or
nothing.

**Verify:** the authorities tests pass, and a refused call's `_meta` has `code` and no `deniedBy`.

#### BC2-120: A cancelled CodeCall run answers RUN_CANCELLED

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-120-a-cancelled-codecall-run-answers-run_cancelled)

**Applies when:** the project uses CodeCall and a client or test reads `RUN_NOT_PAUSED` to tell that a run was
cancelled: `rg -n 'RUN_NOT_PAUSED'`.

**Change:** read `RUN_CANCELLED` (410) there. `RUN_NOT_PAUSED` now means only that the run is being resumed, went on, or
ended.

**Verify:** cancel a paused run, then call `codecall.resume` with its `runId`: `_meta.code` is `RUN_CANCELLED`.

#### BC2-130: CORS preflights run through the http:request flow

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-130-cors-preflights-run-through-the-httprequest-flow)

**Applies when:** a hook on an `http:request` stage that runs before the transports (`traceRequest`, `checkIpFilter`,
`checkContentType`, `relayToSessionOwner`, `acquireQuota`) or on `audit` or `metrics` assumes a POST, `throttle.global`
is tight and browsers call the server, or the server needs per-tenant CORS origins: `rg -n "http:request|throttle\s*:"`.

**Change:** CORS preflights (`OPTIONS`) now run through those stages. A hook that assumes a POST checks
`ctx.rawInput.request.method`. Raise `throttle.global` if preflights push browser clients over it. A per-tenant origin
list goes in a `Did('resolveCors')` hook.

```ts
const HttpHook = FlowHooksOf('http:request');
@HttpHook.Did('resolveCors')
allowTenant(ctx: FlowCtxOf<'http:request'>) {
  const answer = ctx.state.corsPreflight;
  const origin = ctx.rawInput.request.headers['origin'];
  if (answer && typeof origin === 'string' && tenantOrigins.has(origin)) answer.headers['Access-Control-Allow-Origin'] = origin;
}
```

**Verify:** a preflight from an allowed origin gets 204 with the same `Access-Control-*` headers as in 1.x, and the
hooks' tests pass.

#### BC2-140: A prompt's arguments take a schema, and parseArguments() is async

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-140-a-prompts-arguments-take-a-schema-and-parsearguments-is-async)

**Applies when:** code calls a prompt entry's `parseArguments()` or `PromptEntry.create()`: `rg -n 'parseArguments\(|PromptEntry'`.
Prompts declared with `arguments` need no change.

**Change:** `await` `parseArguments()`, which returns `Record<string, unknown>`, and pass `Record<string, unknown>` to
`create()`.

```ts
// 2.0
const args = await prompt.parseArguments({ city: 'Paris' });
```

**Verify:** the type-check passes.

#### BC2-141: Resource templates take paramsSchema, and ResourceEntry has parseParams()

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-141-resource-templates-take-paramsschema-and-resourceentry-has-parseparams)

**Applies when:** a class extends `ResourceEntry` itself: `rg -n 'extends ResourceEntry'`. Templates declared with
`@ResourceTemplate` need no change.

**Change:** implement the new abstract `parseParams(params)`; returning the parameters keeps 1.x.

```ts
// 2.0
async parseParams(params: Record<string, string>) { return params; }
```

**Verify:** the type-check passes.

#### BC2-142: this.elicit() takes any schema, and a form is a flat object

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-142-thiselicit-takes-any-schema-and-a-form-is-a-flat-object)

**Applies when:** a tool calls `this.elicit()` with a form that nests an object field, or whose root isn't an object:
`rg -n -A3 'elicit\('`.

**Change:** a form is a flat object: flatten a nested object into fields of its own, or ask twice.

```ts
// 1.x
await this.elicit('Where to?', z.object({ address: z.object({ city: z.string() }) }));
// 2.0
await this.elicit('Where to?', z.object({ city: z.string(), street: z.string() }));
```

**Verify:** the elicitation tests pass, with no `ENTRY_SCHEMA_INVALID`.

#### BC2-150: ToolContext has a files member

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-150-toolcontext-has-a-files-member)

**Applies when:** a tool class declares its own `files` field, getter or method:
`rg -n '^\s*(private|protected|public|readonly|\s)*(get\s+)?files\s*[=:(]'` in classes that extend `ToolContext`.
`input.files` is not affected.

**Change:** rename the member (`fileStore`, `attachments`). `this.files` is now the MCP files extension's view of the
call.

```ts
// 1.x
private files = this.get(FileStore);
// 2.0
private fileStore = this.get(FileStore);
```

**Verify:** the type-check passes.

#### BC2-151: A session's Remember memory ends with the session, and an ended anonymous session stays ended

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-151-a-sessions-remember-memory-ends-with-the-session-and-an-ended-anonymous-session-stays-ended)

**Applies when:** the project uses `RememberPlugin` and a tool reads `session`-scope memory after the client ended the
session, a client re-sends `initialize` with the id of an anonymous session it ended, or a provider has a method named
`onSessionEnd`: `rg -n 'RememberPlugin|this\.remember|onSessionEnd'`.

**Change:** a session's end now erases its `session` memory, also when the server that holds the session releases it as
idle or expired; only what a stopped server held, or a stored record that expired with no server holding its session,
keeps its TTL. An ended anonymous session id gets a new session.
Store what must outlive a session in `user` scope; have the client use the session id `initialize` answers; rename an
`onSessionEnd` method that isn't meant to run when a session ends (FrontMCP now calls it).

**Verify:** store a value, `DELETE` the session (204), then `initialize` with the same id: an anonymous session gets a
new id and the value is gone.

#### BC2-152: An empty VAULT_SECRET is unset, and VaultEncryption requires a pepper

**Package:** `@frontmcp/auth` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-152-an-empty-vault_secret-is-unset-and-vaultencryption-requires-a-pepper)

**Applies when:** an environment file or manifest sets `VAULT_SECRET` (or `JWT_SECRET`) to an empty value, or code calls
`new VaultEncryption()` or `createEncryptedVault()` without a `pepper`:

```bash
rg -n -uu -g '!node_modules' '^\s*(VAULT_SECRET|JWT_SECRET)=\s*$'
rg -n 'new VaultEncryption\(|createEncryptedVault\('
```

**Change:** remove the empty lines or give them a value (the owner's secret); pass a non-empty pepper. Credentials a 1.x
server stored with an empty pepper are not read: their owners connect again.

```ts
// 2.0
const encryption = new VaultEncryption({ pepper: process.env.VAULT_SECRET! });
const { vault } = createEncryptedVault(redis, { pepper: process.env.VAULT_SECRET! });
```

**Verify:** the type-check passes, and the server starts without `AuthInvalidInputError`.

#### BC2-153: A session store with enableSigning requires a signing secret in every environment

**Package:** `@frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-153-a-session-store-with-enablesigning-requires-a-signing-secret-in-every-environment)

**Applies when:** a `RedisSessionStore` or `UpstashSessionStore` has `security.enableSigning: true`, tests included, and
neither `security.signingSecret` nor `MCP_SESSION_SECRET` is set there: `rg -n 'enableSigning|MCP_SESSION_SECRET|signingSecret'`.

**Change:** set `MCP_SESSION_SECRET` (`openssl rand -hex 32`, the owner's secret) or `security.signingSecret` wherever
signing is on, in every environment. Sessions signed by 1.x with the built-in key start again.

```ts
new RedisSessionStore({
  host: 'redis',
  security: { enableSigning: true, signingSecret: process.env.MCP_SESSION_SECRET },
});
```

**Verify:** the server and the tests start without `SESSION_SECRET_REQUIRED`.

#### BC2-154: The Remember tools write global memory only when tools.global.write allows it

**Package:** `@frontmcp/plugin-remember` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-154-the-remember-tools-write-global-memory-only-when-toolsglobalwrite-allows-it)

**Applies when:** `RememberPlugin.init()` turns on `tools.enabled`, and callers store or forget memory with
`scope: 'global'` through `remember_this` or `forget`: `rg -n -A6 'RememberPlugin\.init\('`, `rg -n "scope:\s*['\"]global"`.

**Change:** nobody writes `global` memory through the tools unless you say who may. Ask the owner; then:

```ts
RememberPlugin.init({ tools: { enabled: true, global: { write: 'authenticated' } } }); // or 'any', as 1.x
```

Or write shared values from a tool of your own with `this.remember.set(key, value, { scope: 'global' })`.

**Verify:** `remember_this` with `scope: 'global'` answers as configured (`REMEMBER_SCOPE_NOT_ALLOWED` for a caller not
allowed), and `recall` with `scope: 'global'` still answers.

#### BC2-155: publicAccess covers resources

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-155-publicaccess-covers-resources)

**Applies when:** `publicAccess` lists its `tools` (not `'all'`) on a server whose anonymous callers read resources:
`rg -n -A4 'publicAccess'`.

**Change:** anonymous callers now read, list and subscribe to only the resources `publicAccess.resources` lists, and
`resources` left out follows `tools` (none when `tools` is a list). Which resources are public is the owner's decision:

```ts
auth: { mode: 'public', publicAccess: { tools: ['search'], resources: ['docs://readme', 'catalog://{sku}'] } } // or resources: 'all', as 1.x
```

**Verify:** an anonymous `resources/read` of a listed resource answers, and of an unlisted one answers `-32003`
`PUBLIC_ACCESS_DENIED`.

#### BC2-156: @frontmcp/nx needs Nx 23 or later

**Package:** `@frontmcp/nx` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-156-frontmcpnx-needs-nx-23-or-later)

**Applies when:** the workspace uses `@frontmcp/nx` on Nx 22 or earlier: `rg -n -g 'package.json' '"(nx|@nx/devkit|@frontmcp/nx)"\s*:'`.

**Change:** move the workspace to Nx 23, then 24, before installing `@frontmcp/nx` 2.0 (npm refuses it next to Nx 22):

```bash
npx nx migrate 23 && npx nx migrate --run-migrations
npx nx migrate 24 && npx nx migrate --run-migrations
```

Nx 24's migrations rewrite targets that use the removed `@nx/jest:jest`, `@nx/webpack:webpack` and `@nx/vite:build`
executors. Commit the Nx move on its own.

**Verify:** `npm install` reports no `ERESOLVE` for `@frontmcp/nx`, and `npx nx run-many -t build test` passes.

#### BC2-158: Jest compiles entities, which @frontmcp/uipack loads

**Package:** `@frontmcp/uipack` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-158-jest-compiles-entities-which-frontmcpuipack-loads)

**Applies when:** a Jest config of your own (not `frontmcp test`, `preset: '@frontmcp/testing'`,
`@frontmcp/testing/jest-preset-unit` or a generated `@frontmcp/nx` config) has `transformIgnorePatterns`, and specs load
`@frontmcp/sdk` or `@frontmcp/uipack` in process: `rg -n 'transformIgnorePatterns'`.

**Change:** `entities` is ESM-only in 2.0: let Jest compile it next to `jose`, with a `transform` that matches `.js`.

```js
// 2.0, jest.config.js
module.exports = {
  transformIgnorePatterns: ['node_modules[/\\\\](?!.*node_modules[/\\\\])(?!(jose|entities)[/\\\\])'],
};
```

**Verify:** the specs run without `SyntaxError: Cannot use import statement outside a module` in
`node_modules/entities`.

#### BC2-159: The flow renderer needs @xyflow/react 13

**Package:** `@frontmcp/ui, @frontmcp/plugin-dashboard` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-159-the-flow-renderer-needs-xyflowreact-13)

**Applies when:** the project installs `@xyflow/react` 12, or overrides the dashboard plugin's `cdn.xyflow` or
`cdn.xyflowCss` with a 12 URL: `rg -n '@xyflow/react|xyflow'`.

**Change:** `npm i @xyflow/react@^13`, and move a `cdn` override to 13. Your own React Flow code follows React Flow's
13 migration guide.

**Verify:** `npm install` reports no peer conflict for `@xyflow/react`, and a flow renders as before.

#### BC2-160: The PDF renderer takes react-pdf 11 on React 19

**Package:** `@frontmcp/ui` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-160-the-pdf-renderer-takes-react-pdf-11-on-react-19)

**Applies when:** the project installs `react-pdf`: `rg -n -g 'package.json' '"react-pdf"'`.

**Change:** the peer is `^11.0.0` (BC2-204). On React 19, `npm i react-pdf@^11`; on React 18, `npm uninstall react-pdf`, and the
renderer loads react-pdf 9 from esm.sh.

**Verify:** a PDF renders as before.

#### BC2-161: Complex YAML keys and !!set are refused on js-yaml 5

**Package:** `@frontmcp/sdk, @frontmcp/adapters, frontmcp` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-161-complex-yaml-keys-and-set-are-refused-on-js-yaml-5)

**Applies when:** a YAML file FrontMCP reads (a `config.yml` ConfigPlugin loads, SKILL.md frontmatter, a Skilled
OpenAPI overlay in YAML, a `frontmcp eval` suite) has a complex key, a `!!set` or a `0b` number:

```bash
rg -n -g '*.yml' -g '*.yaml' -g '*.md' '^\s*\?\s|^\s*\[[^]]*\]\s*:|!!set|:\s*0b[01]+\s*$'
```

**Change:** write a complex key as a string key or a nested mapping, a set as a list, and a binary number in decimal or
`0x` hex.

```yaml
# 1.x
flags: !!set { beta, audit }
# 2.0
flags: [beta, audit]
```

**Verify:** the server starts with no YAML error, and `skills/list` lists every skill (a refused frontmatter leaves a
skill without its fields).

#### BC2-162: A scaffolded project lists the frontmcp CLI in devDependencies

**Package:** `frontmcp, @frontmcp/nx` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-162-a-scaffolded-project-lists-the-frontmcp-cli-in-devdependencies)

**Applies when:** never for an existing project: `frontmcp create` now puts the `frontmcp` CLI in `devDependencies`,
and existing projects are not changed.

**Change:** nothing. Moving `frontmcp` to `devDependencies` (`npm i -D frontmcp`) trims production installs, unless a
production process runs the `frontmcp` command; do it only when the owner asks.

**Verify:** nothing to check.

#### BC2-163: @modelcontextprotocol/client is an optional peer: install it to connect

**Package:** `@frontmcp/sdk, @frontmcp/protocol` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-163-modelcontextprotocolclient-is-an-optional-peer-install-it-to-connect)

**Applies when:** code calls `connect()`, `connectOpenAI()`, `connectClaude()`, `connectLangChain()`,
`connectVercelAI()` or `server.connect()` on a `create()` server, has `App.remote()` or `Agent.remote()` apps, uses
`McpClient` without `@frontmcp/testing`, imports `@modelcontextprotocol/node`, or a bundler builds the SDK for a
browser or a Worker without `@frontmcp/react` or `@frontmcp/edge`:

```bash
rg -n '\bconnect(OpenAI|Claude|LangChain|VercelAI)?\(|\.connect\(|App\.remote\(|Agent\.remote\(|@modelcontextprotocol/node|McpClientConnection'
```

**Change:** add the MCP client at the range FrontMCP takes:

```bash
npm i @modelcontextprotocol/client@^2.5.0
```

Code that imported `@modelcontextprotocol/node` through FrontMCP installs it itself. Code that calls other `Client`
methods on `McpClientConnection.client` (now typed `McpRemoteClient`) narrows it.

**Verify:** the server starts and the remote apps load; `connect()` runs without `MISSING_PACKAGE` naming
`@modelcontextprotocol/client`; a browser or Worker build resolves it.

#### BC2-164: A scaffolded project no longer depends on @frontmcp/adapters

**Package:** `frontmcp` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-164-a-scaffolded-project-no-longer-depends-on-frontmcpadapters)

**Applies when:** the project imports `OpenapiAdapter` and its package.json lists no package that has it. An existing
project keeps the dependency it has; only projects created with 2.0 leave it out:

```bash
rg -n '@frontmcp/(adapters|adapter-openapi)'
```

**Change:** `npm i @frontmcp/adapter-openapi`, and import `OpenapiAdapter` from it. `@frontmcp/adapters` is deprecated
(BC2-380).

**Verify:** the type-check passes (no `Cannot find module` naming either package).

#### BC2-165: Managed edge mode loads @frontmcp/plugin-skilled-openapi through managed.loadPlugin

**Package:** `@frontmcp/edge` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-165-managed-edge-mode-loads-frontmcpplugin-skilled-openapi-through-managedloadplugin)

**Applies when:** a Worker calls `createEdgeMcp()` with `managed`: `rg -n -A6 'createEdgeMcp\('`.

**Change:** install the plugin and load it from the Worker's entry. A Worker without `managed` needs nothing.

```bash
npm i @frontmcp/plugin-skilled-openapi
```

```ts
export default createEdgeMcp({
  info,
  apps: [],
  managed: {
    loadPlugin: () => import('@frontmcp/plugin-skilled-openapi'),
    endpoint,
    authToken,
    expectedAudience,
    jwksUrl,
    expectedIssuer,
    trustedKeys,
  },
});
```

**Verify:** `wrangler deploy --dry-run` (or the project's build) resolves the plugin, and the first request answers
without `createEdgeMcp(managed)` errors.

#### BC2-166: frontmcp install skips unconfirmed native addons without a terminal

**Package:** `frontmcp` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-166-frontmcp-install-skips-unconfirmed-native-addons-without-a-terminal)

**Applies when:** CI or a script runs `frontmcp install` without a terminal for an app whose manifest lists native
addons other than `better-sqlite3`, or passes `--confirm-addons`: `rg -n -uu -g '!node_modules' 'frontmcp install|--confirm-addons'`.

**Change:** pass `--yes` where the addons are needed (it also answers the setup questions with their defaults), and
remove `--confirm-addons`, which has no effect.

```bash
frontmcp install @acme/image-app --yes
```

**Verify:** the CI install log lists the addons as installed, with no notice naming `--confirm-addons`.

#### BC2-167: The Redis clients @frontmcp/utils and @frontmcp/auth return are typed FrontMcpRedisClient, not ioredis's Redis

**Package:** `@frontmcp/utils, @frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-167-the-redis-clients-frontmcputils-and-frontmcpauth-return-are-typed-frontmcpredisclient-not-iorediss-redis)

**Applies when:** code calls an ioredis command that `FrontMcpRedisClient` doesn't have (`hset`, `multi`, ...) on the
client of `RedisStorageAdapter.getClient()`, `RedisSessionStore.getRedisClient()` or `createRedisConnection().client`:
`rg -n 'getClient\(\)|getRedisClient\(\)|createRedisClient\(|createRedisConnection\('`.

**Change:** narrow the client to ioredis's `Redis` first; the object is the same.

```ts
// 2.0
import type { Redis } from 'ioredis';

const redis = adapter.getClient() as Redis | undefined;
await redis?.hset('user:1', 'name', 'Ada');
```

**Verify:** the type-check passes.

#### BC2-168: @frontmcp/storage-sqlite's databases are typed SqliteDatabase, not better-sqlite3's Database

**Package:** `@frontmcp/storage-sqlite` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-168-frontmcpstorage-sqlites-databases-are-typed-sqlitedatabase-not-better-sqlite3s-database)

**Applies when:** code calls a better-sqlite3-only member (`pluck()`, `iterate()`, `bind()`, `backup()`, `function()`)
on a database from `@frontmcp/storage-sqlite` (`openDatabase()`, `SqliteConnection#db`, `getDatabase()`,
`loadBetterSqlite3()`): `rg -n 'getDatabase\(\)|openDatabase\(|loadBetterSqlite3\(|SqliteConnection'`.

**Change:** narrow to better-sqlite3's `Database` first, on a server that runs on `better-sqlite3`.

```ts
// 2.0
import type Database from 'better-sqlite3';

const count = (store.getDatabase() as Database.Database).prepare('SELECT count(*) FROM kv').pluck().get();
```

**Verify:** the type-check passes.

#### BC2-169: A Worker gets the browser IncomingMessage and HttpServerResponse classes

**Package:** `@frontmcp/protocol` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-169-a-worker-gets-the-browser-incomingmessage-and-httpserverresponse-classes)

**Applies when:** your own Worker code treats `IncomingMessage` or `HttpServerResponse` from `@frontmcp/protocol` as
`node:http`'s (an `instanceof` against `node:http`, a Node method on them): `rg -n 'IncomingMessage|HttpServerResponse'`.

**Change:** import `node:http` there yourself, with a compatibility date of 2025-08-15 or later. Node servers are not
affected.

**Verify:** the Worker builds (`wrangler deploy --dry-run`) and its tests pass.

#### BC2-170: Local and remote mode on a routable bind need a configured server address

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-170-local-and-remote-mode-on-a-routable-bind-need-a-configured-server-address)

**Applies when:** the server is in `local` or `remote` mode, listens on a routable address (`FRONTMCP_BIND_ADDRESS=all`,
`security.bindAddress`, a distributed build), and sets none of `FRONTMCP_PUBLIC_URL`, `FRONTMCP_PUBLIC_HOST`,
`auth.local.issuer`, `auth.expectedAudience`, `http.security.dnsRebindingProtection.allowedHosts` or
`FRONTMCP_ALLOWED_HOSTS`:
`rg -n -uu -g '!node_modules' 'FRONTMCP_BIND_ADDRESS|bindAddress|FRONTMCP_PUBLIC_URL|FRONTMCP_PUBLIC_HOST|issuer|expectedAudience|allowedHosts|FRONTMCP_ALLOWED_HOSTS'`.
1.15.5 logs `no server address is configured` at startup.

**Change:** configure the address clients use (the owner's URL), the same on every replica:

```bash
FRONTMCP_PUBLIC_URL=https://mcp.example.com   # http://localhost:3000 for a container you reach on your machine
```

**Verify:** the server starts (without it: `SERVER_ADDRESS_REQUIRED`), and a sign-in's access token has that URL as its
`iss`.

#### BC2-172: A --target vercel build fails when its runtime dependencies do not install

**Package:** `frontmcp` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-172-a---target-vercel-build-fails-when-its-runtime-dependencies-do-not-install)

**Applies when:** the project builds with `frontmcp build --target vercel`: `rg -n -uu -g '!node_modules' 'target\s+vercel|--target=vercel|target:\s*['\"]vercel'`.

**Change:** a runtime dependency (`esbuild`, `@swc/core`, `openai`, `@anthropic-ai/sdk`) that npm can't install in the
function now fails the build. Run the build once on 1.15.5 and fix each `Could not install` warning: a version the
registry has, registry access for the build machine (`.npmrc`), or remove a dependency the server doesn't use.

**Verify:** `npx frontmcp build --target vercel` exits 0 on 2.0.

#### BC2-173: @frontmcp/plugin-skilled-openapi's optional Enclave and undici peers have version ranges

**Package:** `@frontmcp/plugin-skilled-openapi` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-173-frontmcpplugin-skilled-openapis-optional-enclave-and-undici-peers-have-version-ranges)

**Applies when:** the project installs `@frontmcp/plugin-skilled-openapi` and has `@enclave-vm/ast`,
`@enclave-vm/browser` or `@enclave-vm/core` below 2.21.10, or `undici` outside `^8.14.1` (6.x, 7.x, 8.0 to 8.14.0):

```bash
rg -n -g 'package.json' '"(@frontmcp/plugin-skilled-openapi|@enclave-vm/[^"]+|undici)"\s*:'
npm ls @enclave-vm/core @enclave-vm/ast @enclave-vm/browser undici
```

**Change:** the plugin's optional peers now have ranges, `^2.21.10` and `^8.14.1`, and npm refuses (`ERESOLVE`) a project
that has one outside them (yarn and pnpm warn). `frontmcp upgrade` (Phase 2) already raised the copies a package.json
lists; by hand, move the ones the project has. A project that keeps undici 7 for its own code installs with `npm install --legacy-peer-deps`.

```bash
npm i @enclave-vm/core@^2.21.10 @enclave-vm/ast@^2.21.10 undici@^8.14.1
```

**Verify:** `npm install` reports no `ERESOLVE` or peer warning for `@frontmcp/plugin-skilled-openapi`, and `npm ls`
above shows versions in those ranges.

#### BC2-190: The frontmcp CLI parses its command line with commander 15

**Package:** `frontmcp` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-190-the-frontmcp-cli-parses-its-command-line-with-commander-15)

**Applies when:** `cli.commands` in `frontmcp.config` declares an option as `--no-<name>` and then `--<name>`, or a Jest
spec calls `createProgram()` from `frontmcp`: `rg -n -g 'frontmcp.config.*' -- '--no-'` and `rg -n 'createProgram\('`.

**Change:** commander 15 no longer defaults such an option to `true`: give the `--no-<name>` entry `"default": true`.
In a Jest config of your own, let Jest compile `commander` next to `jose` and `entities` (BC2-158) for a spec that calls
`createProgram()`.

```json
{ "options": [{ "flags": "--no-color", "default": true }, { "flags": "--color" }] }
```

**Verify:** the project command run with neither flag gets the option as `true` (`FRONTMCP_PROJECT_COMMAND` in the
runner shows it), and the Jest spec runs without `SyntaxError: Cannot use import statement outside a module` in
`node_modules/commander`.

#### BC2-191: frontmcp install takes a setup step's default on an empty answer

**Package:** `frontmcp` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-191-frontmcp-install-takes-a-setup-steps-default-on-an-empty-answer)

**Applies when:** apps were installed with `frontmcp install` without `--yes` on 1.x, and their setup has text steps.

**Change:** nothing in code. Enter on an empty text answer now takes the step's default, where 1.x wrote the step's
description. Check each such app's `.env` in `~/.frontmcp/apps/<name>/` for a value that is a step's description, and
answer that step again.

**Verify:** `frontmcp install <app>`, with Enter on an empty text step, writes the step's default to the app's `.env`.

#### BC2-192: A scaffolded project takes the latest toolchain

**Package:** `frontmcp, @frontmcp/nx` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-192-a-scaffolded-project-takes-the-latest-toolchain)

**Applies when:** never for an existing project: `frontmcp create` and the `@frontmcp/nx` generators write the latest
toolchain into new projects only. Apply it to an existing project only when the owner asks to match a new one.

**Change:** nothing. To match a new project: install the versions the full entry lists (`npm i -D typescript@^6.0.3
@types/node@^24.19.5`, ...), run `npx frontmcp init` to set `moduleResolution` for TypeScript 6, and delete `baseUrl`
from an Nx `tsconfig.base.json` whose `paths` start with `./`.

**Verify:** `npx tsc --noEmit` reports no TS5101 or TS5107, and `npx frontmcp build` passes.

#### BC2-195: Redis connections run on ioredis 6

**Package:** `@frontmcp/sdk, @frontmcp/auth, @frontmcp/utils, @frontmcp/plugin-cache, @frontmcp/plugin-remember, @frontmcp/plugin-approval` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-195-redis-connections-run-on-ioredis-6)

**Applies when:** the project lists `ioredis`, or FrontMCP connects to Redis (`redis`, `redis.cluster`, or a Redis
store of the cache, Remember or approval plugin):

```bash
rg -n -g 'package.json' '"ioredis"\s*:'
npm ls ioredis
```

**Change:** `frontmcp upgrade` (Phase 2) already raised an `ioredis` a package.json lists to `^6.2.0`; by hand, move it
to 6. Check your own ioredis code against ioredis's v5 to v6 upgrade notes. FrontMCP's connections now speak RESP3
(`HELLO 3`), falling back to RESP2 on Redis before 6, and reconnect with a backoff of up to 5 s (2 s in 1.x). Behind a proxy that refuses `HELLO`, keep RESP2: pass the client yourself, made with
`protocol: 2`, or, for a Redis Cluster FrontMCP opens, set `protocol: 2` in `redis.cluster.options.redisOptions`.

```bash
npm i ioredis@^6.2.0
```

```ts
// only behind a proxy that refuses HELLO: @FrontMcp({ redis }) with a client that keeps RESP2
import { Redis } from 'ioredis';

const redis = { client: new Redis(process.env.REDIS_URL!, { protocol: 2 }) };
```

**Verify:** `npm ls ioredis` shows 6.x only, the server starts with no Redis connection error, and
`redis-cli CLIENT LIST` shows FrontMCP's connections with `lib-name=ioredis`, `lib-ver=6.x` and `resp=3` (`resp=2`
where you kept RESP2).

#### BC2-196: @frontmcp/sdk no longer names @enclave-vm/core as an optional peer

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-196-frontmcpsdk-no-longer-names-enclave-vmcore-as-an-optional-peer)

**Applies when:** a package.json of the project lists `@enclave-vm/core`:

```bash
rg -n -g 'package.json' '"@enclave-vm/core"\s*:'
rg -n "@enclave-vm/core|plugin-skilled-openapi|plugin-codecall" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** remove it when the second command finds nothing. The SDK does not load it, the CodeCall plugin depends on it
itself, and the Skilled OpenAPI plugin takes it as before (BC2-173).

**Verify:** `npm install` reports no `ERESOLVE`, and the server starts.

#### BC2-200: The LLM adapters take openai 6 or 7 and @anthropic-ai/sdk 0.104 or 1.x

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-200-the-llm-adapters-take-openai-6-or-7-and-anthropic-aisdk-0104-or-1x)

**Applies when:** the project installs `openai` 4 or 5 or `@anthropic-ai/sdk` 0.x, or sets a `temperature` on `AnthropicAdapter` or an
`@Agent` whose `llm.provider` is `'anthropic'`:

```bash
rg -n -g 'package.json' '"(openai|@anthropic-ai/sdk)"\s*:'
rg -n -A6 "AnthropicAdapter|provider:\s*['\"]anthropic" | rg temperature
```

**Change:** `frontmcp upgrade` (Phase 2) already raised an `openai` 4 or 5 a package.json lists to `^6.0.0`, and an
`@anthropic-ai/sdk` 0.30 or 0.78 to `^0.104.0`. Move `openai` to 6 or 7 and `@anthropic-ai/sdk` to 1.x. `@anthropic-ai/sdk` 1.x uses API version 2026-10-21, which refuses
`temperature` on every model: the adapter leaves it out (with `keepThinking: false` the call fails), so remove it from the config. Keep
`@anthropic-ai/sdk` 0.104 where a request needs `temperature`, or calls a Claude 4.6 or older model on Amazon Bedrock. A proxy in front of the
Anthropic API that reads `X-Api-Key` reads `Authorization` instead.

```bash
npm i openai@^7 @anthropic-ai/sdk@^1
```

**Verify:** `npm install` reports no peer conflict for `openai` or `@anthropic-ai/sdk`, and an agent call answers as before.

#### BC2-201: Tracing needs @opentelemetry/sdk-trace 3, not @opentelemetry/sdk-trace-base

**Package:** `@frontmcp/sdk, @frontmcp/observability` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-201-tracing-needs-opentelemetrysdk-trace-3-not-opentelemetrysdk-trace-base)

**Applies when:** the project installs OpenTelemetry JS SDK packages (`@opentelemetry/sdk-trace-base`, `sdk-node`,
`exporter-trace-otlp-http`, `core`, `resources`) next to `@frontmcp/sdk` or `@frontmcp/observability`, or calls `createTestTracer()`:

```bash
rg -n -g 'package.json' '"@opentelemetry/(sdk-trace-base|sdk-node|exporter-trace-otlp-http|core|resources)"'
rg -n 'sdk-trace-base|BasicTracerProvider|createTestTracer'
```

**Change:** `frontmcp upgrade` (Phase 2) already raised the `core`, `resources`, `sdk-node` and `exporter-trace-otlp-http` a
package.json lists to `^3.1.2` and `^0.302.0`. Install `@opentelemetry/sdk-trace` 3 in place of `@opentelemetry/sdk-trace-base`, and move the other packages to SDK 3
(`core` and `resources` 3.x, `sdk-node` and `exporter-trace-otlp-http` 0.300 or later). In your own code, `BasicTracerProvider` becomes
`TracerProvider`, and `SimpleSpanProcessor` and `BatchSpanProcessor` take `{ exporter }`.

```bash
npm uninstall @opentelemetry/sdk-trace-base
npm i @opentelemetry/sdk-trace@^3
```

```ts
// 2.0
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';

const provider = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter: new InMemorySpanExporter() })],
});
```

**Verify:** a development server prints its spans without `could not set up development tracing`, and the specs that use
`createTestTracer()` pass.

#### BC2-202: The pino log sink takes pino 9 or 10

**Package:** `@frontmcp/observability` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-202-the-pino-log-sink-takes-pino-9-or-10)

**Applies when:** the project installs `@frontmcp/observability` and pino 8: `rg -n -g 'package.json' '"pino"\s*:'`.

**Change:** `frontmcp upgrade` (Phase 2) already raised a pino 8 a package.json lists to `^9.0.0`; by hand,
`npm i pino@^10` (or `pino@^9`).

**Verify:** `npm install` reports no peer conflict for `pino`, and the `pino` sink still writes its records.

#### BC2-203: The UI renderers take Mermaid 12, react-player 3 and KaTeX 0.19, and their fallbacks load the latest majors

**Package:** `@frontmcp/ui, @frontmcp/uipack` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-203-the-ui-renderers-take-mermaid-12-react-player-3-and-katex-019-and-their-fallbacks-load-the-latest-majors)

**Applies when:** the project renders content with `@frontmcp/ui` (diagrams, media, math, charts, Markdown, JSX) or `@frontmcp/uipack`
(Mermaid and PDF pages), installs `mermaid`, `react-player` or `katex`, or reads uipack's CDN registry:
`rg -n -g 'package.json' '"(mermaid|react-player|katex)"\s*:'` and `rg -n 'DEFAULT_CDN_REGISTRY|createEsmShResolver|getPackageCDNUrl'`.

**Change:** nothing for the renderers: an installed Mermaid 11 or 13, react-player 2 or KaTeX 0.16 to 0.18 still works, and diagrams keep
Mermaid 11's look. Without the packages, the renderers load Mermaid 12, react-player 3 (which shows a SoundCloud track as a link) and
KaTeX 0.19, and recharts 3, react-markdown 10, Babel 8 and PDF.js 6. Mermaid 12 needs Safari 17.4 or later. uipack's CDN registry
serves React 19.3.1 from esm.sh only, as React 19 has no UMD build.

**Verify:** diagrams, players and math render as before.

#### BC2-204: Peers drop the majors FrontMCP does not test

**Package:** `@frontmcp/ui, @frontmcp/testing, @frontmcp/sdk, @frontmcp/observability` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-204-peers-drop-the-majors-frontmcp-does-not-test)

**Applies when:** the project installs a major a peer range dropped:

```bash
rg -n -g 'package.json' '"(@mui/material|recharts|react-markdown|react-pdf|pdfjs-dist|jest|@jest/globals)"\s*:'
npm ls @mui/material recharts react-markdown react-pdf pdfjs-dist jest @jest/globals
```

**Change:** `frontmcp upgrade` (Phase 2) already raised each package a package.json lists to its minimum; by hand, move
each package the project has to its minimum version or later:

| Package                                       | Dropped          | Minimum                  |
| --------------------------------------------- | ---------------- | ------------------------ |
| `@mui/material` (required by `@frontmcp/ui`)  | 7, 8             | 9.0.0                    |
| `recharts`                                    | 2                | 3.0.0                    |
| `react-markdown`                              | 9                | 10.0.0                   |
| `react-pdf`                                   | 9, 10            | 11.0.0 (React 19)        |
| `pdfjs-dist`                                  | 4                | 6.2.108                  |
| `jest`, `@jest/globals` (`@frontmcp/testing`) | 29               | 30.0.0                   |
| `openai`                                      | 4, 5             | 6.0.0 (BC2-200)          |
| `@anthropic-ai/sdk`                           | 0.x before 0.104 | 0.104.0 (BC2-200)        |
| OpenTelemetry JS SDK                          | 1.x, 2.x         | 3.0.0, 0.300.0 (BC2-201) |
| `pino`                                        | 8                | 9.0.0 (BC2-202)          |

```bash
npm i @mui/material@^9 recharts@^3 react-markdown@^10 pdfjs-dist@^6
npm i react-pdf@^11 # on React 18: npm uninstall react-pdf
npm i -D jest@^30 @jest/globals@^30
```

Code of your own that uses MUI follows MUI's v8 and v9 migration guides.

**Verify:** `npm install` reports no `ERESOLVE` or peer warning for these packages, and the UI and the tests run as before.

#### BC2-205: frontmcp install asks before building a package or installing its local packages

**Package:** `frontmcp` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-205-frontmcp-install-asks-before-building-a-package-or-installing-its-local-packages)

**Applies when:** CI or a script runs `frontmcp install` without a terminal for an app with no prebuilt manifest (a
`frontmcp.config.*` and no `*.manifest.json` in it or its `dist/`), or for a local app whose `package.json` installs
runtime packages from its own folders with `file:`: `rg -n -uu -g '!node_modules' 'frontmcp install'`.

**Change:** pass `--yes` (it also confirms native addons and answers the setup questions with their defaults), or run
`frontmcp build --target node` in the app first and install the result. A source such as `gitlab:owner/repo`, `owner/repo#ref`,
`name@git+…` or `file:dir` is refused: install `github:owner/repo`, a git URL or a local path instead.

```bash
frontmcp install ./my-app --yes
```

**Verify:** the install log shows the build and the local packages installed, with no error that names `--yes`.

#### BC2-206: Kept state of a signed-in user is named by issuer and subject

**Package:** `@frontmcp/sdk, @frontmcp/plugin-codecall, @frontmcp/plugin-result-handles` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-206-kept-state-of-a-signed-in-user-is-named-by-issuer-and-subject)

**Applies when:** users sign in to the server and it keeps state for them: CodeCall with `runs.resume` (on by default)
or `budgets`, Result Handles, or remembered consent and client approvals for users another issuer named (a provider
with `additionalIssuers` or `verifyIssuer: false`, or several providers in local mode):

```bash
rg -n "CodeCallPlugin|ResultHandlesPlugin|additionalIssuers|verifyIssuer: false|providers:"
```

**Change:** nothing in code. Before the upgrade, let paused CodeCall runs finish or cancel them (`codecall.cancel`),
let pending tool approval requests be decided or expire, and upgrade every replica together, at the start of a budget
window where budgets apply: a retry that 2.0 receives for a run paused under 1.x starts a new run, so its completed
calls run again. After it, start a paused run again with `codecall.execute`, request an answer again for a new handle,
and expect each signed-in caller's budgets to count from zero and a user another issuer named to consent and approve
the client again. An approval of a CodeCall call or script given under 1.x is asked for once more, since its id now
covers the tools too.

Until access tokens issued before the upgrade expire, a user another issuer named counts CodeCall budgets under
the bare subject with such a token and under issuer and subject with a new one. Code that grants tool approvals
through the ApprovalPlugin store passes `userId: approvalUserId(sub, { principalIssuer, tenant })`, not the bare
`sub`: in 2.0 the store reads `userId` as that id.

**Verify:** after the upgrade a signed-in user's new run pauses and resumes, a new handle reads back, and a second
session of the same user shares its budget counts.

#### BC2-207: The OpenAPI adapter types documents with openapi-spec

**Package:** `@frontmcp/adapters` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-207-the-openapi-adapter-types-documents-with-openapi-spec)

**Applies when:** the project imports `openapi-types` without listing it in its own `package.json`, or gives what
`forceJwtSecurity` or `removeSecurityFromOperations` returns an `openapi-types` type:
`rg -n 'openapi-types|forceJwtSecurity|removeSecurityFromOperations'`.

**Change:** type OpenAPI documents with `openapi-spec` (`npm i openapi-spec`): `OpenAPIV3.Document` becomes
`OAS30.OpenAPIObject`, `OpenAPIV3_1.Document` becomes `OAS31.OpenAPIObject`, and the other objects keep the
specification's names under `OAS30`, `OAS31` and `OAS32`. Type what both functions return as `OpenAPIDocument`. To
keep `openapi-types` in your own code, list it in your `package.json`: `@frontmcp/adapters` no longer installs it. A
document typed with `openapi-types` is still accepted as `spec` and by both functions.

```typescript
import type { OpenAPIDocument } from 'openapi-spec';

const secured: OpenAPIDocument = forceJwtSecurity(spec);
```

**Verify:** the type check passes, with `openapi-types` imported only where your own `package.json` lists it.

#### BC2-208: A client IP is read in one spelling per address

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-208-a-client-ip-is-read-in-one-spelling-per-address)

**Applies when:** code compares a client IP with a written address: `metadata.clientIp` in a tool or hook, or the
`clientIp` a `partitionBy` function receives:

```bash
rg -n "clientIp"
```

**Change:** write the addresses those comparisons use in the form 2.0 reads: an IPv4-mapped IPv6 address
(`::ffff:203.0.113.9`) as its IPv4 address (`203.0.113.9`), and any other IPv6 address lower case, without leading
zeros or brackets, with its longest run of zero groups as `::` (`2001:db8::1`). Rate-limit counts kept under a 1.x
key start again after the upgrade.

**Verify:** a request from the address each comparison names takes the branch it took in 1.x, on an IPv4 and on a
dual-stack listener.

#### BC2-209: FederatedAuthSessionStore.delete answers whether it removed the session

**Package:** `@frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-209-federatedauthsessionstoredelete-answers-whether-it-removed-the-session)

**Applies when:** the project has a class of its own that implements `FederatedAuthSessionStore`:

```bash
rg -n "FederatedAuthSessionStore"
```

**Change:** make its `delete(id)` resolve to `true` when it removed the session and `false` when there was none, and
make its `update(session)` write only while the session is still stored, so it never brings back a removed one. Where
more than one instance shares the store, each of them is one atomic operation (a conditional write such as Redis
`SET ... XX` for `update`).

**Verify:** the project type-checks, two `delete` calls for one stored session answer `true` once and `false` once,
and an `update` after the `delete` leaves `get` answering `null`.

#### BC2-210: A server whose address follows the request takes no client assertion

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-210-a-server-whose-address-follows-the-request-takes-no-client-assertion)

**Applies when:** the server is in `local` or `remote` mode, takes client assertions (`private_key_jwt`: CIMD clients
whose document declares it, registered clients with a `jwks`/`jwks_uri`, `client_credentials` with a key), answers
under a name other than loopback, and sets none of `FRONTMCP_PUBLIC_URL`, `FRONTMCP_PUBLIC_HOST`, `auth.local.issuer`,
`http.security.dnsRebindingProtection.allowedHosts` or `FRONTMCP_ALLOWED_HOSTS` (with or without
`auth.expectedAudience`). 1.15.9 logs `Auth takes client assertions (private_key_jwt) for the address each request
names` at startup on such a server.
Also applies when the config sets `future.strictRequestHost` (1.15.9), for BC2-210, BC2-211 and BC2-212 alike, and to a
server deployed with `frontmcp build --target vercel` that checks tokens and sets no `FRONTMCP_PUBLIC_URL`:

```bash
rg -n -uu -g '!node_modules' 'strictRequestHost'
rg -n -uu -g '!node_modules' 'private_key_jwt|client_assertion|jwks_uri|clientCredentials|cimd|target\W+vercel'
rg -n -uu -g '!node_modules' 'FRONTMCP_PUBLIC_URL|FRONTMCP_PUBLIC_HOST|issuer|expectedAudience|allowedHosts|FRONTMCP_ALLOWED_HOSTS'
```

**Change:** configure the address clients use (the owner's URL), the same on every replica:

```bash
FRONTMCP_PUBLIC_URL=https://mcp.example.com   # or auth.local.issuer, or the hosts in allowedHosts
```

1.15.9's `future.strictRequestHost` is now the default: remove the flag from `@FrontMcp` (a TypeScript config no
longer compiles with it).

A server that sets only `auth.expectedAudience` (no `FRONTMCP_PUBLIC_URL`, `FRONTMCP_PUBLIC_HOST`, `auth.local.issuer`
or allowed hosts) takes only an assertion for the issuer at an address `expectedAudience` lists, whatever the Host:
list each URL clients address assertions to, or set one of the settings above.

A production deployment on Vercel needs no setting for its production address (`VERCEL_PROJECT_PRODUCTION_URL`). Set
`FRONTMCP_PUBLIC_URL` when clients use another domain.

On Vercel, a production deployment names itself with `https://` in 2.0. The function that
`frontmcp build --target vercel` writes named itself with `http://`, unless `FRONTMCP_PUBLIC_URL` or
`FRONTMCP_TRUST_PROXY` was set. After the update of such a server:

- People sign in once more: a token for the `http://` address gets 401, also after a refresh. In transparent mode with
  allowed hosts, the provider's tokens have to name the `https://` address.
- Data kept under the `http://` issuer of a token is not found again: user memory of `RememberPlugin`, webhook
  subscriptions (clients subscribe again, and the old ones end when they expire), job runs, tasks of callers without a
  session, persistent questions and their answers, and stored results of `idempotent` tools.
- User credentials (`authProvidersVault`, `this.credentials`, `this.secureStore`) stay, except with `auth.tenant`: then
  they are not found again either.

To keep the data that is not found again, set `auth.local.issuer` to the old issuer, the `issuer` in the server's
metadata before the update, such as `http://desk.example.com/mcp`. The owner of the server has to choose, because of
what comes with it:

- Without `auth.tenant`, the setting moves the user credentials instead, so people connect their accounts again. On a
  server whose apps have different sign-ins, it moves approvals too.
- Use it only with a `JWT_SECRET` that no other server uses: a server with `auth.local.issuer` accepts a token another
  server with the same key issued for that issuer (BC2-211).
- People still sign in once more. A sign-in provider sends them back to an `http://` address, and a client that accepts
  only an `https://` issuer refuses the server.

**Verify:** a client assertion whose `aud` is the issuer, `https://mcp.example.com` (BC2-390), gets a token. Without the
address, the token endpoint answers `invalid_client` and the server log says `client assertion refused`. With only
`expectedAudience`, an assertion for a Host it does not list answers `invalid_client`. The startup log has no warning
naming `future.strictRequestHost`.

#### BC2-211: Only local.issuer lets a server accept a token another server issued

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-211-only-localissuer-lets-a-server-accept-a-token-another-server-issued)

**Applies when:** two or more `local` or `remote` servers with different `info.name`s share a signing key (one
`JWT_SECRET`, or one `auth.local.signKey`), and a client sends one server's token to another. 1.15.9 logs
`does not check which server issued a token` at startup on a server with a configured address and no
`auth.local.issuer`:

```bash
rg -n -uu -g '!node_modules' 'JWT_SECRET|signKey|info:\s*\{|local:\s*\{'
```

**Change:** where the servers are meant to accept each other's tokens, set the same `auth.local.issuer` (the URL of the
server users sign in on) on each of them. Where they are not, give each server its own `JWT_SECRET`. Remove
`future.strictRequestHost` (1.15.9), now the default.

```ts
auth: { mode: 'local', local: { issuer: 'https://sign-in.example.com' } },
```

**Verify:** a token one server issued is refused by the other (401) unless both set that issuer, and each server still
serves its own tokens.

#### BC2-212: Transparent mode with several allowed hosts needs a configured audience

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-212-transparent-mode-with-several-allowed-hosts-needs-a-configured-audience)

**Applies when:** the server is in `transparent` mode, sets neither `auth.expectedAudience` nor `FRONTMCP_PUBLIC_URL`
nor `auth.audienceFromRequestHost`, and `http.security.dnsRebindingProtection.allowedHosts` (or
`FRONTMCP_ALLOWED_HOSTS`) lists more than one host name, with ports and loopback names (`localhost`, `127.0.0.1`,
`[::1]`) left out. 1.15.9 logs `Transparent auth takes the token audience from the host each request names` at
startup on such a server:

```bash
rg -n -uu -g '!node_modules' "mode:\s*['\"]transparent|expectedAudience|audienceFromRequestHost|FRONTMCP_PUBLIC_URL|allowedHosts|FRONTMCP_ALLOWED_HOSTS"
```

**Change:** set `auth.expectedAudience` to the audience your identity provider puts in tokens for this server (the
owner knows it; list each URL this one server answers under), or `FRONTMCP_PUBLIC_URL` to the URL clients use:

```ts
auth: { mode: 'transparent', provider: 'https://idp.example.com', expectedAudience: 'https://desk.example.com' },
```

Keep `auth.audienceFromRequestHost: true` only while migrating: it accepts a token for any host the request names.
1.15.9's `future.strictRequestHost` is now the default (2.0 refuses to start where 1.15.9 took no audience): remove
the flag.

**Verify:** the server starts (without the setting: `TRANSPARENT_AUDIENCE_REQUIRED`, naming the hosts), a token for that
audience is served, and a token whose `aud` names another listed host is refused (401).

#### BC2-213: The event publish endpoint needs a secret or authorities, and keeps a caller to its own tenant

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-213-the-event-publish-endpoint-needs-a-secret-or-authorities-and-keeps-a-caller-to-its-own-tenant)

**Applies when:** the server sets `events.publishEndpoint.enabled: true` without `secret` (it then refuses to start), or
a caller with a tenant publishes with an `audience.tenantId` of another tenant, or with none, expecting every tenant's
subscribers to get it. 1.15 logs `lets every signed-in caller publish every event` at startup on the first kind:

```bash
rg -n -uu -g '!node_modules' 'publishEndpoint|events/publish'
```

**Change:** set `events.publishEndpoint.secret` (at least 32 characters) and sign the requests, or
`events.publishEndpoint.authorities` to the rule a bearer caller must satisfy. A service that publishes for every tenant
gets a `crossTenant` rule:

```ts
events: { publishEndpoint: { enabled: true, authorities: 'publisher', crossTenant: 'operator' } },
// every signed-in caller, as in 1.x:
// authorities: { attributes: { conditions: [{ path: 'user.sub', op: 'exists', value: true }] } }
```

**Verify:** the server starts (without either option: `EVENT_PUBLISH_ENDPOINT`, naming both), a caller's publish with an
`audience.tenantId` of another tenant answers 403, and one without reaches only its own tenant's subscribers. The same
`eventId` published by callers of two tenants is published twice; repeated within one tenant, it is answered once.

#### BC2-214: metrics.auth is required when metrics are on

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-214-metricsauth-is-required-when-metrics-are-on)

**Applies when:** the server sets `metrics.enabled: true` (or `metrics: { enabled }` from the environment) without
`metrics.auth`:

```bash
rg -n -uu -g '!node_modules' -A3 'metrics:\s*\{'
```

**Change:** set `metrics.auth`: `'token'` with the token in `FRONTMCP_METRICS_TOKEN` (or the variable `metrics.tokenEnv`
names), `{ token }`, or `'public'` where the network already limits who scrapes. Give the scraper the token as
`Authorization: Bearer <token>`:

```ts
metrics: { enabled: true, auth: 'token' },
```

**Verify:** the server starts (without `auth`: `METRICS_AUTH_REQUIRED`), and with `'token'` `/metrics` answers 401
without the token and 200 with it.

#### BC2-215: Remote apps in forward and mapped mode open one upstream session per caller

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-215-remote-apps-in-forward-and-mapped-mode-open-one-upstream-session-per-caller)

**Applies when:** a remote app or `.remote()` entry has `remoteAuth` mode `'forward'` or `'mapped'` and does not set
`transportOptions.protocolVersion: '2026-07-28'`. 1.15 logs `over the stateful MCP protocol: one upstream session` at
startup for each such app:

```bash
rg -n -uu -g '!node_modules' "mode:\s*['\"](forward|mapped)"
```

**Change:** nothing for most servers. Give every caller of a forward remote a token (an anonymous caller now gets
`RemoteAuthError`), make a mapper give credentials to every caller it serves, set `remoteAuth.maxSessions` when more
than 100 callers use one remote at once, and raise the remote's own session limit if it caps them:

```ts
App.remote('https://crm.example.com/mcp', { remoteAuth: { mode: 'forward', maxSessions: 500 } }),
```

**Verify:** two signed-in callers reach two sessions at the remote (its logs show two `initialize` requests, each with
its caller's credentials), and a forward call without a token fails with `RemoteAuthError`.

#### BC2-216: Development only with NODE_ENV development or test, or FRONTMCP_DEV=1

**Package:** `@frontmcp/utils, @frontmcp/sdk, @frontmcp/plugin-dashboard, frontmcp` | **Severity:** high | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-216-development-only-with-node_env-development-or-test-or-frontmcp_dev1)

**Applies when:** any server or script starts without `NODE_ENV`, or with a value other than `production`,
`development` or `test` (`staging`, `prod`), or a browser page's bundler defines no `process.env.NODE_ENV`. 1.15.9 logs
`NODE_ENV_NOT_PRODUCTION` at startup on a server bound beyond loopback:

```bash
rg -n -uu -g '!node_modules' 'NODE_ENV' Dockerfile* '*.yaml' '*.yml' '*.json' '*.env*' '*.sh'
```

**Change:** set `NODE_ENV=production` and the secrets your mode needs (`JWT_SECRET`, `MCP_SESSION_SECRET`,
`VAULT_SECRET`) in every deployment, and `auth` in `@FrontMcp`. For local runs outside `frontmcp dev` (which sets
`FRONTMCP_DEV=1`) and outside a test runner (which sets `NODE_ENV=test`), set `NODE_ENV=development` or
`FRONTMCP_DEV=1` (`1` or `true`; any other value leaves development off). A server whose clients all use MCP 2026-07-28 can leave `MCP_SESSION_SECRET` unset by setting
`transport.defaultProtocolVersion: '2026-07-28'`; clients that name an older revision then get 500
`SESSION_SECRET_REQUIRED`. A server that keeps no sessions needs no `MCP_SESSION_SECRET` for clients of any revision:
`transport.protocol: 'stateless-api'`, `createFetchHandler()`, or a Cloudflare Worker without `sessions`.
A Worker with `runs`, or in production with `notifications`, needs it also without `sessions`, and does not start
without it.
It stays the fallback for the secrets of stored elicitations, events, CodeCall runs and Remember. An anonymous caller
of a server without sessions is a new one on each request, so have callers sign in where rate limits or stored values
follow them. A browser page in development needs its bundler to define `process.env.NODE_ENV` as
`development` (or a `process` shim with that `NODE_ENV` or `FRONTMCP_DEV` set to `1` or `true`):

```bash
NODE_ENV=production JWT_SECRET=... MCP_SESSION_SECRET=... node dist/main.js
FRONTMCP_DEV=1 node dist/main.js
```

**Verify:** the deployed server starts, `/readyz` shows no probe details, and a run started without `NODE_ENV` stops
with the error naming what production needs (`AUTH_MODE_REQUIRED`, `SESSION_SECRET_REQUIRED`).

#### BC2-217: Local sign-in names the user by the provider account, and refuses an unverified email in production

**Package:** `@frontmcp/sdk, @frontmcp/auth` | **Severity:** high | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-217-local-sign-in-names-the-user-by-the-provider-account-and-refuses-an-unverified-email-in-production)

**Applies when:** `auth.mode` is `local` without `authenticate`. 1.15.9 logs `auth.mode is local with no
authenticate verifier` at startup:

```bash
rg -n -uu -g '!node_modules' -A12 "mode:\s*['\"]local['\"]" | rg -n 'authenticate|providers|subjectFrom|login'
```

**Change:** with top-level `auth.providers`, users are now named by the provider account they link; to keep the email
subject, set `federatedAuth.subjectFrom: 'email'` (and `login: { unverified: true }` in production). Without providers,
add `authenticate` to verify each sign-in, or set `login: { unverified: true }` to accept the typed email as before:

```ts
auth: { mode: 'local', authenticate: verifyApiKey },
auth: { mode: 'local', providers: [github] }, // the GitHub account names the user
```

Users the typed email named in 1.x get a new subject at their first provider sign-in; move their stored data to it if
it must follow them.

**Verify:** the server starts with `NODE_ENV=production` (without a verifier: `AUTH_CONFIGURATION_ERROR`), and two
provider accounts that type one email get two subjects.

#### BC2-218: auth.tenant refuses a token without a tenant

**Package:** `@frontmcp/sdk, @frontmcp/auth` | **Severity:** high | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-218-authtenant-refuses-a-token-without-a-tenant)

**Applies when:** the config sets `auth.tenant` without `tenantRequired: true`; with `tenantRequired: true` nothing changes:

```bash
rg -n -uu -g '!node_modules' 'tenant:\s*|tenantRequired'
```

**Change:** make the identity provider put the tenant claim in every token this server accepts, or set
`auth.tenantRequired: false` where callers without a tenant are intended. In remote mode, add the claim to
`providerConfig.forwardClaims`:

```ts
auth: { mode: 'transparent', provider: 'https://idp.example.com', tenant: 'org_id', tenantRequired: false },
```

**Verify:** a token with the claim is served, one without it answers 401 (or is served with `tenantRequired: false`),
and a remote-mode server starts (without the forwarded claim: `AUTH_CONFIGURATION_ERROR`).

#### BC2-219: An "authorize this app" link asks for a sign-in outside the browser that signed its user in

**Package:** `@frontmcp/sdk, @frontmcp/auth` | **Severity:** high | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-219-an-authorize-this-app-link-asks-for-a-sign-in-outside-the-browser-that-signed-its-user-in)

**Applies when:** the config sets `incrementalAuth.enabled: true` without `requireSignIn: true`. 1.15.9 logs
`whoever opens an "authorize this app" link first` at startup:

```bash
rg -n -uu -g '!node_modules' -A4 'incrementalAuth'
```

**Change:** nothing for a server whose sign-in gives a user the same subject each time (`authenticate` returns `sub`,
`login.subject` is `per-account`, or a provider names the user). Otherwise make it so, or in local mode set
`incrementalAuth.requireSignIn: false` to keep the 1.x page. In remote mode the link signs the user in at the provider, in
every browser, and `requireSignIn: false` has no effect. A client that opens the link must be the client whose session got
it:

```ts
auth: { mode: 'local', incrementalAuth: { enabled: true }, authenticate: async (input) => ({ ok: true, sub: userOf(input) }) },
```

**Verify:** in local mode a link opened in the browser that signed the user in adds the app without a sign-in (whatever
`connect.requireSignedInBrowser` says), and one opened in another browser shows the sign-in page. In remote mode each link
leads to the provider. A sign-in as another user is refused.

#### BC2-220: A webhook channel names who may send to it

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-220-a-webhook-channel-names-who-may-send-to-it)

**Applies when:** a `@Channel` has a `webhook` source with neither `auth` nor `verify`. 1.15 logs
`Channel "<name>" accepts webhook requests at POST <path> from any sender` at startup for each:

```bash
rg -n -U "type:\s*['\"]webhook['\"]" -g '!node_modules'
```

**Change:** check the sender with `source.auth` (`{ type: 'hmac', secret }` or `{ type: 'bearer', secret }`, a secret of at
least 32 characters your sender uses) or `source.verify` (a provider's own signature over `request.rawBody`); for a
channel meant to take any sender, set `source.public: true`:

```ts
source: { type: 'webhook', path: '/hooks/deploy', auth: { type: 'hmac', secret: process.env.DEPLOY_HOOK_SECRET! } },
```

**Verify:** the server starts (without one: `Channel "<name>" would accept webhook requests at POST <path> from any
sender`), and a request without the sender's signature or token is answered 401.

#### BC2-221: On a server with auth.tenant a channel message names its audience

**Package:** `@frontmcp/sdk` | **Severity:** high | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-221-on-a-server-with-authtenant-a-channel-message-names-its-audience)

**Applies when:** the server sets `auth.tenant` and declares a `@Channel`. 1.15 logs `Channels are on and the server reads a
tenant from its callers` at startup on such a server:

```bash
rg -n "tenant:|@Channel\(|channel\(\{|pushNotification|channelNotifications\.send" -g '!node_modules'
```

**Change:** give each channel an `audience`, or each message one: an `EventAudience` (`{ tenantId }`, `{ sub }`,
`{ roles: { any, all } }`) for some callers, `'everyone'` for every subscribed session. A notification's audience wins
over the channel's:

```ts
@Channel({ name: 'status', source: { type: 'manual' }, audience: 'everyone' })
// in onEvent()
return { content: `Invoice ${id} paid`, audience: { tenantId: invoice.tenantId } };
```

**Verify:** the startup log names no channel with `has no audience`, no `message not sent` error is logged, and a message for
one tenant reaches no session of another.

#### BC2-222: channel-reply answers one received message, by its reply_token

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-222-channel-reply-answers-one-received-message-by-its-reply_token)

**Applies when:** a channel has `twoWay: true`, or code calls the `channel-reply` tool itself (Claude Code needs no change), or
sets `channels.replyRequiresSubscription`:

```bash
rg -n "twoWay:\s*true|channel-reply|replyRequiresSubscription|onReply\(" -g '!node_modules'
```

**Change:** a client of your own passes `reply_token`, the attribute of the message it answers, to `channel-reply`; its
`meta` is no longer used. In `onReply(text, meta)`, `meta` is the answered message's, so have `onEvent()` put the keys
`onReply()` needs (`chat_id`) in that message's `meta`. Remove `replyRequiresSubscription: true` (now the default), or
keep it. Set `replyRequiresSubscription: false` only to let requests without a session reply with their own `meta`:

```ts
await client.callTool('channel-reply', { channel: 'chat', text: 'On it', reply_token: message.meta.reply_token });
```

Each message is answered once: send a longer answer as one reply, or answer the next message.

**Verify:** a reply with the token reaches the conversation of that message, and one without a token, with a token that was
answered, or with a token another session received, is refused.

#### BC2-223: throttle.global counts a request without a verified caller under its client IP

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-223-throttleglobal-counts-a-request-without-a-verified-caller-under-its-client-ip)

**Applies when:** `throttle.global.partitionBy` is `'session'`, `'userId'`, `'tenant'` or `'grantEntry'`. 1.15 logs
`requests without a verified caller are not limited per caller` at startup on such a server unless it sets
`unauthenticated: 'ip'`:

```bash
rg -n "partitionBy|unauthenticated:" -g '!node_modules'
```

**Change:** nothing, if each client reaches the server from its own address. Behind a load balancer or proxy, set
`FRONTMCP_TRUST_PROXY=1` so the client IP is read from the forwarded header. To keep 1.x, where those requests were not
counted (an MCP request without a verified caller counted under the partition's fallback key), set `unauthenticated: 'none'`; `unauthenticated: 'ip'` can stay or go:

```ts
throttle: { enabled: true, global: { maxRequests: 600, windowMs: 60_000, partitionBy: 'userId', unauthenticated: 'none' } },
```

**Verify:** past `maxRequests`, a discovery request (`/.well-known/oauth-protected-resource`) from one IP is answered 429
and one from another IP is served.

#### BC2-224: Per-user credentials and secure-store entries are kept under the issuer of the sign-in

**Package:** `@frontmcp/sdk, @frontmcp/auth` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-224-per-user-credentials-and-secure-store-entries-are-kept-under-the-issuer-of-the-sign-in)

**Applies when:** the server signs users in (any auth mode but public) and keeps per-user entries for callers without a
tenant: `authProvidersVault` providers with `scope: 'user'`, `this.credentials` (or `authenticate()` returning
`credentials`), or `this.secureStore`:

```bash
rg -n "authProvidersVault|scope: 'user'|this\.credentials|this\.secureStore|secureStore:|credentials:" -g '!node_modules'
```

**Change:** nothing in code. Entries 1.x wrote under the bare subject are not read after the upgrade, with no
migration: tell users they connect their apps once more. Where the scope has no configured issuer and its port or
`FRONTMCP_PUBLIC_HOST` can change, set `auth.local.issuer` so the key stays the same. A call of your own to the vault names
a user as before: a bare subject (`vault.deleteUser({ sub })`, `storeCredential(..., 'user', sub)`) is a user of the
scope's sign-in, and `principalIssuer` names another issuer's:

```ts
auth: { mode: 'local', local: { issuer: 'https://mcp.example.com' } },
```

**Verify:** a user who connects an app again keeps it across a restart, and the store's keys for them start with `q:`
after its prefix (`authproviders:<hash>:q:user:` in the vault).

#### BC2-225: CodeCall leaves out tools for the app page only

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-225-codecall-leaves-out-tools-for-the-app-page-only)

**Applies when:** the project uses CodeCall and a tool declares `_meta: { ui: { visibility: ['app'] } }`, in either quote
style and also with the array over several lines (`-U`):

```bash
rg -nU "visibility['\"]?:\s*\[\s*['\"]app['\"]\s*,?\s*\]" -g '!node_modules'
```

**Change:** a tool scripts or the model use names both. A tool for the page alone keeps `['app']`, and in the mode
`codecall_only` (the default) needs `visibleInListTools: true` for the page's own call, as in 1.x:

```ts
_meta: { ui: { visibility: ['model', 'app'] } }, // for the model and the page
_meta: { ui: { visibility: ['app'] } }, codecall: { visibleInListTools: true }, // for the page alone
```

**Verify:** `codecall.search` finds the tools for the model and none for the page alone, and the page still calls its own.

#### BC2-226: An OpenAPI call is checked against its whole schema and sends each query value under its own name

**Package:** `@frontmcp/adapters, @frontmcp/plugin-skilled-openapi` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-226-an-openapi-call-is-checked-against-its-whole-schema-and-sends-each-query-value-under-its-own-name)

**Applies when:** the server uses `OpenapiAdapter` or `SkilledOpenApiPlugin`:

```bash
rg -n "OpenapiAdapter|SkilledOpenApiPlugin|compileSkilledBundleFromOpenApi" -g '!node_modules'
rg -n "explode: false|spaceDelimited|pipeDelimited|deepObject" -g '*.{json,yaml,yml,ts}' -g '!node_modules'
```

**Change:** nothing for calls that fit their schema. Start the server and read the warnings `Arguments are not checked
against …`, `is not checked against …` and `The spec has mistakes in its schemas …`: each names a keyword of the spec
that only the API checks. Where a call the
API takes is now refused, fix the spec at the place the error names. Write each default in the type of its schema: the
plugin checks `default: '20'` beside `type: integer` like a value of the call. For a list whose items hold the delimiter
they are joined with, declare `explode: true` if the API takes a repeated key:

```yaml
- name: ids
  in: query
  explode: true
  schema: { type: array, items: { type: string } }
```

Rename a property of an exploded object that has the name of another query parameter, or give the object
`style: deepObject`. A workflow that returns more than 8 MiB of JSON has to return less, and an action `confirm` names
takes an input that fits in a question of 8,192 characters.

**Verify:** the calls your tests and clients make answer as before, and each startup warning names a keyword you expect.

#### BC2-227: A hook does not switch the tool of a CodeCall call

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-227-a-hook-does-not-switch-the-tool-of-a-codecall-call)

**Applies when:** the project uses CodeCall and one of its hooks on `tools:call-tool` switches a call to another tool:

```bash
rg -n "state\.set\(\s*['\"](tool|input)['\"]|state\.tool\s*=[^=]|\.name\s*=[^=]" -g '*.ts' -g '!node_modules'
```

Of the matches, only a hook that changes `state.input.name` or `state.tool` is concerned; one that changes the
arguments is not.

**Change:** one of the two. Keep the hook, which still switches a client's own calls, and let scripts and
`codecall.invoke` name the second tool themselves:

```ts
return await callTool('report_v2', { id: 'q3' }); // in the script
```

Or remove the hook, and let the first tool call the second, for every caller:

```ts
async execute(input: { id: string }) {
  return this.callTool('report_v2', input);
}
```

With the hook in place CodeCall refuses the call to the first tool, so that tool does not run: a script's `callTool()`
fails with the code `NOT_FOUND`, and `codecall.invoke` answers `Tool "…" not found`.

**Verify:** a script gets the result you expect, and the server's log has no
`refused a call CodeCall judged for another tool`.

#### BC2-228: A connect page that no signed-in browser binds asks for a confirmation code

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-228-a-connect-page-that-no-signed-in-browser-binds-asks-for-a-confirmation-code)

**Applies when:** the server is in `transparent` or `static` mode, or sets `connect: { requireSignedInBrowser: false }`,
and users connect credentials on the connect page of an `authProvidersVault` provider or of `this.credentials`:

```bash
rg -n "authProvidersVault|requireSignedInBrowser: false|requireConnect\(|mode:\s*['\"](transparent|static)" -g '!node_modules'
```

**Change:** the page asks for a code that the user's client shows by elicitation. Enable elicitation on the server:

```ts
elicitation: { enabled: true },
```

Where your clients show no elicitation, neither a page (`elicitation.url`) nor a form, they get no link. Nor do clients
of protocol 2025-11-25 and older on a host that keeps no sessions (a web `fetch` handler, or
`transport.protocol: 'stateless-api'`), which knows only what a 2026-07-28 client can show: serve them from a host with
sessions, or keep the 1.x links there, and treat each one as a secret of its user:

```ts
authProvidersVault: { confirmationCode: false, providers: [/* ... */] },
// the page of this.credentials
auth: { mode: 'local', connect: { requireSignedInBrowser: false, confirmationCode: false } },
```

A tool that answers with the `resumeUrl` of `this.credentials.requireConnect()` lists the credential in its
`authProviders` instead, which shows the code, or throws `ToolCredentialsRequiredError` from `execute()` with the link
and `confirmation.code` as `confirmations`, which shows it too. Never return or log `confirmation` itself: a tool that
passes on the whole answer leaves it out, as the property is not enumerable.

**Verify:** a tool call without its credential asks the client to open the connect page, the message names a code such
as `K7QM-2XRA`, and the page takes a value with that code. The startup log has no warning on confirmation codes.

#### BC2-229: The refresh tokens of a sign-in end 90 days after it

**Package:** `@frontmcp/sdk, @frontmcp/auth` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-229-the-refresh-tokens-of-a-sign-in-end-90-days-after-it)

**Applies when:** the server is in `local` or `remote` mode, and a client keeps one sign-in going by refreshing it, or
code reads or sets `auth_time`, or builds the records of an `AuthorizationStore`:

```bash
rg -n "mode:\s*['\"](local|remote)|auth_time|authTime|createRefreshTokenRecord|createCodeRecord" -g '!node_modules'
```

**Change:** nothing for MCP clients, which start a sign-in when a refresh answers `400 invalid_grant`: tell users that
they sign in at least every 90 days. Move a client that runs unattended from a person's refresh token to the
`client_credentials` grant or `auth.assertionGrants`. Return an `auth_time` from `authenticate()` only as a number of
seconds that is not later than the sign-in, such as the time of an earlier sign-in at your identity provider. A tool
that asks for a recent sign-in treats a missing `authTime` as not recent: tokens refreshed from a refresh token of 1.x
have none until the user signs in again, nor do those of a remote provider that sends no `auth_time`.

**Verify:** the access tokens of a new sign-in carry `auth_time` in local mode, and in remote mode when the provider
sends it, and it stays the same after a refresh.

#### BC2-230: Closing a 2026-07-28 request over HTTP cancels it

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-230-closing-a-2026-07-28-request-over-http-cancels-it)

**Applies when:** the server answers protocol 2026-07-28 over HTTP, and the work of a tool or resource that uses
`this.signal` or `this.fetch()` must finish although its client closed the request:

```bash
rg -n "this\.(signal|fetch)\b" -g '*.ts' -g '!node_modules'
```

**Change:** leave `this.signal` and `this.fetch()` out of that work, or run the tool as a task, with `tasks` enabled,
for clients that support tasks: a task goes on after the request that created it, until `tasks/cancel`.

```ts
@Tool({ name: 'import_rows', inputSchema: { rows: z.array(rowSchema) }, execution: { taskSupport: 'optional' } })
```

A client also closes a request when its own time limit passes or its connection breaks. A prompt has no signal, and a
session of an earlier protocol goes on after a lost connection, as in 1.x.

**Verify:** close a 2026-07-28 request while its tool runs: the work stops, or finishes where it must.

#### BC2-231: `parseCookies()` and `getCookie()` take a cookie's name as the browser sends it

**Package:** `@frontmcp/utils` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-231-parsecookies-and-getcookie-take-a-cookies-name-as-the-browser-sends-it)

**Applies when:** your code reads cookies with `parseCookies()` or `getCookie()`:

```bash
rg -n "\b(parseCookies|getCookie)\(" -g '!node_modules'
```

**Change:** nothing for cookies that `buildSetCookie()` writes, or whose names have only letters, digits, `-`, `_` and
`.`. Read another cookie under the name the browser sends. Where two cookies share a name on different paths, set the
one you want on the longer path, or give them two names: the first one sent counts.

**Verify:** the pages that read your cookies find each of them after a sign-in in a browser.

#### BC2-232: An approval on 2026-07-28 needs a storage with conditional writes

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-232-an-approval-on-2026-07-28-needs-a-storage-with-conditional-writes)

**Applies when:** CodeCall has `review` with Cloudflare KV as its storage, the server has `elicitation` enabled, and
its clients use protocol 2026-07-28:

```bash
rg -n -U "review:[\s\S]{0,300}cloudflare-kv" -g '*.ts' -g '!node_modules'
```

**Change:** give `review` another storage. On Cloudflare a D1 database or a Durable Object has the conditional writes
CodeCall needs to record an answer:

```ts
CodeCallPlugin.init({ review: { storage: { type: 'cloudflare-d1' } } });
```

With Cloudflare KV the server warns when it starts, and refuses a request sent again with the person's answer
(`APPROVAL_STORAGE_UNSUPPORTED`). A client of an earlier protocol answers in the same request, which needs no storage.

**Verify:** the server starts without the warning `review.storage is Cloudflare KV`, and a call that a person approves
on protocol 2026-07-28 runs.

#### BC2-235: The rules of a workflow that an event starts run in a request of the event's role

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-235-the-rules-of-a-workflow-that-an-event-starts-run-in-a-request-of-the-events-role)

**Applies when:** a `@Workflow` with `trigger: 'event'` has a `custom` permission or an `inputSchema` whose code reads the
request context, to see who emitted the event: `rg -n "trigger: 'event'|FrontMcpContextStorage"`.

**Change:** that code now finds the role `event:<event>`, not the caller who emitted. Emit what the workflow needs of the
caller in the payload:

```ts
this.scope.channelEventBus?.emit('order.paid', { orderId, paidBy: this.auth.user.sub });
```

**Verify:** the workflow still starts for its event, and no warning in the log names it.

#### BC2-236: An OpenAPI body is sent in the media type of its operation

**Package:** `@frontmcp/adapters, @frontmcp/plugin-skilled-openapi` | **Severity:** high | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-236-an-openapi-body-is-sent-in-the-media-type-of-its-operation)

**Applies when:** the server uses `OpenapiAdapter` or `SkilledOpenApiPlugin`, and an operation of its document has a body that is not
`application/json`, is not an object, or has fields that can be `null`:

```bash
rg -n "OpenapiAdapter|SkilledOpenApiPlugin|compileSkilledBundleFromOpenApi" -g '!node_modules'
rg -n "x-www-form-urlencoded|multipart/form-data|merge-patch|text/plain|bodyMapper|maxRequestSize" -g '*.{json,yaml,yml,ts}' -g '!node_modules'
```

**Change:** nothing where the API takes the media type its document names. Where the API takes JSON and the document says
otherwise, correct the document, or overlay the operation:

```typescript
OpenapiAdapter.init({
  name: 'billing',
  baseUrl,
  url,
  loadOptions: {
    overlays: {
      overlay: '1.0.0',
      info: { title: 'JSON bodies', version: '1.0.0' },
      actions: [
        { target: '$.paths["/token"].post.requestBody.content["application/x-www-form-urlencoded"]', remove: true },
        { target: '$.paths["/token"].post.requestBody.content', update: { 'application/json': { schema } } },
      ],
    },
  },
});
```

Compile a Skilled OpenAPI bundle again from the corrected document. Leave a field out of a call that is not meant to be
`null`. A `bodyMapper` that turned the body into a text for a form returns the object, or a `URLSearchParams`, now; one
that reads its fields expects `{}` for a required body without fields; and one that returns `null` to send no body returns
`undefined`. Where the document declares a range (`*/*`, `application/*`) and the API takes one type other than
`application/json`, declare that one. In a bundle written by hand, map the body as one `wholeBody` entry or as its
properties, not both.

**Verify:** a call of each operation with a body reaches the API with the `content-type` of its document, and the API reads
every field.

#### BC2-237: OpenAPI parameters are sent by their style, and a query is percent-encoded

**Package:** `@frontmcp/adapters, @frontmcp/plugin-skilled-openapi, @frontmcp/react` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-237-openapi-parameters-are-sent-by-their-style-and-a-query-is-percent-encoded)

**Applies when:** the server uses `OpenapiAdapter` or `SkilledOpenApiPlugin`, and a test or a proxy compares the URL as text, an API
reads its query without decoding it, or its document has parameters with a style or a media type; or a caller, also one of
`useApiClient`, gives a path value that starts with `;`, `.;` or `..;`:

```bash
rg -n "OpenapiAdapter|SkilledOpenApiPlugin|compileSkilledBundleFromOpenApi|useApiClient" -g '!node_modules'
rg -n "style: ?(label|matrix|cookie|deepObject)|\"style\": ?\"(label|matrix|cookie|deepObject)\"|allowReserved|in: ?querystring" -g '!node_modules'
```

**Change:** nothing for an API that follows its document and decodes its query. Update a test or a mock that compares the URL as
text (`%20` for `+`, `ids=a,b` for `ids=a%2Cb`), or compare `new URL(url).searchParams`. Where the API
expects another form than its document says, correct the parameter:

```yaml
- name: id
  in: path
  required: true
  style: simple # 1.x sent `matrix` and `label` as `simple`
  schema: { type: string }
```

A caller that wrote a list as one text (`ids: 'a,b'`) for a parameter that takes a list too sends a list: `ids: ['a', 'b']`.
A path value that starts with `;`, `.;` or `..;` is refused: give it without that start (`7`, not `;id=7`).
Where a parameter `in: querystring` is JSON or a text, move the credential of the operation from the query to a header.

**Verify:** the tests that look at requests pass, and one call of each operation with a `label`, `matrix`, `deepObject` or `content`
parameter answers as before.

#### BC2-238: An OpenAPI cookie credential is sent as it is, and a header credential has its name to itself

**Package:** `@frontmcp/adapters, @frontmcp/plugin-skilled-openapi` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-238-an-openapi-cookie-credential-is-sent-as-it-is-and-a-header-credential-has-its-name-to-itself)

**Applies when:** an operation has a security scheme with `in: cookie`, or a hand-written bundle has a `header` or `cookie` mapper entry
with the name of a credential:

```bash
rg -n "OpenapiAdapter|SkilledOpenApiPlugin|compileSkilledBundleFromOpenApi" -g '!node_modules'
rg -n "in: ?cookie|\"in\": ?\"cookie\"" -g '*.{json,yaml,yml,ts}' -g '!node_modules'
```

**Change:** nothing for a credential of letters, digits, `-`, `.`, `_` and `~`. If your API decodes its cookies and the credential
holds a `%` or a character a cookie can't carry, encode it where you supply it:

```typescript
securityResolver: async () => ({ apiKey: encodeURIComponent(await getSession()) }),
```

Remove a header or cookie parameter with the name of a credential from a hand-written bundle, and leave out a cookie
parameter with the name of a cookie that a credential for the header `Cookie` holds.

**Verify:** an operation with a cookie credential answers as before, and no call fails with `collision`.

#### BC2-239: buildRequest() returns the body as it is sent

**Package:** `@frontmcp/adapters` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-239-buildrequest-returns-the-body-as-it-is-sent)

**Applies when:** your code calls the adapter's request builder: `rg -n "buildRequest\(" -g '!node_modules'`.

**Change:** pass `method`, `headers` and `body` to `fetch` as they are. Where you changed the body before it was sent, change the
input, or write the changed `rawBody` yourself:

```typescript
const { url, method, headers, rawBody } = buildRequest(tool, input, security, baseUrl);
const body = JSON.stringify({ ...(rawBody as object), source: 'agent' }); // an operation with a JSON body
await fetch(url, { method, headers, body });
```

**Verify:** your code type-checks (`body` is `BodyInit | undefined`), and a request with a body reaches the API once encoded, not
twice.

#### BC2-240: In a rule, `user.sub` of another issuer's user names the issuer too

**Package:** `@frontmcp/sdk, @frontmcp/auth` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-240-in-a-rule-usersub-of-another-issuers-user-names-the-issuer-too)

**Applies when:** the server takes users of more than one issuer, or signs users in with `providers` in local mode (also
with one entry), and a rule, a relationship resolver, a guard or a flag compares `user.sub`:

```bash
rg -n "additionalIssuers|verifyIssuer: false|mode: ['\"]local" -g '!node_modules' # the issuers
rg -n "user\.sub|userSub|relationshipResolver|audience: \{ sub" -g '!node_modules' # what compares a user
rg -n "'neq'|'notIn'|\bnot:" -g '!node_modules' # rules that leave a user out
```

**Change:** name a user of another issuer with `qualifiedSubject()`, or compare the subject and the issuer. In local mode
the issuer is the one of the entry in `providers` that signed the user in:

```ts
import { qualifiedSubject } from '@frontmcp/auth';

{ path: 'user.sub', op: 'in', value: ['1042', qualifiedSubject('1042', { issuer: PARTNER })] }
{ match: { 'user.subject': '1042', 'user.principalIssuer': PARTNER } }
```

A rule that leaves a user out needs that user of every issuer, or the subject alone:

```ts
{ path: 'user.sub', op: 'notIn', value: ['1042', qualifiedSubject('1042', { issuer: PARTNER })] }
{ path: 'user.subject', op: 'neq', value: '1042' } // subject 1042 of any issuer
```

Store relationships of such users under the same value, and publish to one of them with it as `audience.sub`:
`qualifiedSubject(subscriber.sub, { issuer: subscriber.principalIssuer })` for a stored subscriber. For an issuer with
several tenants, name `audience.tenantId` beside it: it is the owner's `auth.tenant`, now without `authorities` too. Put a
rule on `claims.iss` beside one on `claims.sub`. For tokens without an `iss` (`verifyIssuer: false`), the issuer is `''`.

**Verify:** a user of each issuer reaches the entries meant for them, and gets `AUTHORITY_DENIED` on the others; a user a
rule leaves out still gets `AUTHORITY_DENIED`, with a token of each issuer that names them.

#### BC2-241: `auth.issuerTenants` lists the tenants another issuer may name

**Package:** `@frontmcp/sdk, @frontmcp/auth` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-241-authissuertenants-lists-the-tenants-another-issuer-may-name)

**Applies when:** the server takes users of more than one issuer, or signs users in with `providers` in local mode (also
with one entry), and reads a tenant:

```bash
rg -n "additionalIssuers|verifyIssuer: false|mode: ['\"]local" -g '!node_modules' # the issuers
rg -n "tenantRequired|tenantId|tenant:" -g '!node_modules' # what reads a tenant
```

**Change:** list the tenants of each additional issuer, or of each such provider, or answer with a function:

```ts
auth: { ...auth, issuerTenants: { 'https://partner.example.com': ['globex'] } },
// a gateway that signs tokens for the users of every tenant
auth: { ...auth, issuerTenants: (issuer) => issuer === 'https://gateway.example.com' },
```

With a function as `auth.tenant`, list what it returns, not the claim. Where `auth.tenant` reads another claim than
`tenant`, list the tenants of each `id-jag` entry in its `tenants` too. A webhook subscription whose tenant is not listed
ends, and its owner subscribes again.

A caller whose tenant is not listed has no `user.tenantId`, so a rule that leaves a tenant out refuses them, and one that
asks for no tenant admits them. Beside the second, ask for the server's own users:

```ts
const ownUsersWithoutTenant = {
  conditions: [
    { path: 'user.tenantId', op: 'exists', value: false },
    { path: 'user.principalIssuer', op: 'exists', value: false },
  ],
};
```

**Verify:** a user of each additional issuer is served in its tenant, and the server log has no line that names
`auth.issuerTenants`.

#### BC2-242: `login.subject` with `per-account` hashes the value as it was submitted

**Package:** `@frontmcp/sdk, @frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-242-loginsubject-with-per-account-hashes-the-value-as-it-was-submitted)

**Applies when:** the server signs users in with `strategy: 'per-account'`:

```bash
rg -n "per-account" -g '!node_modules'
```

**Change:** set `ignoreCase: true` where `authenticate()` takes a value in any letter case, which keeps the `sub` of every
account:

```ts
login: { subject: { fromField: 'username', strategy: 'per-account', ignoreCase: true } },
```

For an API key or another value where letter case counts, change nothing in code. An account whose value has a capital
letter gets a new `sub` at its next sign-in, so move what your tools keep for it.

**Verify:** a user who signs in twice with the same value has the same `this.auth.user.sub`.

#### BC2-243: A server whose apps sign users in in several ways names each caller with the issuer

**Package:** `@frontmcp/sdk, @frontmcp/auth, @frontmcp/plugin-approval, @frontmcp/plugin-remember, @frontmcp/plugin-cache` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-243-a-server-whose-apps-sign-users-in-in-several-ways-names-each-caller-with-the-issuer)

**Applies when:** the server has `splitByApp: true` or standalone apps, and at least two of its apps, or an app and the
server, sign users in with an `auth` of their own:

```bash
rg -n "splitByApp|standalone:|approvalUserId|grantApproval\(" -g '!node_modules'
```

**Change:** nothing in code for most servers. Tell users that they approve tools and consent to clients once more. Where
your code names a user of the approval plugin, name the issuer of the app's sign-in too:

```ts
approvalUserId(sub, { principalIssuer: 'https://crm-idp.example.com' });
```

An app that accepts an issuer verifies its tokens with that issuer's own keys (`jwks` or `jwksUri` of the issuer): the
same issuer and subject are one caller at every app.

**Verify:** a user approves a tool once and is not asked again, and the `userId` of the approval's webhook starts with
`issuer-principal:`.

#### BC2-244: ContentView shows the source of a React component as text

**Package:** `@frontmcp/ui` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-244-contentview-shows-the-source-of-a-react-component-as-text)

**Applies when:** the app shows React components from their source with `@frontmcp/ui/renderer`:
`rg -n "registerAllRenderers|[rR]eactJsxRenderer|getRenderer\(" -g '!node_modules'`, and one of the texts it gives `ContentView` or
`renderContent()` is the source of a component you wrote. Also when a chart's JSON styles single rows with more than `fill`, or a
flow's JSON uses `domAttributes`.

**Change:** render that component with the JSX renderer itself:

```tsx
import { ContentView, reactJsxRenderer } from '@frontmcp/ui/renderer';

const preview = isComponent ? reactJsxRenderer.render(source) : <ContentView content={source} />;
```

`isComponent` is what your app knows about the text, such as the file it comes from, not what the text looks like. Style a row
of a chart with `fill`, and a node or an edge of a flow with `style`.

**Verify:** the component is rendered, and `ContentView` shows other content as before.

#### BC2-245: A remote app's circuit breaker counts the failures of the remote

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-245-a-remote-apps-circuit-breaker-counts-the-failures-of-the-remote)

**Applies when:** the server has remote apps (`App.remote()`), and a monitor, a test or your code waits for their circuit breaker to open:
`rg -n "REMOTE_CIRCUIT_OPEN|getCircuitBreakerStatus|resetCircuitBreaker" -g '!node_modules'`.

**Change:** nothing for most servers. HTTP 5xx answers open the circuit and mark the remote unhealthy, and so do calls without an
answer (a timeout, a lost connection) while the remote fails the gateway's own check too. A call the remote refuses (HTTP 401,
403, 404, 429, a JSON-RPC error), and one that runs past `timeout` while the remote works, fail for their caller alone. In a test,
let the remote fail:

```typescript
// 5 in a row open the circuit
remote.answerWith(new Response(null, { status: 503 }));
```

Watch refused calls by their own codes, `REMOTE_AUTH_ERROR` and `REMOTE_TOOL_EXECUTION_ERROR`.

**Verify:** five calls the remote answers with HTTP 403 leave the app's other tools callable, and `/readyz` stays 200.

#### BC2-246: sendElicitationResult answers a failed tool with the tool's own error result

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-246-sendelicitationresult-answers-a-failed-tool-with-the-tools-own-error-result)

**Applies when:** tools ask with `this.elicit()`, clients without elicitation use them, and a client, a prompt or a test reads the error text:
`rg -n "Error re-invoking" -g '!node_modules'`.

**Change:** a tool that fails after its question was answered now gives the error result of any call of the tool. Check the code in
place of the text:

```typescript
expect(result.isError).toBe(true);
expect(result._meta?.code).toBe('TICKET_OPEN');
```

**Verify:** a tool that throws after `this.elicit()` answers `sendElicitationResult` with its own message and code.

#### BC2-247: Tasks of tasks.runner: 'cli' count in the rate and concurrency limits

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-247-tasks-of-tasksrunner-cli-count-in-the-rate-and-concurrency-limits)

**Applies when:** a server runs its tasks in worker processes and sets limits:
`rg -n "runner: 'cli'" -g '!node_modules'` and `rg -n "rateLimit|concurrency|throttle" -g '!node_modules'`.

**Change:** raise the limits that long-running tasks need, or let them wait for a slot:

```typescript
@Tool({
  name: 'export_report',
  inputSchema: {},
  execution: { taskSupport: 'optional' },
  concurrency: { maxConcurrent: 1, queueTimeoutMs: 600_000 },
  timeout: { executeMs: 900_000 },
})
```

**Verify:** a task past `maxConcurrent` waits up to `queueTimeoutMs`, then ends with the error result `QUEUE_TIMEOUT`: `failed` under
2025-11-25, `completed` with `result.isError` under 2026-07-28.

#### BC2-248: The cache keys arguments by value, and leaves a call with a class instance uncached

**Package:** `@frontmcp/plugin-cache` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-248-the-cache-keys-arguments-by-value-and-leaves-a-call-with-a-class-instance-uncached)

**Applies when:** a cached tool's input schema returns instances of your own classes:
`rg -n "\.transform\(" -g '!node_modules'` in the tools with `cache`. Also when servers share a cache, or a cached tool takes
objects whose keys its caller chooses, such as `z.record()`.

**Change:** return plain values from the schema and build the instance in the tool:

```typescript
@Tool({
  name: 'quote',
  inputSchema: { price: z.string().transform((text) => ({ amount: text, currency: 'EUR' })) },
  cache: true,
})
class QuoteTool extends ToolContext {
  async execute({ price }: { price: { amount: string; currency: string } }) {
    return quoteFor(new Money(price.amount, price.currency));
  }
}
```

Update all servers that share a cache at once. For a tool whose caller chooses keys, start 2.0 with a new `keyPrefix` or an
empty cache.

**Verify:** a second call with the same arguments is served from the cache, and the log has no
`CachePlugin does not cache a call of`.

#### BC2-250: An agent's tools get parsed arguments without the tool flow, and its invoke tool runs that agent

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-250-an-agents-tools-get-parsed-arguments-without-the-tool-flow-and-its-invoke-tool-runs-that-agent)

**Applies when:** an agent sets `useToolFlow: false`, or two apps of the server have an agent with the same `id` (or the same `name`
without an `id`):

```bash
rg -n "useToolFlow: *false|@Agent\(" -g '!node_modules'
```

**Change:** add an argument that such a tool reads and its `inputSchema` does not declare to the schema. A client that calls
`<app>.invoke_<id>` of two agents with one id now reaches both: give each an `id` that says which is which.

**Verify:** a call of the agent runs its tool with the schema's defaults filled in, and each `invoke_<id>` tool answers as the
agent of its app.

#### BC2-251: Plain-object entries of a package keep every field they declare, and their inputSchema is checked in full

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-251-plain-object-entries-of-a-package-keep-every-field-they-declare-and-their-inputschema-is-checked-in-full)

**Applies when:** the server loads packages whose entries are plain objects, or you publish one:

```bash
rg -n "\.esm\(" -g '!node_modules'
```

**Change:** read the metadata those entries declare. Register the plugins and set the `authorities` it needs, and give each JSON
Schema `type: 'object'` at its root. Leave out a tool that does not load until its package is fixed:

```ts
app.esm('@acme/tools@^1.0.0', { namespace: 'acme', filter: { exclude: { tools: ['order'] } } });
```

In place of a specifier string (`tools: ['@acme/tools@^1.0.0']`), name the tools that load: `Tool.esm('@acme/tools@^1.0.0', 'refund')`.

**Verify:** the server starts, `tools/list` shows each package tool with its `title` and `annotations`, and a call each tool took
before still succeeds.

#### BC2-252: Two skills with one id stop the server

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-252-two-skills-with-one-id-stop-the-server)

**Applies when:** two skills of the server have the same `id`, or the same `name` without an `id`, across its apps, `SKILL.md`
directories and packages:

```bash
rg -n -A3 "@Skill\(|skill\(" -g '*.ts' -g '!node_modules'
rg -n "^(id|name):" -g 'SKILL.md' -g '!node_modules'
```

**Change:** give one of the two an `id` of its own:

```ts
@Skill({ id: 'ops-runbook', name: 'runbook', skillPath: ['ops', 'runbook'], description: 'Runbook of operations' })
```

A client that loads that skill with `skills/load` or `GET /skills/{id}` names it by the new id.

A skill of a package you do not write, two versions of one package included, is left out with the filter of one app:

```ts
App.esm('@acme/skills@^1.0.0', { filter: { exclude: { skills: ['runbook'] } } });
```

**Verify:** the server starts, and a read of each skill's `SKILL.md` answers with its own text.

#### BC2-253: A workflow registered at runtime is listed for, and run by, the caller who registered it

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-253-a-workflow-registered-at-runtime-is-listed-for-and-run-by-the-caller-who-registered-it)

**Applies when:** the server sets `jobs.allowDynamicRegistration`, and callers run what another caller registered:

```bash
rg -n "allowDynamicRegistration|register_workflow" -g '!node_modules'
```

**Change:** declare the workflows several callers share with `@Workflow`. Let other callers run a workflow your own code
registers with an `execute` rule:

```ts
scope.workflows.registerDynamic({
  kind: WorkflowKind.DYNAMIC,
  provide: 'nightly',
  metadata: { name: 'nightly', steps, permissions: [{ action: 'execute', roles: ['ops'] }] },
  registeredAt: Date.now(),
});
```

**Verify:** each caller is listed the workflows it registered and the declared ones, and runs them.

#### BC2-254: The apps a token names in `authorized_apps` cover every kind of entry, not only tools and routes

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-254-the-apps-a-token-names-in-authorized_apps-cover-every-kind-of-entry-not-only-tools-and-routes)

**Applies when:** `auth.incrementalAuth` is set, and a client signs in for some of the server's apps and uses the resources, prompts,
jobs, skills, events or channels of another:

```bash
rg -n "incrementalAuth|authorized_apps|authorizedAppIds" -g '!node_modules'
```

**Change:** request every app the client uses when the user signs in, or open the `authUrl` of the `AUTHORIZATION_REQUIRED`
answer to add one. An entry every token may use belongs to no app: declare it on the server. Give a job or event that
several apps declare a class and a name of its own in each: one class for all of them needs the grant of the app that declares
it last. Install Skilled OpenAPI on the server when every token may use the skills of its bundle: on an app they need its grant.

```ts
@FrontMcp({
  info: { name: 'desk', version: '2.0.0' },
  apps: [NotesApp, PayrollApp],
  resources: [HelpResource], // needs no app grant
  auth: { mode: 'local', incrementalAuth: { enabled: true } },
})
export default class Server {}
```

**Verify:** a client signed in with `apps=notes` reads the resources and prompts of `notes`, and gets `AUTHORIZATION_REQUIRED`
with an `authUrl` for those of another app.

#### BC2-255: `this.fetch` requests `http` and `https` URLs only

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-255-thisfetch-requests-http-and-https-urls-only)

**Applies when:** a tool, resource, prompt, agent or job calls `this.fetch()` with a `data:` or `blob:` URL:

```bash
rg -n "this\.fetch\(" -g '!node_modules'
rg -n "['\"\`](data|blob):" -g '!node_modules'
```

**Change:** read such a URL with the runtime's own `fetch`:

```ts
const image = await fetch('data:image/png;base64,iVBORw0KGgo=');
```

**Verify:** the tool answers as before, and no call fails with `EGRESS_DENIED` naming a URL's scheme.

#### BC2-256: A request listener on a loopback address answers its loopback names

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-256-a-request-listener-on-a-loopback-address-answers-its-loopback-names)

**Applies when:** your own `http.Server`, or a framework's, runs `createRequestListener()` or `createHandler()` on a loopback address, and
clients reach it under another name, such as through nginx or a tunnel on the same machine that passes the name on in `Host` or
`X-Forwarded-Host`:

```bash
rg -n "createRequestListener|createHandler\(" -g '!node_modules'
```

**Change:** name the public host:

```bash
export FRONTMCP_PUBLIC_URL=https://mcp.example.com
```

`allowedHosts` and `FRONTMCP_ALLOWED_HOSTS` name it as well, and replace the loopback names and the derived `Origin` check: add the name
a health check on the machine uses, such as `127.0.0.1:3000`, and set `allowedOrigins`.

**Verify:** a request through the proxy and a local health check are answered as before, and no answer is
`403 {"error":"Forbidden","message":"Invalid Host header"}` or `"Invalid X-Forwarded-Host header"`.

#### BC2-257: The server's own resources serve a URI before a remote server's

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-257-the-servers-own-resources-serve-a-uri-before-a-remote-servers)

**Applies when:** the server has an `App.remote()` app or a `Resource.remote()` entry, and a resource or template of its own whose URI the
remote server lists too:

```bash
rg -n "(App|app|Resource)\.remote\(" -g '!node_modules'
```

**Change:** nothing, when the server's own resource is the one to serve. Else remove the local resource, or give it another URI.

**Verify:** `resources/list` names one resource for each URI, and `resources/read` answers with the content of the one you expect.

#### BC2-258: Which session a full server releases, and which request opens one on a Worker

**Package:** `@frontmcp/sdk, @frontmcp/edge` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-258-which-session-a-full-server-releases-and-which-request-opens-one-on-a-worker)

**Applies when:** the server has an `auth` that signs users in, serves clients of a protocol before 2026-07-28, and reaches
`transport.sessions.maxSessions` (10,000 by default):

```bash
rg -n "maxSessions|SESSION_LIMIT_REACHED" -g '!node_modules'
```

or it runs on Cloudflare Workers with `sessions`:

```bash
rg -n "sessions: \{|FRONTMCP_SESSIONS" -g '!node_modules'
```

**Change:** raise `maxSessions` when one user, such as a service account, keeps very many sessions open at once. On Workers, set the
secret that session ids are encrypted with, in every auth mode, before the deploy. Clients then open new sessions, on the
`404` their old ones get:

```bash
npx wrangler secret put MCP_SESSION_SECRET   # openssl rand -hex 32
```

**Verify:** no `initialize` is answered `503` with `SESSION_LIMIT_REACHED`, or `500` with `SESSION_SECRET_REQUIRED`.

#### BC2-259: An app with its own endpoint keeps its events under its own keys

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-259-an-app-with-its-own-endpoint-keeps-its-events-under-its-own-keys)

**Applies when:** the server serves MCP events from apps with endpoints of their own, and keeps them in Redis or SQLite:

```bash
rg -n "splitByApp|standalone:" -g '!node_modules'
rg -n -A6 "events:" -g '!node_modules' | rg "redis|sqlite"
```

**Change:** nothing in code. Clients of those apps subscribe again after the upgrade.

**Verify:** a client that subscribes after the upgrade receives the events of its app, and the store's keys hold `:app:`.

#### BC2-260: A sign-in that links a provider keeps what `authenticate()` returned

**Package:** `@frontmcp/sdk, @frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-260-a-sign-in-that-links-a-provider-keeps-what-authenticate-returned)

**Applies when:** the server is in local mode with `authenticate()` and `providers`, or in remote mode with tools that use
`this.credentials`:

```bash
rg -n "authenticate:|authenticate\(|this\.credentials" -g '!node_modules'
```

**Change:** nothing in code. Check that the `claims` your `authenticate()` returns are ones you want in the token, and let a
tool ask again for a credential that a user stored in an earlier session or with another client.

**Verify:** after a sign-in that links a provider, the token has the claims of `authenticate()`.

#### BC2-261: The token says when a provider did not verify the user's email

**Package:** `@frontmcp/sdk, @frontmcp/auth` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-261-the-token-says-when-a-provider-did-not-verify-the-users-email)

**Applies when:** users sign in with a provider and your code reads `email`:

```bash
rg -n "user\.email|claims\.email|email_verified" -g '!node_modules'
```

**Change:** treat an `email` beside `email_verified: false` as one that nobody checked, not as an address the user owns: the
user typed it, or their provider does not say that it is verified. For a provider that checks addresses and never says
so, set `verifiesEmail: true` on its entry (BC2-545).

**Verify:** the token of a user whose provider has not verified the email, or does not say, carries `email_verified:
false`, and `/oauth/userinfo` answers it.

#### BC2-262: An empty list of clients or domains admits none

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-262-an-empty-list-of-clients-or-domains-admits-none)

**Applies when:** the config sets one of these lists, and it can be empty:

```bash
rg -n "allowedClientIds|allowedRedirectUris|allowedDomains" -g '!node_modules'
```

**Change:** leave the option out where you mean no list:

```ts
dcr: { ...(uris.length && { allowedRedirectUris: uris }) },
```

**Verify:** a client registers and signs in with the config of each environment.

#### BC2-263: In production the addresses of providers are https

**Package:** `@frontmcp/sdk, @frontmcp/auth` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-263-in-production-the-addresses-of-providers-are-https)

**Applies when:** a server that runs in production (every `NODE_ENV` but `development` and `test`, see BC2-216) has a
provider on http:

```bash
rg -n "http://" -g '!node_modules' | rg -i "provider|issuer|endpoint|tokenUrl|jwksUrl|authorizeUrl|remote"
```

**Change:** use the https address of each provider. With a provider on a loopback address, set its keys in
`providerConfig.jwks`: in production the server reads none from there.

**Verify:** the server starts with `NODE_ENV=production`, and a user signs in.

#### BC2-264: A provider's RSA key needs at least 1024 bits

**Package:** `@frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-264-a-providers-rsa-key-needs-at-least-1024-bits)

**Applies when:** the log of 1.x has the warning about an RSA key smaller than 2048 bits. This prints the length of each RSA key
of a provider:

```bash
curl -s https://idp.example.com/.well-known/jwks.json | node -e 'JSON.parse(require("fs").readFileSync(0)).keys.filter((k) => k.kty === "RSA").forEach((k) => console.log(k.kid, Buffer.from(k.n, "base64url").length * 8))'
```

**Change:** have the provider publish and sign with a key of 2048 bits or more.

**Verify:** the log has no line about a short RSA key.

#### BC2-265: Subjects that start with `client:` are kept for clients

**Package:** `@frontmcp/sdk, @frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-265-subjects-that-start-with-client-are-kept-for-clients)

**Applies when:** the subjects of your users start with `client:`:

```bash
rg -n "client:\$\{|'client:" -g '!node_modules'
```

**Change:** return another `sub`, and move what your tools keep under the old one. In remote mode, have the provider issue
another subject:

```ts
authenticate: async ({ fields }) => ({ ok: true, sub: `account:${fields.account}` }),
```

**Verify:** each of your users signs in.

#### BC2-266: A token bound to anything but a DPoP key is refused

**Package:** `@frontmcp/sdk, @frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-266-a-token-bound-to-anything-but-a-dpop-key-is-refused)

**Applies when:** the provider issues tokens bound to a client certificate (mutual TLS). This prints the `cnf` of a token:

```bash
node -p 'JSON.parse(Buffer.from(process.argv[1].split(".")[1], "base64url")).cnf' "$TOKEN"
```

**Change:** turn the certificate binding off for this server's tokens at the provider, or use DPoP with `auth: { ..., dpop: {} }`.

**Verify:** a call with a token of the provider answers 200.

#### BC2-267: The filesystem store names its files with capitals percent-encoded

**Package:** `@frontmcp/utils` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-267-the-filesystem-store-names-its-files-with-capitals-percent-encoded)

**Applies when:** a server or a script uses the filesystem store, or reads its directory:

```bash
rg -n "FileSystemStorageAdapter|type: 'filesystem'" -g '!node_modules'
```

**Change:** nothing in code. Stop the 1.x servers that use the directory before the first 2.0 server starts there, and let
that start write to the directory.

**Verify:** after the start, a key with a capital letter is still read, and its file name has `%` and two hexadecimal digits for it.

#### BC2-270: A text condition in a rule needs a text, and `matches` a pattern of the server

**Package:** `@frontmcp/auth` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-270-a-text-condition-in-a-rule-needs-a-text-and-matches-a-pattern-of-the-server)

**Applies when:** a rule of `authorities` compares texts with a value from the arguments or the claims:

```bash
rg -n "op: '(matches|startsWith|endsWith|contains)'" -g '!node_modules'
```

**Change:** write a `matches` pattern in the rule. Leave an optional argument out of such a rule, or give it a default in the
`inputSchema`: a call without a text for it is refused.

**Verify:** the server starts, and a call with the argument filled in is answered as in 1.x.

#### BC2-271: The authorities of a prompt read its arguments

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-271-the-authorities-of-a-prompt-read-its-arguments)

**Applies when:** a `@Prompt` has a rule that reads the input:

```bash
rg -n -A12 "@Prompt\(" -g '!node_modules' | rg "fromInput|'input\."
```

**Change:** read each such rule once as the rule of a tool: it now decides by the arguments.

**Verify:** `prompts/get` answers for an argument the rule admits, and refuses one it doesn't.

#### BC2-272: The page of a tool the caller is not listed, and a skill it may not use, answer as unknown

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-272-the-page-of-a-tool-the-caller-is-not-listed-and-a-skill-it-may-not-use-answer-as-unknown)

**Applies when:** a client or a test reads the page of a tool its caller is not listed, or subscribes to a skill, or a tool with
`servingMode: 'direct-url'` has an `enabled` source:

```bash
rg -n "direct-url|ui://widget/|skill://" -g '!node_modules'
```

**Change:** read pages and subscribe to skills as a caller who may use them. In an `enabled` source of a `direct-url` tool, answer
for `get(undefined)`.

**Verify:** the pages of the tools in `tools/list` load, also in a frame.

#### BC2-273: An agent's model is given the tools its caller may use

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-273-an-agents-model-is-given-the-tools-its-caller-may-use)

**Applies when:** the tools of an agent have `authorities` or `enabled`, or `publicAccess` lets anonymous callers call an agent
that inherits tools (`execution.inheritParentTools`):

```bash
rg -n "@Agent\(" -g '!node_modules'
```

**Change:** where the agent's instructions name such a tool, say what to do when it is not there.

**Verify:** the agent answers a caller who may not use the tool.

#### BC2-274: In production an agent's model reads an error ID in place of an internal message

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-274-in-production-an-agents-model-reads-an-error-id-in-place-of-an-internal-message)

**Applies when:** an agent relies on the message of a tool's plain `Error` in production:

```bash
rg -n "throw new Error\(" -g '*.tool.ts' -g '!node_modules'
```

**Change:** in the tools of an agent, throw a `ToolError` for a failure the model can act on (`No such city; use the English name`).

**Verify:** with `NODE_ENV=production`, the agent goes on after a tool failed with a `ToolError`.

#### BC2-275: A remembered approval holds for one tenant and one host the code returns to

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-275-a-remembered-approval-holds-for-one-tenant-and-one-host-the-code-returns-to)

**Applies when:** users approve clients (`consent`, or a client the server does not know), or your code calls a `ConsentStore`:

```bash
rg -n "rememberConsent|ConsentStore|consentRecordKey" -g '!node_modules'
```

**Change:** pass `consentDestinationOf(redirectUri)` to `ConsentStore.get()`, `delete()` and `consentRecordKey()`. Tell users that
they approve their clients once more.

**Verify:** a second sign-in of the same client is not asked again.

#### BC2-276: Each question of a tool gets the answer that was given to it

**Package:** `@frontmcp/sdk, @frontmcp/storage-sqlite` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-276-each-question-of-a-tool-gets-the-answer-that-was-given-to-it)

**Applies when:** the message or the schema of a question is built with a time, a random ID or data that changes:

```bash
rg -n "this\.elicit\(" -g '!node_modules'
```

**Change:** take what changes out of the question, or read it once before the call and pass it as an argument.

**Verify:** with a 2026-07-28 client, the tool finishes after one answer per question. The log has no
`elicit: a question of "<tool>" is another one than when it was answered`.

#### BC2-280: An event stream ends when the token of its reader expires

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-280-an-event-stream-ends-when-the-token-of-its-reader-expires)

**Applies when:** an MCP client of yours, other than FrontMCP's, opens `events/stream`, or a `connect()` client whose token or
user expires subscribes to events:

```bash
rg -n "events/stream|events\.subscribe\(" -g '!node_modules'
```

**Change:** open the next stream when one completes, with a token that is still valid and the cursor of the last `event` or
`heartbeat`. When the subscription of a `connect()` client ends with an `EventSubscriptionTerminatedError`, connect again with
a new token.

**Verify:** with tokens that live a minute, the client still gets an event published after two.

#### BC2-281: The server alone decides what runs as a task under 2026-07-28

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-281-the-server-alone-decides-what-runs-as-a-task-under-2026-07-28)

**Applies when:** a client sends a `task` parameter under protocol 2026-07-28, or starts tasks on a Worker without sessions:

```bash
rg -n "task: \{" -g '!node_modules'
```

**Change:** declare the `io.modelcontextprotocol/tasks` extension in the client's capabilities and leave `task` out. On a Worker
without sessions, sign the caller in to start tasks.

**Verify:** a call of a tool with `taskSupport: 'optional'` answers `resultType: 'task'` to a client that declares the extension.

#### BC2-282: The fetch handler refuses an array of messages

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-282-the-fetch-handler-refuses-an-array-of-messages)

**Applies when:** a client posts JSON-RPC batches to a server on a fetch handler:

```bash
rg -n "JSON\.stringify\(\[" -g '!node_modules'
```

**Change:** send each message in a request of its own.

**Verify:** no request of your clients is answered `400` with `-32600`.

#### BC2-283: In production a failed run keeps an error ID in place of an internal message

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-283-in-production-a-failed-run-keeps-an-error-id-in-place-of-an-internal-message)

**Applies when:** a client, a dashboard, a test or a channel with a `job-completion` source reads the `error` of a run in
production:

```bash
rg -n "get_job_status|get_workflow_status|job://runs|job-completion" -g '!node_modules'
```

**Change:** in jobs, throw a `PublicMcpError` (or call `this.fail()`) for a failure whose reason the caller should read, and look
up any other by its error ID in the server's log.

**Verify:** with `NODE_ENV=production`, a run that failed with a `PublicMcpError` keeps its message in `get_job_status`.

#### BC2-284: An in-process session belongs to one issuer, tenant and subject

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-284-an-in-process-session-belongs-to-one-issuer-tenant-and-subject)

**Applies when:** your code calls `setAuthInfo()` for more than one caller, or stores the session ID of an in-process call:

```bash
rg -n "setAuthInfo\(|createInMemoryServer\(" -g '!node_modules'
```

**Change:** subscribe to resources again after `setAuthInfo()` names another caller. Pass a `sessionId` in `authContext` where
calls must share a session you choose.

**Verify:** after `setAuthInfo()` with another caller, a tool that returns `this.context.sessionId` returns another one.

#### BC2-285: The session keys of a server on Redis name the server

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-285-the-session-keys-of-a-server-on-redis-name-the-server)

**Applies when:** a server keeps its sessions on Redis or Upstash with the default `keyPrefix`, or runs in distributed mode, and
two deployments or servers share the store, its instances have different `info.name`s, or an ACL rule, a dashboard or a script
names its keys:

```bash
rg -n "mcp:(session|ha|bus):|keyPrefix: 'mcp:'" -g '!node_modules'
```

**Change:** expect clients to open a new session once after the update. Give every instance of a deployment the same `info.name`,
and two deployments of the same server on one Redis a `keyPrefix` each. Name the new keys in ACL rules and scripts.

**Verify:** `redis-cli --scan --pattern '*:session:*'` lists keys that start with `mcp:` and a hash of the server's name, or with
your own `keyPrefix`.

#### BC2-286: Instances act once on each message from another, within a minute

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-286-instances-act-once-on-each-message-from-another-within-a-minute)

**Applies when:** more than one instance shares a Redis: distributed mode (`FRONTMCP_DEPLOYMENT_MODE=distributed`, the `distributed`
build target), or `transport.persistence` with Redis:

```bash
rg -n "distributed|persistence" -g 'frontmcp.config.*' -g 'src/**/*.ts'
```

**Change:** deploy 2.0 on every instance at once, not one after the other, and keep the clocks of the hosts within a minute of
each other (NTP). In distributed mode with a `redis.keyPrefix` of your own this matters most: 1.x and 2.0 instances find the same
stored sessions but not each other's heartbeats, and take over each other's sessions. Questions that wait for a
`sendElicitationResult` are best answered before the update, or asked again after it.

**Verify:** a request sent to an instance that does not own the session is answered, and a `DELETE` answers `204`.

#### BC2-287: A `DELETE` answers 503 until the session store is reached

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-287-a-delete-answers-503-until-the-session-store-is-reached)

**Applies when:** the server keeps sessions in Redis or Upstash and a client of yours ends its session with `DELETE`:

```bash
rg -n "persistence" -g '!node_modules'
```

**Change:** repeat a `DELETE` answered `503` after the `Retry-After` seconds.

**Verify:** with Redis stopped before the server starts, a `DELETE` answers `503`; once Redis runs, it answers `204`.

#### BC2-288: Rate limits count a user per tenant wherever they count users

**Package:** `@frontmcp/sdk, @frontmcp/guard` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-288-rate-limits-count-a-user-per-tenant-wherever-they-count-users)

**Applies when:** the server sets `auth.tenant` and a `partitionBy` function reads `sessionId`:

```bash
rg -n "partitionBy: \(" -g '!node_modules'
```

**Change:** read `ctx.userId` and `ctx.tenant` in the function in place of `ctx.sessionId`.

**Verify:** one user signed in at two tenants has the full limit in each.

#### BC2-290: In production `/healthz` names the runtime when `health.includeDetails` is on

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-290-in-production-healthz-names-the-runtime-when-healthincludedetails-is-on)

**Applies when:** a monitor or a script reads `runtime` from `/healthz` of a server in production:

```bash
rg -n "healthz" -g '!node_modules'
```

**Change:** set `includeDetails` where the monitor needs it:

```ts
@FrontMcp({ health: { includeDetails: true } })
```

**Verify:** `curl -s https://<server>/healthz` has what the monitor reads.

#### BC2-291: A number in an `Mcp-Param-*` header is spelled in decimal

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-291-a-number-in-an-mcp-param--header-is-spelled-in-decimal)

**Applies when:** a client or gateway of your own builds `Mcp-Param-*` headers:

```bash
rg -n -i "mcp-param-" -g '!node_modules'
```

**Change:** write a number as `String(value)` or `JSON.stringify(value)` does.

**Verify:** a `tools/call` of that client with a number in a header answers 200.

#### BC2-292: A caller holds up to 500 `subscriptions/listen` streams open

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-292-a-caller-holds-up-to-500-subscriptionslisten-streams-open)

**Applies when:** many clients of a 2026-07-28 server listen as one user, or from one IP without a sign-in:

```bash
rg -n "subscriptions/listen|FRONTMCP_TRUST_PROXY" -g '!node_modules'
```

**Change:** set `FRONTMCP_TRUST_PROXY=1` behind a proxy that sets the client's address, and open one stream per client.

**Verify:** the log of a load test has no 429 on `subscriptions/listen`.

#### BC2-293: `partitionBy: 'userId'` counts a session without a user under its client IP

**Package:** `@frontmcp/guard, @frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-293-partitionby-userid-counts-a-session-without-a-user-under-its-client-ip)

**Applies when:** a server that admits anonymous callers has a limit with `partitionBy: 'userId'`:

```bash
rg -n "partitionBy: 'userId'" -g '!node_modules'
```

**Change:** set `FRONTMCP_TRUST_PROXY=1` behind a proxy, and check that the limit fits the users of one address.

**Verify:** anonymous users at two addresses each have the whole limit.

#### BC2-294: Failed sign-ins are limited per client IP

**Package:** `@frontmcp/sdk, @frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-294-failed-sign-ins-are-limited-per-client-ip)

**Applies when:** the server is in local mode with `authenticate()`, or has clients with a `client_secret`, and runs behind a proxy:

```bash
rg -n "authenticate:|authenticate\(|clientSecret|FRONTMCP_TRUST_PROXY" -g '!node_modules'
```

**Change:** set `FRONTMCP_TRUST_PROXY=1` behind a proxy that sets the client's address.

**Verify:** the server's log names the address of the client, not of the proxy, for a request.

#### BC2-295: The page of a `'direct-url'` widget has an origin of its own

**Package:** `@frontmcp/sdk, @frontmcp/uipack, @frontmcp/ui` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-295-the-page-of-a-direct-url-widget-has-an-origin-of-its-own)

**Applies when:** a tool's widget is served by `'direct-url'`, and it uses `fetch()`, module scripts, fonts, cookies or storage:

```bash
rg -n "direct-url|localStorage|sessionStorage|document\.cookie" -g '!node_modules'
```

**Change:** call the server through the bridge and put code that reads storage in a `try`, or serve the page yourself with `servingMode: 'custom-url'`.

**Verify:** the widget renders and works in the host, and the browser's console has no error of storage or CORS.

#### BC2-296: Startup refuses an entry of `throttle.ipFilter` that is no address

**Package:** `@frontmcp/guard, @frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-296-startup-refuses-an-entry-of-throttleipfilter-that-is-no-address)

**Applies when:** the config sets one of these lists:

```bash
rg -n "allowList|denyList" -g '!node_modules'
```

**Change:** write each range with a prefix length, and filter the empty entries of a split variable:

```ts
denyList: (process.env.DENY ?? '').split(',').filter(Boolean),
```

**Verify:** the server starts with the config of each environment.

#### BC2-297: In production packages are loaded over https

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-297-in-production-packages-are-loaded-over-https)

**Applies when:** a server that runs with `NODE_ENV=production` loads packages with a `loader`:

```bash
rg -n "registryUrl|loader:" -A3 -g '!node_modules' | rg "http://"
```

**Change:** use the https address, or a loopback address where a sidecar on the same host reaches the registry.

**Verify:** the server starts with `NODE_ENV=production`, and `tools/list` has the tools of the package.

#### BC2-298: The client reads that a call to a remote app failed, the log why

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-298-the-client-reads-that-a-call-to-a-remote-app-failed-the-log-why)

**Applies when:** a client, a test or a prompt reads the text of a failed remote call:

```bash
rg -n "Remote (tool|resource|prompt) " -g '!node_modules'
```

**Change:** match the code (`REMOTE_TOOL_EXECUTION_ERROR`) instead of the text, and throw `PublicMcpError` from a mapper whose
message the user should read.

**Verify:** stop the remote and call one of its tools: the client gets the text above, and the log has the cause.

#### BC2-299: The gateway reads up to 16 MiB of one answer of a remote app

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-299-the-gateway-reads-up-to-16-mib-of-one-answer-of-a-remote-app)

**Applies when:** a remote app returns results of more than 16 MiB in one answer:

```bash
rg -n "App\.remote\(|\.remote\(" -g '!node_modules'
```

**Change:** page the result at the remote, or return a link to it.

**Verify:** the tools with the largest results answer through the gateway.

#### BC2-300: In production, a Skilled OpenAPI call that could not be made names what failed and an error ID

**Package:** `@frontmcp/plugin-skilled-openapi` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-300-in-production-a-skilled-openapi-call-that-could-not-be-made-names-what-failed-and-an-error-id)

**Applies when:** a client, a workflow script or a test reads the `error` of a Skilled OpenAPI action that got no answer, or a `SkilledOpenApiCredentialResolver` throws an error whose message is for the caller.

**Find:** `rg -n "ECONNREFUSED|fetch failed|ssrf check|auth resolution failed|SkilledOpenApiCredentialResolver" -g '!node_modules'`

**Change:** compare the part of `error` before `(error ID:`, and throw `PublicMcpError` from the resolver for a message the caller has to read. Look for the reason in the server's log, under the error ID.

**Verify:** with `NODE_ENV=production`, an action of a service that is not running answers `request to the service failed (error ID: err_...)`, and the log has a warning with that ID.

#### BC2-301: A Skilled OpenAPI action sends a connected credential only to the origins its provider lists

**Package:** `@frontmcp/plugin-skilled-openapi` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-301-a-skilled-openapi-action-sends-a-connected-credential-only-to-the-origins-its-provider-lists)

**Applies when:** `SkilledOpenApiPlugin.init({ authProviders })` names a provider of `authProvidersVault` that has `origins`: `rg -n "authProviders|origins:" -g '!node_modules'`

**Change:** compare the `baseUrl` of the services in your bundle with the `origins` of the provider, and add each origin that is missing: `https://api.example.com`, or `https://*.example.com` for every subdomain.

**Verify:** an action of each service answers as before, and none fails with `auth resolution failed`.

#### BC2-302: The comparison of two skill bundles covers their services and auth bindings

**Package:** `@frontmcp/adapters, @frontmcp/plugin-skilled-openapi` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-302-the-comparison-of-two-skill-bundles-covers-their-services-and-auth-bindings)

**Applies when:** your code calls `diffBundles()` or `formatDiffSummary()`, builds a `BundleDiff`, or a log filter reads the summary of an applied bundle: `rg -n "diffBundles|formatDiffSummary|BundleDiff|bundle-sync" -g '!node_modules'`

**Change:** add `changedServices: []` and `changedAuthBindingRefs: []` to a `BundleDiff` you build, and let the log filter accept text after `ops`.

**Verify:** `tsc` passes, and the filter matches the line of a bundle whose service moved.

#### BC2-303: The CodeCall review denies a call of a tool that is switched off

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-303-the-codecall-review-denies-a-call-of-a-tool-that-is-switched-off)

**Applies when:** `CodeCallPlugin.init({ review })` is set on a server where a tool has `enabled`: `rg -n "review:|enabled:" -g '!node_modules'`

**Change:** nothing in the server. A client or a test that expects `needs_changes` or `needs_approval` for a call of a tool that is off expects `denied`.

**Verify:** a script that calls such a tool answers `denied`.

#### BC2-304: A CodeCall script's namespaces hold only the tools its caller is offered, and a hidden tool answers as an unknown one

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-304-a-codecall-scripts-namespaces-hold-only-the-tools-its-caller-is-offered-and-a-hidden-tool-answers-as-an-unknown-one)

**Applies when:** a server with `CodeCallPlugin` has tools named `<namespace>.<method>` with `authorities`, `enabled` or `availableWhen`, or a client reads the error of `codecall.invoke`: `rg -n "authorities:|enabled:|availableWhen:|Access denied" -g '!node_modules'`

**Change:** in stored scripts and prompts, call a tool whose rule reads its arguments by its name (with `review`, the `availability` rule denies such a tool):

```js
await callTool('reports.publish', { id: 'r1' }); // not reports.publish({ id: 'r1' })
```

**Verify:** `return Object.keys(<namespace>);` lists the tools the caller finds with `codecall.search`.

#### BC2-305: CodeCall refuses a script in which `<!--` can be read in two ways

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-305-codecall-refuses-a-script-in-which----can-be-read-in-two-ways)

**Applies when:** a stored or generated CodeCall script has `<!--` outside a string: `rg -n "<!--" -g '!node_modules' -g '*.{js,ts}'`

**Change:** a comment starts with `//`; the operators have spaces between them (`a < !--b`).

**Verify:** `codecall.execute` runs the script, without `AMBIGUOUS_SYNTAX` in its error.

#### BC2-306: A CodeCall script writes at most 1 MB with `mcpLog` and `mcpNotify`

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-306-a-codecall-script-writes-at-most-1-mb-with-mcplog-and-mcpnotify)

**Applies when:** stored CodeCall scripts log whole records: `rg -n "mcpLog\(|mcpNotify\(" -g '!node_modules'`

**Change:** log an id or a count, and return the records or keep them with `keep(name, value)`.

**Verify:** the server's log has no line that starts with `Dropping the rest of what this script logs`.

#### BC2-310: The structured log writes an object as JSON does

**Package:** `@frontmcp/observability, @frontmcp/utils` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-310-the-structured-log-writes-an-object-as-json-does)

**Applies when:** the server logs class instances or objects with a `toJSON()` and sets `redactFields`, or your code calls
`redactFields()`:

```bash
rg -n "redactFields|type: 'callback'" -g '!node_modules'
```

**Change:** nothing for most servers. A callback sink that tests the class of a logged value reads its members instead.

**Verify:** a log line of an object with a `toJSON()` shows what the method returns.

#### BC2-311: The span of a request a tool sends names no query values

**Package:** `@frontmcp/observability` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-311-the-span-of-a-request-a-tool-sends-names-no-query-values)

**Applies when:** a dashboard, an alert or a sampling rule reads query values from `url.full`:

```bash
rg -n "url\.full|URL_FULL" -g '!node_modules'
```

**Change:** match on the path or the query names, or set the value you need as an attribute of your own with
`this.telemetry.setAttributes()`.

**Verify:** the client span of a request with a query has `REDACTED` for each value.

#### BC2-312: The OTLP log sink does not follow redirects

**Package:** `@frontmcp/observability` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-312-the-otlp-log-sink-does-not-follow-redirects)

**Applies when:** the server exports logs with an `otlp` sink:

```bash
rg -n "type: 'otlp'|OTEL_EXPORTER_OTLP" -g '!node_modules'
```

**Change:** when `curl -si -X POST <endpoint>/v1/logs` answers with a 3xx status, set the endpoint to the URL in its
`location` header.

**Verify:** the console shows no `[OtlpSink] Export failed` line, and the logs arrive at the collector.

#### BC2-313: Only its own user reads a server's log and process files

**Package:** `@frontmcp/sdk, frontmcp` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-313-only-its-own-user-reads-a-servers-log-and-process-files)

**Applies when:** a log collector, a script or a colleague reads `~/.frontmcp/logs` or `~/.frontmcp/pids` as another user
than the one the server runs as:

```bash
rg -n "\.frontmcp/(logs|pids)|dev\.log" -g '!node_modules'
```

**Change:** set `FRONTMCP_LOG_DIR` to a folder that user can read. For the logs of `frontmcp start` and `daemon start`,
make `~/.frontmcp/logs` a symbolic link to it.

**Verify:** `ls -ld ~/.frontmcp/logs` shows `drwx------`, and the collector still gets new lines.

#### BC2-314: The HTTP skill documents give the tools of the caller's `tools/list`

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-314-the-http-skill-documents-give-the-tools-of-the-callers-toolslist)

**Applies when:** a client reads `/llm_full.txt` or `GET /skills/{id}`, and a skill names a tool that has `authorities` or that `publicAccess` leaves out.

**Change:** let the client sign in with a token that satisfies the tool's `authorities`, under `skillsConfig.auth: 'inherit'`. In a custom route, pass `authInfo` to `formatSkillsForLlmFull()`.

**Verify:** the document names no tool the client needs after `Missing:`.

#### BC2-315: The HTTP skill documents are not cached by clients or proxies

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-315-the-http-skill-documents-are-not-cached-by-clients-or-proxies)

**Applies when:** a proxy or CDN in front of the server keeps `/llm.txt`, `/llm_full.txt` or `/skills`.

**Change:** let the proxy pass the requests on, and set `skillsConfig.cache` to keep the documents on the server. Only for skills every caller may read, give the proxy a rule with a time of its own.

**Verify:** `curl -sI -X GET <url>/llm.txt` shows `cache-control: no-store`.

#### BC2-316: `ui.contentSecurity` keeps three `position` values in a `style` attribute

**Package:** `@frontmcp/uipack` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-316-uicontentsecurity-keeps-three-position-values-in-a-style-attribute)

**Applies when:** a widget with `ui.contentSecurity` sets a computed `position` in a `style` attribute:

```bash
rg -n "contentSecurity|sanitizeHtml|position:\s*(inherit|initial|unset|revert|attr)" -g '!node_modules'
```

**Change:** write `static`, `relative` or `absolute`, or move the declaration to a rule in a `<style>` element.

**Verify:** the widget page has the element where it was.

#### BC2-317: The bundle of a prebuilt manifest is a JavaScript file with a plain name

**Package:** `frontmcp` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-317-the-bundle-of-a-prebuilt-manifest-is-a-javascript-file-with-a-plain-name)

**Applies when:** a package ships a `*.manifest.json` that `frontmcp build` did not write, or an app is named after a file
npm reads:

```bash
rg -n -uu '"bundle":' -g '*.manifest.json' -g '!node_modules'
```

**Change:** build the package with `frontmcp build --target node`. In a manifest you write by hand, name the bundle with
letters, digits, `.`, `_` and `-`, and end it in `.js`, `.mjs` or `.cjs`.

**Verify:** `frontmcp install <package>` ends with `Installed "<name>" successfully.`

#### BC2-318: The active skills of a session are kept in its session store

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-318-the-active-skills-of-a-session-are-kept-in-its-session-store)

**Applies when:** clients activate skills on a server with a session store, a server has skills and a session store, or the code implements `SessionStore`:

```bash
rg -n "activateSession|implements SessionStore" -g '!node_modules'
```

**Change:** let clients retry `SKILL_SESSION_UNKNOWN`, and after a `404` initialize again and activate the skill again. Update every instance that shares the session store. Implement `update` in a `SessionStore` of your own.

**Verify:** a session that activated a skill with `policyMode: 'strict'` has the same tools after the server restarts.

#### BC2-319: CodeCall and a loaded skill name the tools whose feature flag is on for the caller

**Package:** `@frontmcp/sdk`, `@frontmcp/plugin-codecall`, `@frontmcp/plugin-feature-flags` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-319-codecall-and-a-loaded-skill-name-the-tools-whose-feature-flag-is-on-for-the-caller)

**Applies when:** tools with a `featureFlag` are used with CodeCall or named by a skill, or a plugin of your own hides tools with a `tools:list-tools` hook:

```bash
rg -n "featureFlag:|ListToolsHook|tools:list-tools" -g '!node_modules'
```

**Change:** nothing for `featureFlag`. In a plugin that hides tools with a `ListToolsHook`, add the same filter as `FlowHooksOf('tools:filter').Did('filterTools')`, over `ctx.state.required.tools`.

**Verify:** `codecall.search` finds a flagged tool while its flag is on, and a minute after it is turned off no longer does.

#### BC2-320: `channel-reply` answers an error of `onReply()` as any tool does

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-320-channel-reply-answers-an-error-of-onreply-as-any-tool-does)

**Applies when:** a channel has an `onReply()` that throws, or a client reads the text of a failed `channel-reply`:

```bash
rg -n "onReply\(|Failed to send reply to channel" -g '!node_modules'
```

**Change:** in `onReply()`, throw `new PublicMcpError(message, code, status)` for the reasons Claude should read. Leave other errors as they are.

**Verify:** with `NODE_ENV=production`, a reply whose `onReply()` throws `new Error('x')` answers `isError: true` with an error ID and without `x`.

#### BC2-321: In a browser, a channel handles the event of a request after that request

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-321-in-a-browser-a-channel-handles-the-event-of-a-request-after-that-request)

**Applies when:** the server runs in a page and has a channel with an `app-event`, `job-completion` or `agent-completion` source:

```bash
rg -n "channelEventBus|app-event|job-completion|agent-completion" -g '!node_modules'
```

**Change:** a tool, job or agent returns without waiting for what the channel's `onEvent()` does with an event it raises.
`onEvent()` can also run earlier, while the call waits for an answer of its client (an elicitation).

**Verify:** in the page, a call that raises an event is answered at once, and the channel's notification follows it.

#### BC2-322: A job run belongs to the server that started it

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-322-a-job-run-belongs-to-the-server-that-started-it)

**Applies when:** servers with different `info.name`s share a job store: one Redis `keyPrefix`, or one SQLite file:

```bash
rg -n "keyPrefix|sqlite|jobs\s*:" -g 'src/**/*.ts' -g 'frontmcp.config.*'
```

**Change:** give every instance of a deployment, and the process of its detached jobs, the same `info.name`, and ask the server
that started a run about it. Update all servers on a shared store together, since an earlier version does not read which
server started a run.

**Verify:** `get_job_status` on the server that started a run answers its state after another server on the store restarted.

#### BC2-323: The surface hash of a list is keyed by the server

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-323-the-surface-hash-of-a-list-is-keyed-by-the-server)

**Applies when:** a test expects a certain `_meta['frontmcp/surface']`, or a server runs as several instances without `MCP_SESSION_SECRET`:

```bash
rg -n "frontmcp/surface|surfaceHash|SURFACE_META_KEY" -g '!node_modules'
```

**Change:** read the hash from the list the server gave, and set the same `MCP_SESSION_SECRET` on every instance.

**Verify:** `tools/list` gives the same `_meta['frontmcp/surface']` on two instances.

#### BC2-324: CodeCall names an anonymous caller the tools `publicAccess` lists

**Package:** `@frontmcp/sdk`, `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-324-codecall-names-an-anonymous-caller-the-tools-publicaccess-lists)

**Applies when:** a server with `CodeCallPlugin` has `publicAccess.tools`:

```bash
rg -n "publicAccess" -g '!node_modules'
```

**Change:** nothing for tools that anonymous callers use: they are in `publicAccess.tools` already.

**Verify:** without a token, `codecall.search` finds only tools that `publicAccess.tools` lists.

#### BC2-325: The cache tells callers a host names in process apart by all the host gives

**Package:** `@frontmcp/plugin-cache` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-325-the-cache-tells-callers-a-host-names-in-process-apart-by-all-the-host-gives)

**Applies when:** a host names callers in process on a server with `CachePlugin`, without a `user.sub` or with a `clientId` that is not the user's:

```bash
rg -n "setAuthInfo|authContext|authToken" -g 'src/**/*.{ts,tsx}'
```

**Change:** give each caller a `user.sub`, and with `setAuthInfo()` the same ID as `clientId`.

**Verify:** the second call of a user on another connection is served from the cache.

#### BC2-326: Each caller of a WebMCP page has a session of its own

**Package:** `@frontmcp/plugin-webmcp` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-326-each-caller-of-a-webmcp-page-has-a-session-of-its-own)

**Applies when:** a page gives `WebMcpPlugin` an `authContext` without a `sessionId`:

```bash
rg -n "authContext" -g 'src/**/*.{ts,tsx}'
```

**Change:** name the `user` in `authContext`, not a `token` alone, and expect a session ID for each caller.

**Verify:** after another user signed in on the page and the first one is back, the first user's `session` memory is there.

#### BC2-327: Approvals and Remember know a user by `user.sub` before `clientId`

**Package:** `@frontmcp/plugin-approval`, `@frontmcp/plugin-remember` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-327-approvals-and-remember-know-a-user-by-usersub-before-clientid)

**Applies when:** a host calls `setAuthInfo()` with a `clientId` that is not the `sub` of the `user`:

```bash
rg -n "setAuthInfo|authInfo:" -g 'src/**/*.{ts,tsx}'
```

**Change:** nothing for the calls. Erase the memory and approvals kept under the ID of the application, which no user reads any more.

**Verify:** a value that a user stored in `user` scope is there for that user on another connection, and a tool approved for the user runs without a question.

#### BC2-330: The `arguments` of a `codecall.resume` stay with their call

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-330-the-arguments-of-a-codecallresume-stay-with-their-call)

**Applies when:** code or a prompt of yours calls `codecall.resume` with `arguments`:

```bash
rg -n "codecall\.resume" -g '!node_modules'
```

**Change:** send `position` with them, the `paused.call.position` of the answer. A `denied` answer with `paused` says in its
`reason` how to go on.

**Verify:** a `codecall.resume` with the `position` of another call than the paused one answers `denied` with `paused`.

#### BC2-331: A person is asked about a call only when it can run with the answer

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-331-a-person-is-asked-about-a-call-only-when-it-can-run-with-the-answer)

**Applies when:** CodeCall has `review` or `budgets`, elicitation is on, and a run cannot pause: `runs` or `runs.resume` is
off, or clients on protocol 2026-07-28 are not signed in:

```bash
rg -n "resume: false|runs: \{ enabled: false" -g '*.ts' -g '!node_modules'
```

**Change:** nothing for an agent that follows the `reason` of a `denied` answer. Leave `runs.resume` on, and have clients
sign in, for scripts that read first and then make an approved call.

**Verify:** a script that reads and then makes such a call answers `denied` without a question, and that call alone asks.

#### BC2-332: Credentials and approvals know a user a host names in process by issuer

**Package:** `@frontmcp/sdk`, `@frontmcp/plugin-approval`, `@frontmcp/plugin-cache`, `@frontmcp/plugin-feature-flags` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-332-credentials-and-approvals-know-a-user-a-host-names-in-process-by-issuer)

**Applies when:** a host names users in process with the `iss` of another issuer than the server's own, with an `extra.userId` or `extra.sub` beside another `sub`, with a number as an ID or a tenant, or, where it has feature flags, with a `clientId` that is not the `sub`:

```bash
rg -n "setAuthInfo|authContext|session: \{" -g 'src/**/*.{ts,tsx}'
```

**Change:** nothing for the calls. Let these users connect their accounts and approve their tools again, and erase what they
stored before with `deleteUser({ sub })`, if every user of the host has an issuer. Where flag rules name the ID of the
application, set `userIdResolver: (ctx) => ctx.authInfo?.clientId` on the feature flags plugin.

**Verify:** a user finds the credential they connected again on another connection, and the user of the same `sub` at another issuer does not.

#### BC2-333: Every budget of CodeCall needs a storage that can count

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-333-every-budget-of-codecall-needs-a-storage-that-can-count)

**Applies when:** CodeCall has `budgets` with Cloudflare KV as their storage:

```bash
rg -n -U "budgets:[\s\S]{0,400}cloudflare-kv" -g '*.ts' -g '!node_modules'
```

**Change:** give `budgets` another storage. On Cloudflare a D1 database or a Durable Object can count:

```ts
CodeCallPlugin.init({ budgets: { limits, storage: { type: 'cloudflare-d1' } } });
```

With Cloudflare KV the server warns when it starts, and no call runs under a budget, whatever it counts.

**Verify:** the server starts without the warning `budgets.storage is Cloudflare KV`.

#### BC2-335: A hook runs once per call in each app and server its class is installed in

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-335-a-hook-runs-once-per-call-in-each-app-and-server-its-class-is-installed-in)

**Applies when:** a hook counts, records or bills, is on a base class or a prompt class, belongs to a lazy app, or is on a
`#private` method:

```bash
rg -n "\.(Will|Did|Around|Stage|Finally)\(" -A 1 -g '*.ts' -g '!node_modules'
```

**Change:** check how often such a hook runs, and declare a hook on a method without `#`. A subclass that declares an
inherited hook again has one hook. With another `filter` or `appliesTo`, or without a `priority`, `before` or `after` of
the base class, it has both hooks: to narrow a check, change its base class. Where the server stops with
`InvalidHookFlowError`, move the hook the message names, which can be an inherited one, to a stage it can run on, to a
method, or to a plugin. Where it stops with `HookOrderCycleError`, remove one of the `before` or `after` options the
message names. Where the build stops with `LazyAppConfigurationError` for a hook, make the app eager.

**Verify:** one call runs the hook once in each app and server that has the class, and the server starts without a `[hook]` warning.

#### BC2-336: The status of a task goes to the client that started it

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-336-the-status-of-a-task-goes-to-the-client-that-started-it)

**Applies when:** a client of yours waits for `notifications/tasks/status`, or a tool asks the notification service for roots:

```bash
rg -n "notifications/tasks/status|notifications\.(listRoots|supportsRoots|getCachedRoots)" -g '!node_modules'
```

**Change:** have the client read `tasks/get` as well, at the `pollInterval` of the task. Pass `this.authInfo` in the tool:

```ts
const roots = await this.scope.notifications.listRoots(sessionId, { authInfo: this.authInfo });
```

**Verify:** a client that opens its session again while a task runs learns its result from `tasks/get`.

#### BC2-337: A user whose token has no issuer has memory and subscriptions of their own

**Package:** `@frontmcp/plugin-remember`, `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-337-a-user-whose-token-has-no-issuer-has-memory-and-subscriptions-of-their-own)

**Applies when:** the server takes tokens without an `iss`, and has `RememberPlugin` or events with webhook subscriptions:

```bash
rg -n "verifyIssuer: false" -g '!node_modules'
```

**Change:** tell these users that their `user` memory starts empty, and erase what is kept under their ID alone, unless a host
names users in process without an `iss`. Pass `issuer: ''` for what is kept from now on:

```ts
await this.get(RememberEraserToken).eraseOwner({ userId }); // what was kept before the update
await this.get(RememberEraserToken).eraseOwner({ userId, issuer: '' }); // what is kept from now on
```

Have clients subscribe again when their callback gets the `terminated` notice.

**Verify:** a value such a user stores in `user` scope is there in another session of theirs, and a new subscription gets events.

#### BC2-338: A hook on a class that runs none stops the server

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-338-a-hook-on-a-class-that-runs-none-stops-the-server)

**Applies when:** a class decorated with `@App`, `@FrontMcp`, `@Skill`, `@Adapter`, `@Channel`, `@Workflow`, `@Event`,
`@HttpRoute`, `@LogTransport` or `@AuthProvider` has a hook of its own or of a base class, a provider of a class with
hooks has a `useFactory`, a `useValue` or a static `with()`, or the providers of an ESM package or of an `@Agent` have
hooks, which run for its calls:

```bash
rg -n "\.(Will|Did|Around|Stage|Finally)\(|useFactory|useValue|@AsyncWith" -g '*.ts' -g '!node_modules'
```

**Change:** move the hook to a provider or a plugin of the app. Register the factory for the class it builds,
`{ provide: RequestGuard, useFactory, scope: ProviderScope.CONTEXT }`, and give an instance of that class each time, not
`undefined`. Under a symbol the server starts, and then `tools/list` and every call fail where the factory is one of the
server's `providers`, or the calls of its app. To replace the class by one without hooks, use
`{ provide: RequestGuard, useClass: NoGuard }`, on a container too.

**Verify:** the server starts without `InvalidHookFlowError`, and `tools/list` and a call run without
`ProviderConstructionError`.

#### BC2-339: An issuer is one, with a slash at its end or without

**Package:** `@frontmcp/sdk`, `@frontmcp/plugin-remember` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-339-an-issuer-is-one-with-a-slash-at-its-end-or-without)

**Applies when:** the `iss` of your tokens ends with a slash, or a host names users in process with an `iss`:

```bash
rg -n "iss: ['\"]https?://|issuer: ['\"]https?://" -g '!node_modules'
```

**Change:** give the `iss` in process exactly as the tokens of the provider have it, for the same `user` memory. Before an
update from a release candidate, let the retries of `idempotent` calls end.

**Verify:** a job run that a user started before the update answers `get_job_status` for that user.

#### BC2-340: A baseUrl no request can use stops the server, and an answer without a body is null

**Package:** `@frontmcp/adapters, @frontmcp/plugin-skilled-openapi` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-340-a-baseurl-no-request-can-use-stops-the-server-and-an-answer-without-a-body-is-null)

**Applies when:** the server uses `OpenapiAdapter` or `SkilledOpenApiPlugin`, and its `baseUrl` comes from the environment or has a
`#`, its document is very large or has an API key in a header such as `Host`, or a client or a transform reads `data` of an
answer without a body:

```bash
rg -n "OpenapiAdapter|SkilledOpenApiPlugin|compileSkilledBundleFromOpenApi" -g '!node_modules'
rg -n "dataTransforms|data === ''" -g '*.ts' -g '!node_modules'
```

**Change:** correct a `baseUrl` that stops the server: an `http(s)` URL with a host and without a `#`. Compare `data` of a
204 with `null`, not with an empty text. Correct the operations a startup warning names, in the document or with
`loadOptions.overlays`, when they made a tool in 1.x. Define a security scheme that a startup warning says is not
defined, in the same way: until then its operations are called without a credential. Give the server of the document as
`baseUrl` when its URL has a query, and a `baseUrl` to `compileSkilledBundleFromOpenApi()` when it refuses that server.
Above 10,000,000 schema nodes in all tools together, choose operations or raise `generateOptions.maxTotalSchemaNodes`; give
each option of `loadOptions` its own type; and take an API key for `Host` or an `X-Forwarded-*` header out of the document
with an overlay, only its scheme (`$.paths['/orders'].get.security[0].proxyUser`), and set the header with
`additionalHeaders` when its value is the same for every caller, or with `headersMapper` when it differs by caller. Both
are set on every request of the adapter: operations that alone may get the value need an adapter of their own.
Where `includeTags`, `excludeTags` or `excludePaths` choose the operations, compare the tools: `tags` written as a text, and
paths with a query or a fragment, count there now.

**Verify:** each new `[OpenAPI Adapter: ...]` line at startup says what you expect, `tools/list` has every OpenAPI tool of
the baseline, and one operation that answers 204 gives `data: null`.

#### BC2-342: A WebMCP call rejects with the text an MCP client gets, and a Redis cache waits 2 seconds

**Package:** `@frontmcp/plugin-webmcp`, `@frontmcp/plugin-cache` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-342-a-webmcp-call-rejects-with-the-text-an-mcp-client-gets-and-a-redis-cache-waits-2-seconds)

**Applies when:** a page uses `WebMcpPlugin` or `registerWebMcpTools()`, and its agent acts on the text of an error, or a server
caches on a Redis that can take more than 2 seconds to answer, or caches a tool that sends or charges something:

```bash
rg -n "WebMcpPlugin|registerWebMcpTools|authContext|CachePlugin" -g 'src/**/*.{ts,tsx}'
```

**Change:** throw a `PublicMcpError` for each text an agent should read. Read every other failure in the log, under the
error ID the agent got. For a slower Redis, set `commandTimeout` in the `config` of
`CachePlugin` with `type: 'redis'`, or beside `type: 'global-store'`. With every store type, a cached tool also runs while its
store is down, where 1.x failed the call, and identical calls then each run it. For a tool that sends or charges something use
an idempotency key: `idempotent: true` on the tool, and `_meta['frontmcp/idempotency-key']` in the call.

**Verify:** a call that fails with a `PublicMcpError` rejects with its text, and one that fails with another error rejects
with an error ID the log has. The log has no `CachePlugin cannot read` warning while Redis answers.

#### BC2-343: An ID-JAG is redeemed once, and lives ten minutes at most

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-343-an-id-jag-is-redeemed-once-and-lives-ten-minutes-at-most)

**Applies when:** a release candidate of 2.0 redeems ID-JAGs on your server, or your client redeems them:

```bash
rg -n "id-jag|redeemIdJag" -g '!node_modules'
```

**Change:** ask the identity provider for a new ID-JAG for each access token and after any `invalid_grant`. Give several
instances one Redis or SQLite token storage. Set `maxAssertionLifetimeSeconds` for a provider whose ID-JAGs live longer than
ten minutes.

**Verify:** a second request with the same ID-JAG answers `invalid_grant`, and one with a new ID-JAG a token.

#### BC2-344: The client of an ID-JAG authenticates, and the tenant an ID-JAG names counts

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-344-the-client-of-an-id-jag-authenticates-and-the-tenant-an-id-jag-names-counts)

**Applies when:** a release candidate of 2.0 redeems ID-JAGs on your server, or workload grants with a tenant:

```bash
rg -n "profile: '(id-jag|wag)'|registry: \{" -g '!node_modules'
```

**Change:** register each client with a secret or a key, or set `allowPublicClients: true` on the entry. Name this server
in the `resource` parameter, and ask in `scope` for something the ID-JAG and `allowedScopes` have, or leave it out. Say with
`tenant` or `audTenants` which tenant an `aud_tenant` stands for, and give the entries of one customer the same
`organization`. For ID-JAGs and workload grants, the claim that carries the tenant (a string `auth.tenant`, or
`assertionGrants.tenantClaim` when it is a function) has no other meaning: not one that tokens use for another value, nor
one that scopes, roles, permissions or the user are read from.

**Verify:** your client gets a token, and a request without client authentication answers `invalid_client`.

#### BC2-345: The token of an ID-JAG ends when its entry is changed or removed

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-345-the-token-of-an-id-jag-ends-when-its-entry-is-changed-or-removed)

**Applies when:** a release candidate of 2.0 redeems ID-JAGs on your server:

```bash
rg -n "profile: 'id-jag'" -g '!node_modules'
```

**Change:** nothing in code. Stop every instance of the release candidate before you start 2.0.0, rather than update them
one after another. Before you go back to a release candidate, change `JWT_SECRET`: it serves the tokens of a removed entry
until they expire. Expect the clients of an entry to bring a new ID-JAG after you change it, and after this update. To
switch off a customer, remove the entry. With `incrementalAuth` on, list in the entry's `apps` every app its
people need besides public ones: a refused call has no link to add one.

**Verify:** after a change of the entry, a token issued before it answers 401.

#### BC2-346: An injected value fills every parameter and body field of its name

**Package:** `@frontmcp/adapter-openapi` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-346-an-injected-value-fills-every-parameter-and-body-field-of-its-name)

**Applies when:** an OpenAPI adapter has `inputTransforms`, and the server starts with a line that names places of a tool:

```bash
rg -n "inputTransforms" -g '*.ts' -g '!node_modules'
```

**Change:** read these lines. Where one of the places is not for the value, give that tool a `perTool` or `generator`
entry for the one input instead of a `global` entry for the name, and a tool without the input none:

```ts
generator: (tool) => {
  if (tool.name === 'addMember') return [{ inputKey: 'queryUserId', inject: callerId }];
  if (tool.name === 'ping') return [];
  return [{ inputKey: 'userId', inject: callerId }];
},
```

**Verify:** the lines at startup name the tools and places you expect, and each tool lists the inputs a call has to give.

#### BC2-347: An elicitation ends with the error its client answers

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-347-an-elicitation-ends-with-the-error-its-client-answers)

**Applies when:** a tool or an agent catches the timeout of an elicitation to go on without an answer:

```bash
rg -n "ElicitationTimeoutError" -g '!node_modules'
```

**Change:** catch `McpError` too:

```ts
import { McpError } from '@frontmcp/protocol';

if (error instanceof ElicitationTimeoutError || error instanceof McpError) return { skipped: true };
```

**Verify:** the tool goes on at once when a client answers its `elicitation/create` with a JSON-RPC error, with several
instances that relay nothing only if the error reaches the instance that asked.

#### BC2-348: A webhook subscription is suspended once its callback failed for 15 minutes

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-348-a-webhook-subscription-is-suspended-once-its-callback-failed-for-15-minutes)

**Applies when:** the server delivers events by webhook, and an alert or your code waits for a subscription to be suspended:

```bash
rg -n "SUSPEND_AFTER_FAILURES|suspendedSince|frontmcp_events_suspended_total" -g '!node_modules'
```

**Change:** to learn of a dead callback before its 15 minutes are over, read `failures` and `failedSince` of
`scope.events.listSubscriptions()`, or alert on `frontmcp_events_retried_total`. The store holds more deliveries while a
callback hangs: watch `pendingDeliveries` of `/readyz`. Nothing else is needed.

**Verify:** a callback that answers `503` for a minute gets the events published after that without a new
`events/subscribe`.

#### BC2-349: A text that a pattern takes too long to match is refused

**Package:** `@frontmcp/adapter-openapi`, `@frontmcp/sdk`, `@frontmcp/auth`, `@frontmcp/utils` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-349-a-text-that-a-pattern-takes-too-long-to-match-is-refused)

**Applies when:** a JSON Schema, a TypeBox schema or an OpenAPI document has a pattern that can take the same text in more
than one way, or one that is searched for in long texts:

```bash
rg -n "pattern(Properties)?['\"]?:|op: 'matches'"
```

**Change:** the patterns that the log names at the start ("can take too long for a text of 1,000 characters"). Let each
take a text in one way only:

```ts
{ type: 'string', pattern: '^[^,]+(,[^,]+)*,?$' } // takes the same texts, of any length
```

Where the log names a `$ref`, a `$dynamicRef` or a `$recursiveRef` with its place ("can't be counted"), every call is refused:
put the schema that it refers to into `$defs`, and write `{ $ref: '#/$defs/name' }`.

**Verify:** the log names no pattern and no reference at the start, and the longest text your clients send is accepted. The log names the
patterns it finds, which need not be all.

#### BC2-350: A webhook delivery outlasts a longer outage of its callback

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-350-a-webhook-delivery-outlasts-a-longer-outage-of-its-callback)

**Applies when:** the server delivers events by webhook, which is on by default. The new waits are those of a server that
does not set `backoffMs`; what waits for a refresh, and can be old, concerns every one:

```bash
rg -n "@Event\(|\bevent\(\{|backoffMs|retryWindowMs|pendingDeliveries" -g '!node_modules'
```

**Change:** nothing, unless a failed delivery has to be tried again within a second: then set `backoffMs: 1000`, for the
waits of 1.x. The deliveries of a suspended subscription now wait for its refresh, so a receiver that must not act on an
old event compares its `timestamp`, and an alert on `pendingDeliveries` of `/readyz` expects more of them. A `check()`
that sets `eventId` gives each event one of its own: two items with one `eventId` are sent with one `webhook-id`, on
which a SEP-3415 receiver deduplicates.

**Verify:** without `backoffMs`, a callback that answers `503` for two minutes gets the events of these minutes within
seven.

#### BC2-353: Which credential is sent where an OpenAPI operation offers several

**Package:** `@frontmcp/adapter-openapi` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-353-which-credential-is-sent-where-an-openapi-operation-offers-several)

**Applies when:** the server uses `authProviderMapper`, and the document has operations with more than one entry in `security`:

```bash
rg -n "authProviderMapper|securityResolver|OpenapiAdapter" -g '!node_modules'
```

**Change:** for an API that needs an app key with every request, set the key in `additionalHeaders`.

**Verify:** one operation of each kind of `security` in the document answers as before.

#### BC2-354: An OpenAPI operation is called only with every credential it needs

**Package:** `@frontmcp/adapter-openapi` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-354-an-openapi-operation-is-called-only-with-every-credential-it-needs)

**Applies when:** the document has operations with several credentials in one entry of `security`, or with several entries:

```bash
rg -n "OpenapiAdapter|authProviderMapper|securityResolver|headersMapper" -g '!node_modules'
```

**Change:** give each credential that the error `Authentication required for tool '…'` names, or take its scheme out of the
document with `loadOptions.overlays` where the API does not need it. A header that `additionalHeaders` or a `headersMapper`
sets needs the form its scheme names, such as `Bearer …`. A `headersMapper` can run several times for one call.

**Verify:** one operation of each kind of `security` in the document answers.

#### BC2-355: A remote app needs its static credential when the server starts

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-355-a-remote-app-needs-its-static-credential-when-the-server-starts)

**Applies when:** a remote app or a `.remote()` entry has `remoteAuth` mode `'static'`, and its credential comes from an
environment variable that can be unset:

```bash
rg -n "mode:\s*['\"]static|\.remote\(" -g '!node_modules'
```

**Change:** set the variable wherever the server starts, and where `frontmcp build` runs: without it, `cli` and `mcpb`
builds stop, and the others write no `frontmcp.manifest.json`. A class with `@FrontMcp()` checks the credential when its
module is loaded, so also in a unit test that imports it: load a secret that you fetch before the import, or build the
configuration after it as a plain object, for `FrontMcpInstance.bootstrap(config)`. For a remote that also answers without
a credential, leave `remoteAuth` out while there is none:

```ts
App.remote(url, { remoteAuth: token ? { mode: 'static', credentials: { type: 'bearer', value: token } } : undefined }),
```

**Verify:** the server starts, and the tools of the remote app are in `tools/list`. Without the credential, the start fails
with an error that names the app and `remoteAuth.credentials.value`.

#### BC2-356: FrontMCP takes Zod 4.6.1 or later

**Package:** `@frontmcp/lazy-zod, @frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-356-frontmcp-takes-zod-461-or-later)

**Applies when:** the project has a Zod below 4.6.1, or two copies of Zod: `npm ls zod`.

**Change:** `frontmcp upgrade` (Phase 2) already raised a `zod` that a package.json lists to `^4.6.1`, or a pin to `4.6.1`,
and listed other forms, such as `4.x`, for you to change; by hand, `npm install zod@^4.6.1`.

**Verify:** `npm install` reports no `ERESOLVE` for `zod`, and `npm ls zod` shows one version, 4.6.1 or later
(beside a pin to `4.6.1`, `@frontmcp/uipack` has a newer one of its own).

#### BC2-357: An unknown key in jobs.store or idempotency.store stops the start

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-357-an-unknown-key-in-jobsstore-or-idempotencystore-stops-the-start)

**Applies when:** the server sets `jobs.store` or `idempotency.store`:

```bash
rg -n -A8 "\b(jobs|idempotency):" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** keep only `type`, `redis`, `sqlite`, `cloudflareD1`, `cloudflareDurableObject` and `keyPrefix` there. Put
connection fields into `redis`, and call a key prefix `keyPrefix`:

```ts
// 1.x: starts, and drops both keys
jobs: { enabled: true, store: { host: 'cache.internal', prefix: 'desk:jobs:' } },
// 2.0
jobs: { enabled: true, store: { redis: { host: 'cache.internal' }, keyPrefix: 'desk:jobs:' } },
```

`{ type: 'memory' }`, and `type: 'redis'` or `type: 'sqlite'` without its block, used a top-level `redis` or `sqlite` in
1.x. To keep using the top-level `redis` or `sqlite`, remove `type`, or the whole `store`. `store: false` keeps runs and
results in memory. On Cloudflare Workers, set `jobs.admission.concurrency` in place of `memoryMb`, which stops the start
there. With `jobs.store` on D1 or a Durable Object it counts all isolates together: leave `jobs.admission.scope` out.

**Verify:** the server starts, and its log names the store you set: `Job state store: redis`. An unknown key fails the start
with an error that names it.

#### BC2-358: A Cloudflare Worker reports the provider cloudflare

**Package:** `@frontmcp/utils, @frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-358-a-cloudflare-worker-reports-the-provider-cloudflare)

**Applies when:** a server on Cloudflare Workers has an `availableWhen` with `provider`, or code that reads
`runtimeContext.provider`: `rg -n "provider:\s*\[|\.provider\b" -g '!node_modules'`

**Change:** a Worker reports `cloudflare`, where 1.x reports `bare`. Add `'cloudflare'` to the `provider` list of each
entry a Worker should keep:

```ts
@Tool({ name: 'export_report', inputSchema: {}, availableWhen: { provider: ['bare', 'cloudflare'] } })
```

Two tools, prompts, channels or events that share a name, and are now both available in a Worker, fail startup; tools
and prompts only when one app, or the server, declares both (BC2-015). Rename one of them, or keep them apart with
`availableWhen`.

To keep the 1.x value for the whole Worker, set `FRONTMCP_PROVIDER = "bare"` in the `[vars]` of `wrangler.toml`.

**Verify:** the Worker starts under `npx wrangler dev`, and `tools/list`, `resources/list`, `prompts/list`, `skills/list`
and `events/list` show the entries it should offer, those limited to `['cloudflare']` among them.

#### BC2-361: A session on a Worker is known to what is kept per session

**Package:** `@frontmcp/sdk, @frontmcp/edge` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-361-a-session-on-a-worker-is-known-to-what-is-kept-per-session)

**Applies when:** the server runs on Cloudflare Workers with `sessions`, and keeps or counts something per session:

```bash
rg -n "partitionBy:\s*['\"]session|scope:\s*['\"](session|tool)|ProviderScope\.CONTEXT|replyRequiresSubscription" -g '!node_modules'
# the scope of Remember is the session where none is given
rg -n "remember\.\w+\(|(grantSession|revoke)Approval|ApprovalPlugin|ResultHandlesPlugin|CodeCallPlugin|activateSession" -g '!node_modules'
```

**Change:** a limit that is meant per person takes `partitionBy: 'caller'` or `'userId'`, and a shared
`throttle.storage`: `'session'` counts each session alone, signed in or not, and each session has an instance of its
own. Keep nothing in a `CONTEXT` provider that belongs to a single request, as a session has one instance of it. Give
what you keep per session a TTL, or set Remember's `retention`: a session that expires runs `onSessionEnd()` only if its
Durable Object is still in memory. A client that loads a skill with `activateSession: true` has only the tools of that
skill in its session.

Tell users that they connect again the providers whose credentials have the scope `session`, and that a tool can ask
again for an approval they gave for a session. To end an approval in every session, give and revoke it for the user:
`revokeApproval()` ends none that was given for another session. A session does not find the session and tool memory,
the result handles and CodeCall's paused runs and kept values from before the upgrade either. All of it stays under the
user's key until its TTL ends; the full entry says how to delete it earlier.

**Verify:** on the Worker, `this.context.verifiedSessionId` is set in a tool call of a session client, and a value stored in
one session is not in another one of the same user.

#### BC2-362: An edge runtime prints no sign-in token and no inbox link

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-362-an-edge-runtime-prints-no-sign-in-token-and-no-inbox-link)

**Applies when:** the server runs on an edge runtime, such as a Cloudflare Worker or its Durable Objects, and signs people in
with a token or a link from its log:

```bash
rg -n "printQuestionInboxLink|inboxLinks|startupToken" -g '!node_modules'
```

**Change:** make a sign-in code in a tool or a route of your own, and send it to the person yourself. With persistent
questions in Cloudflare D1 or a Durable Object store:

```ts
const { code } = await this.get(LoopbackTokenAuth).issueCode({ subject: questionSubjectOf(this.context.authInfo) });
```

With another store, such as the SQLite of a Durable Object, `createCode()` takes the same argument, without `await`. That
code works only where one Durable Object serves every request; otherwise keep the questions in D1 or a Durable Object
store.

**Verify:** the person signs in at `/_frontmcp/people/login` with the code, and the log holds no token and no link.

#### BC2-363: authorities and authorize() of an event also run before each retry of a webhook delivery

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-363-authorities-and-authorize-of-an-event-also-run-before-each-retry-of-a-webhook-delivery)

**Applies when:** an event that is delivered by webhook has `authorities` or `authorize()`:

```bash
rg -n "\bauthorize\s*[(:]" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
rg -n -A12 "@Event\(|\bevent\(\{" -g '*.{ts,js,mts,mjs}' -g '!node_modules' | rg "authorities:"
```

**Change:** let `authorize()` answer from data the server can read without the owner's request, such as the owner's stored
claims or an upstream asked with the server's own credentials. Let it answer quickly and change nothing, as it may be
called several times for one delivery. Where it needs the owner's token, the last check holds until it is older than
`events.subscriptions.reauthorizeEveryMs` (5 minutes); after that the delivery waits until the client refreshes the
subscription.

**Verify:** while a callback answers `503`, withdraw the right of its subscriber: the subscription ends at the next retry,
and the callback gets no further event.

#### BC2-364: Used DPoP proofs are kept in the server's shared store, and refused while it does not answer

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-364-used-dpop-proofs-are-kept-in-the-servers-shared-store-and-refused-while-it-does-not-answer)

**Applies when:** a release candidate of 2.0 runs the server with `auth.dpop` or `files`, and it has a `redis`,
`sqlite`, `auth.tokenStorage`, `jobs.store`, `events.store` or `idempotency.store`, or runs on Cloudflare Workers:

```bash
rg -n "\b(dpop|files):" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** nothing, when the first store of the list in the full entry is as available as the server has to be: each
request with a DPoP-bound token writes one key there, and is refused with `503` and `DPOP_PROOF_NOT_CHECKED` while the
store fails or does not answer within 5 seconds; the retry of a file upload is then refused with `UPLOAD_NOT_CHECKED`.
Otherwise name another store in an option that comes earlier. On a Worker without a store, set
`idempotency: { store: { type: 'cloudflare-d1' } }`, which needs no idempotent tool. Neither version reads the proofs and
uploads the other accepted: to accept no proof twice, stop the instances of the release candidate and wait 661 seconds
before the new ones start. An upload the release candidate took can be used once more until its `uploadTtl` ends, or
twice that time for a call with several files.

**Verify:** the start logs no warning about `DPoP proofs` or `File uploads`, nor does the first request with a proof. Send
one request with a DPoP proof twice, to two instances: the second answers `401` with `invalid_dpop_proof`.

#### BC2-365: Idempotent results and waiting elicitations are kept per server name

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-365-idempotent-results-and-waiting-elicitations-are-kept-per-server-name)

**Applies when:** a server with `elicitation`, or one with `idempotent` tools that ran a release candidate of 2.0, keeps
their state in Redis, Upstash or SQLite under the default prefix:

```bash
rg -n "idempotent:|idempotency:|elicitation:|mcp:(idempotency|elicit|fallback|pending)" -g '!node_modules'
```

**Change:** replace all instances at once, with one `info.name` for all of a deployment. After a release candidate, a call
that is repeated with the idempotency key of a call before the update runs again, for as long as results are kept (24
hours, or the `ttl` you set); 1.x kept none. Where that must not happen, give one server of the store the old prefix, and
leave it there:

```ts
idempotency: { store: { keyPrefix: 'mcp:idempotency:' } },
```

Let open elicitations end before the update (five minutes by default). Give servers of one name on one store a name or a
prefix each: `idempotency.store.keyPrefix` and `elicitation.redis.keyPrefix`. Name the new keys in ACL rules and scripts.

**Verify:** `redis-cli --scan --pattern 'mcp:idempotency:*'` lists keys with a hash of the server's name after the prefix.

#### BC2-366: Background tasks on an edge runtime need a place to run

**Package:** `@frontmcp/sdk`, `@frontmcp/edge`, `frontmcp` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-366-background-tasks-on-an-edge-runtime-need-a-place-to-run)

**Applies when:** the server runs on a Cloudflare Worker or another edge runtime and its config has `tasks`, or a tool reads
`this.authInfo.sessionId`:

```bash
rg -n "authInfo\.sessionId" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
rg -n "\btasks\s*:\s*\{" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
rg -n "target:\s*'cloudflare'|createEdgeMcp\(" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** add `runs: {}` to the cloudflare entry of `deployments` in `frontmcp.config`, or to `createEdgeMcp()` with
`export const FrontMcpRun = mcp.RunDurableObject` and its binding `FRONTMCP_RUNS`. Set the secret `MCP_SESSION_SECRET`,
and use Cloudflare's paid plan. To serve without tasks, remove `tasks.enabled` and `tasks.strict`.

On every server, also on Node.js, `this.authInfo.sessionId` in a task of protocol 2026-07-28 is now the ID of its
request (`anon:…`, or the `mcp-session-id` that the client sent; undefined with `tasks.runner: 'cli'`), and no longer
the key of the task's owner: read who the caller is from `this.auth.user.sub`.

**Verify:** call a tool with `taskSupport: 'required'` that takes longer than its call, then read the task with
`tasks/get` until it is `completed`.

#### BC2-367: Background jobs on an edge runtime need a place to run

**Package:** `@frontmcp/sdk`, `@frontmcp/edge`, `frontmcp` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-367-background-jobs-on-an-edge-runtime-need-a-place-to-run)

**Applies when:** the server runs on a Cloudflare Worker or another edge runtime, and jobs or workflows run there in the background:

```bash
rg -n "background:\s*true|trigger:\s*'(webhook|event|schedule)'" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
rg -n "target:\s*'cloudflare'|createEdgeMcp\(" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** call with `background: false`; or add `runs: {}` to the cloudflare entry of `deployments` in `frontmcp.config`, or to
`createEdgeMcp()` with `export const FrontMcpRun = mcp.RunDurableObject` and its binding `FRONTMCP_RUNS`. Set
`jobs.store` to `{ type: 'cloudflare-d1' }` or `{ type: 'cloudflare-durable-object' }`, and the secret `MCP_SESSION_SECRET`.

On every server, also on Node.js, `get_job_status` and `job://runs/{runId}` now show a later attempt of a job as
`running`, with its number in `attempt`; `retrying` is only the wait before it.

In TypeScript, `runner.kind` of a `JobRunRecord` is now `JobRunRunner`, which is `JobRunner` or `'durable-object'`: use that type where your code kept the value as a `JobRunner`.

**Verify:** call `execute_job` with `background: true`, then `get_job_status` with the `runId` until the run is `completed`.

#### BC2-370: Stored questions need a secret in production

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-370-stored-questions-need-a-secret-in-production)

**Applies when:** `elicitation` is enabled, its environment sets none of `MCP_ELICITATION_SECRET`, `MCP_SESSION_SECRET`
and `MCP_SERVER_SECRET`, and the questions are kept in Redis or Upstash (`redis`, `elicitation.redis`, or variables such
as `REDIS_URL`), D1, a Durable Object, or a SQLite file that another user can read or replace, or in whose folder
another user can write, such as `/tmp`. A SQLite file with `encryption.secret` needs nothing:

```bash
rg -n -A6 "elicitation:" -g '!node_modules'
```

**Change:** set `MCP_ELICITATION_SECRET` to the output of `openssl rand -hex 32` where the server runs, the same value on
every instance. Where questions may be lost on a restart, `elicitation: { enabled: true, store: false }` keeps them in
memory without a secret. Persistent questions stored before are not found once a secret is set: let them be answered
first, or the calls ask again.

**Verify:** the server starts with `NODE_ENV=production`, and logs `encrypted: true` for its elicitation store.

#### BC2-371: A secret of only spaces counts as unset

**Package:** `@frontmcp/sdk, @frontmcp/auth, @frontmcp/plugin-codecall, @frontmcp/plugin-remember` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-371-a-secret-of-only-spaces-counts-as-unset)

**Applies when:** a FrontMCP secret in a `.env` file or a deployment is set to nothing but spaces. Look for the name with
an empty or blank value, without printing the values of the others:

```bash
rg -n '^(MCP_\w*SECRET|REMEMBER_SECRET|FRONTMCP_METRICS_TOKEN)=["'"'"']?\s*["'"'"']?$'
```

**Change:** set a real secret, such as the output of `openssl rand -hex 32`, or remove the line.

**Verify:** the server starts with `NODE_ENV=production`.

#### BC2-374: The stored tokens of a provider whose issuer changed are deleted

**Package:** `@frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-374-the-stored-tokens-of-a-provider-whose-issuer-changed-are-deleted)

**Applies when:** you change the `issuer` of a provider in `auth.providers` or `mode: 'remote'` (or its token endpoint,
when it has no `issuer`) while several instances share a Redis or SQLite `tokenStorage`.

**Change:** none in code. Replace all instances at once when you change an issuer.

**Verify:** after the change, a tool that reads the provider's token asks the user to link the provider once.

#### BC2-375: On Cloudflare Workers, a call over the limit of a host waits for a free place

**Package:** `@frontmcp/plugin-skilled-openapi`, `@frontmcp/guard` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-375-on-cloudflare-workers-a-call-over-the-limit-of-a-host-waits-for-a-free-place)

**Applies when:** a Worker runs the Skilled OpenAPI plugin, and more than 10 calls go to one host at a time:

```bash
rg -n "SkilledOpenApiPlugin|maxConcurrencyPerHost" -g '!node_modules'
```

**Change:** nothing, if calls may wait. Raise the limit where more calls may run at one host at a time:

```ts
SkilledOpenApiPlugin.init({ source, outbound: { maxConcurrencyPerHost: 20 } });
```

With a shared `throttle.storage`, a call that runs on a Worker for more than 5 seconds also writes there every 5 seconds.

**Verify:** a call over the limit is answered once another one ends.

#### BC2-376: A sign-in belongs to the server that started it

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-376-a-sign-in-belongs-to-the-server-that-started-it)

**Applies when:** a server in local or remote mode has a `tokenStorage` other than `'memory'`, and more than one instance
or server uses that store: `rg -n "tokenStorage" -g '!node_modules'`

**Change:** update all servers that share the store together. Servers on 1.15.14 name the server in a stored sign-in
already, so from there they can be updated one after another, all instances of one server at once. Servers that share a
job store still move together (BC2-322). Give each server its own `info.name`, the same on all its instances; names are
compared exactly. All projects that `frontmcp create` made before 2.0 have the same name, `Demo 🚀`, until you change it.
Two servers with one name still share these records, unless each has a `keyPrefix` (Redis) or a database file (SQLite)
of its own. Instances with different names do not find each other's sign-ins, codes and refresh tokens, and after a
change of the name everybody signs in again once.

To end the sign-ins from before the update, give each server its own `keyPrefix` or SQLite file. A sign-in under way during
the update goes on if the server ran 1.15.14 before; after an earlier version or a release candidate it has to be
started again.

A link to authorize an app or to connect a credential, and the cookie that tells who signed in in a browser, name the
server too: another server does not accept them, also with the same `JWT_SECRET`. After the update, run a tool again for
a new link.

**Verify:** a sign-in finishes, and its refresh token gets a new access token from every instance of the server.

#### BC2-377: What servers keep in one store is kept per server name

**Package:** `@frontmcp/auth`, `@frontmcp/guard`, `@frontmcp/plugin-approval`, `@frontmcp/plugin-cache`, `@frontmcp/plugin-codecall`, `@frontmcp/plugin-remember`, `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-377-what-servers-keep-in-one-store-is-kept-per-server-name)

**Applies when:** a server keeps the state of one of these in Redis, Upstash, SQLite, D1, KV or Durable Objects under the
default prefix:

```bash
rg -n "RememberPlugin|ApprovalPlugin|CachePlugin|CodeCallPlugin|authProvidersVault|secureStore|tokenStorage|throttle:|tasks:|sqlite:" -g '!node_modules'
```

**Change:** give each server an `info.name` of its own, the same on all its instances, and replace the instances at once.
An approval revoked, or a value forgotten, at an instance of one version can still count at those of the other.
Servers of different names can be updated one after another, except those that share a job store (BC2-322), a cache
with `invalidation` (BC2-248), or an `auth.tokenStorage` when they do not run 1.15.14 yet (BC2-376).
Let tasks and paused CodeCall runs end before the update. Tell users that they connect the credentials of `authProvidersVault` again, and approve
tools again. Encrypted values of the Remember plugin and of `this.secureStore` are found with
`encryption.earlierValues: 'rewrite'` (BC2-559).

To erase a person from the Remember plugin, call `eraseOwner()` at each server on the store.

To keep the keys of 1.x, give one server of the store the prefixes of 1.x, and leave them there. Servers without a prefix
of their own still read what it stores under `remember:` and `mcp:secret:`:

```ts
throttle: { enabled: true, keyPrefix: 'mcp:guard:' },
authProvidersVault: { providers, namespace: 'authproviders:' },
plugins: [RememberPlugin.init({ type: 'global-store', keyPrefix: 'remember:' }), ApprovalPlugin.init({ namespace: 'approval' })],
```

Name the new keys in ACL rules and scripts.

**Verify:** after a user connected a provider again, `redis-cli --scan --pattern '*authproviders:*'` lists a key with a hash
of the server's name after `authproviders:`.

#### BC2-378: What the server reads for itself has a time limit until the answer is read

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-378-what-the-server-reads-for-itself-has-a-time-limit-until-the-answer-is-read)

**Applies when:** a skill has its instructions at a URL, or the server reads tokens or metadata of a provider or a remote
app, and that address needs longer than 30 seconds or gives a very large answer:

```bash
rg -n "instructions:\s*\{\s*url|mode: '(oauth|wag|remote)'|request(Wag|IdJag)|redeem(Wag|IdJag)" -g '!node_modules'
```

**Change:** let the address answer within its limit. The entry lists the seconds and the size for each; there is no
option. Instructions that need longer can be a file of the project:

```ts
@Skill({ name: 'review', description: 'Review a change', instructions: { file: './review.md' } })
```

**Verify:** `skills/list` and a load of each such skill work, and a sign-in with each provider and a call to each remote
app succeed.

#### BC2-379: A stored provider token without an expiry is kept for 30 days

**Package:** `@frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-379-a-stored-provider-token-without-an-expiry-is-kept-for-30-days)

**Applies when:** your own code creates `StorageOrchestratedTokenStore` or `InMemoryOrchestratedTokenStore`:

```bash
rg -n "(Storage|InMemory)OrchestratedTokenStore\(" -g '!node_modules'
```

**Change:** where it keeps tokens without an expiry for longer than 30 days, set `defaultTtlMs`. The
sign-in of a server needs nothing: the 30 days start again each time the client refreshes its access token.

**Verify:** a token that is stored with the new option is still there after the time that you set.

#### BC2-380: @frontmcp/adapters is deprecated

**Package:** `@frontmcp/adapters` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-380-frontmcpadapters-is-deprecated)

**Applies when:** the project imports `@frontmcp/adapters` or lists it in a package.json. The old imports still work in
2.0 where a package.json of the project lists it, so this can wait. `@frontmcp/plugin-skilled-openapi` no longer
installs it:

```bash
rg -n '@frontmcp/adapters'
```

**Change:** import from the new packages, where the names are the same, and list the ones you use in place of
`@frontmcp/adapters`:

| Old import                                           | New import                  |
| ---------------------------------------------------- | --------------------------- |
| `@frontmcp/adapters` or `@frontmcp/adapters/openapi` | `@frontmcp/adapter-openapi` |
| `@frontmcp/adapters/skills`                          | `@frontmcp/skill-bundles`   |

**Verify:** the search finds nothing, and the type-check passes.

#### BC2-381: CodeCall lists its skill tools only on a server with skills

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-381-codecall-lists-its-skill-tools-only-on-a-server-with-skills)

**Applies when:** the server uses CodeCall and has no skills, and something names one of the two tools:

```bash
rg -n 'codecall[:.]search(Skills|Knowledge)' -g '!node_modules'
```

**Change:** remove the names from prompts, client configuration and tests. A server with skills keeps both tools: change
nothing there.

**Verify:** `tools/list` has `codecall.search`, and the two tools only when the server has skills.

#### BC2-382: A provider sends people back to the server's public address

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-382-a-provider-sends-people-back-to-the-servers-public-address)

**Applies when:** `auth` is in remote mode or has `providers`, and the server sets `FRONTMCP_PUBLIC_URL`, or has an entry
path and no `local.issuer`, or has its entry path in `local.issuer`:

```bash
rg -n "mode: 'remote'|providers: \[|FRONTMCP_PUBLIC_URL|entryPath|issuer:" -g '!node_modules'
```

**Change:** set `FRONTMCP_PUBLIC_URL` to the server's public address. `local.issuer`, where it is set, counts before it.
A production deployment on Vercel that sets neither uses the project's production address.
In this order the provider accepts the old and the new version, but a sign-in under way during the update may have to be
started again:

1. Allow `<public address>/oauth/provider/<id>/callback` at the provider, without the entry path, beside the old address.
2. Update all instances of the server.
3. Remove the old address at the provider, and a proxy rule that rewrites `/mcp/oauth/...` to `/oauth/...`.

With `providerConfig.dcrEnabled` the server registers the new address itself and gets a new client at the provider. The
provider no longer renews refresh tokens of the old client, so people sign in at the provider again.

**Verify:** open `/oauth/authorize` from a client: `redirect_uri` in the provider's address is the new one, and the
sign-in comes back to the server.

#### BC2-383: The page of a React widget is minified, and `ui.fileBundleOptions` works

**Package:** `@frontmcp/uipack, @frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-383-the-page-of-a-react-widget-is-minified-and-uifilebundleoptions-works)

**Applies when:** a tool sets `ui.fileBundleOptions`, or a widget reads the name of a function or class at run time:

```bash
rg -n "fileBundleOptions|FileBundleOptions|treeShake|jsxImportSource" -g '!node_modules'
rg -n "\.name\b|displayName" -g '*.tsx' -g '*.jsx' -g '!node_modules'
```

**Change:** remove `treeShake`, `jsxFactory`, `jsxFragment` and `jsxImportSource`. Write a name a widget reads as a
string, or set `fileBundleOptions: { minify: false }` on its tool.

**Verify:** the widget renders and works in the host.

#### BC2-384: Widgets show in ChatGPT, Claude and other MCP Apps hosts by default

**Package:** `@frontmcp/sdk, @frontmcp/uipack, @frontmcp/ui` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-384-widgets-show-in-chatgpt-claude-and-other-mcp-apps-hosts-by-default)

**Applies when:** a tool has a `ui`, and a client or test of yours reads `_meta['ui/html']` or `_meta['frontmcp/cdn']`, expects an import map for `esm.sh` in the page, or passes `platformType` to `renderToolTemplate()`; or a script in an HTML template reads `window.__mcpToolOutput`, or the height of a widget is a share of its frame (`80vh`):

```bash
rg -n "ui/html|frontmcp/cdn|importmap|toHaveRenderedHtml" -g '!node_modules'
rg -n "__mcpTool(Output|Input)|__mcpStructuredContent" -g '!node_modules'
rg -n "[0-9](d|s|l)?vh\b" -g '*.tsx' -g '*.jsx' -g '*.html' -g '*.tool.ts' -g '!node_modules'
rg -n "servingMode|resourceMode|renderToolTemplate\(" -g '!node_modules'
```

**Change:** read the page of a `{ file }`, HTML or Markdown template from its `ui://` resource and hand it each result, or
set `servingMode: 'inline'` on its tool. In the script of an HTML template, take the data from
`window.FrontMcpBridge.onToolResult()`, or set `servingMode: 'inline'`. Set `autoResize: false` on a widget whose height
is a share of its frame (`80vh`). Remove `platformType` from `renderToolTemplate()`.

**Verify:** the server starts without an error on a widget, the widget shows its data in ChatGPT, Claude or another MCP
Apps host, and its buttons work.

#### BC2-385: A tool with a widget keeps the text it returns

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-385-a-tool-with-a-widget-keeps-the-text-it-returns)

**Applies when:** a tool with a `ui` returns `content` itself:

```bash
rg -n "structuredContent" -g '*.tool.ts' -g '*.widget.tsx' -g '!node_modules'
```

**Change:** read `output` where a template reads `output.structuredContent`. A client that parsed the text as JSON reads
`structuredContent`.

**Verify:** the widget shows its data, and the client gets the text of the tool.

#### BC2-386: A task answer under 2026-07-28 has the fields of the task at its top level

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-386-a-task-answer-under-2026-07-28-has-the-fields-of-the-task-at-its-top-level)

**Applies when:** a client, script or test of yours sends JSON-RPC to a 2026-07-28 server and reads a task. FrontMCP's own
clients need no change, but must be on 2.0 before the servers they call are:

```bash
rg -n "result\??\.task\b|\[.task.\]|not awaiting input" -g '!node_modules'
```

**Change:** read the task's fields from the result, `result.taskId` instead of `result.task.taskId`, where `resultType` is
`'task'`. Leave code for protocol 2025-11-25 as it is: there the field `task` stays. Remove what handles
`is not awaiting input` from `tasks/update`: such an answer is acknowledged now.

**Verify:** a `tools/call` of a tool with `taskSupport`, from a client that declares `io.modelcontextprotocol/tasks`,
answers `resultType: 'task'` with a `taskId` beside it.

#### BC2-387: Without sign-in, a tool with optional task support runs within the call

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-387-without-sign-in-a-tool-with-optional-task-support-runs-within-the-call)

**Applies when:** the server has callers without sign-in and a tool with `taskSupport: 'optional'`, or a test expects one of
the two refusals:

```bash
rg -n "taskSupport: 'optional'|Tasks require an authenticated caller|Invalid task creation result|TASK_SESSION_REQUIRED" -g '!node_modules'
```

**Change:** nothing for most servers. Set `taskSupport: 'required'` on a tool that must never run within a request, and
update tests that expect the refusal.

**Verify:** on a public server, the tool answers with `resultType: 'complete'` to a client that declares the extension.

#### BC2-388: Work whose server stopped ends for whoever reads it

**Package:** `@frontmcp/sdk`, `@frontmcp/storage-sqlite` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-388-work-whose-server-stopped-ends-for-whoever-reads-it)

**Applies when:** the server runs background tasks, jobs or workflows on a serverless platform, or a test waits for a run
to end after a crash:

```bash
rg -n "createFetchHandler|target\W+(vercel|lambda)|its runner is gone|JOB_INTERRUPTED|'interrupted'" -g '!node_modules'
```

**Change:** nothing on Vercel, where FrontMCP finds the platform's `waitUntil` itself. On another platform, where the
server is mounted with `createFetchHandler()`, pass it to the handler: `handle(request, { waitUntil })`. A function that
`frontmcp build --target lambda` writes has no `waitUntil`: run jobs and workflows there with `background: false`, and
leave `taskSupport` off the tools. In a test that kills a server, wait more than 30 seconds for the run to end.

**Verify:** a task or a background job that takes some seconds reaches `completed` on the deployed function, with nobody
polling it.

#### BC2-390: A client assertion names the issuer of this server

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-390-a-client-assertion-names-the-issuer-of-this-server)

**Applies when:** a client authenticates with a key (`private_key_jwt`), other than ChatGPT and Claude:

```bash
rg -n "private_key_jwt|client_assertion|setAudience|clientCredentials" -g '!node_modules'
```

**Change:** sign for `issuer` from `/.well-known/oauth-authorization-server` instead of the token endpoint, and set no `typ` or one
of `JWT` and `client-authentication+jwt`. A client you cannot change yet goes on the list:

```ts
auth: {
  mode: 'local',
  clientAssertions: { tokenEndpointAudienceClients: [...TOKEN_ENDPOINT_AUDIENCE_CLIENTS, 'my-client'] },
}
```

**Verify:** the client gets a token. The server log names each client that still signs for the token endpoint once, and
says `token_endpoint_audience` for one that is refused for it.

#### BC2-391: A token request authenticates its client in one way

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-391-a-token-request-authenticates-its-client-in-one-way)

**Applies when:** a client of your own sends a Basic header and `client_secret` or `client_assertion` to `/oauth/token`, or a
reverse proxy passes its own `Authorization: Basic` header on:

```bash
rg -n "client_secret|client_assertion|Basic |proxy_set_header Authorization" -g '!node_modules'
```

**Change:** send one of them. Let the proxy remove its header for `/oauth/token`.

**Verify:** sign-in and refresh work, and the server log has no `Token request refused`.

#### BC2-392: A machine token ends when its client changes

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-392-a-machine-token-ends-when-its-client-changes)

**Applies when:** the server has `auth.clientCredentials: true`:

```bash
rg -n "clientCredentials: true" -g '!node_modules'
```

**Change:** let a client of your own ask for a new token when it gets 401, and subscribe again once after the update.
Where `claimsMapping.userId` or a `claimsResolver` renames a client, let its waiting job and workflow runs end before the update.

**Verify:** the client works after the update without a manual step, and the server log has no
`The client of this token was changed or removed` a minute later.

#### BC2-393: A token request asks for this server and for scopes only

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-393-a-token-request-asks-for-this-server-and-for-scopes-only)

**Applies when:** a client of your own sends `resource` or `authorization_details` to `/oauth/token`:

```bash
rg -n "authorization_details|resource:|'resource'" -g '!node_modules'
```

**Change:** send the `resource` that `/.well-known/oauth-protected-resource` names, or none, and no `authorization_details`.

**Verify:** sign-in and refresh work, and no answer of `/oauth/token` is `invalid_target` or
`invalid_authorization_details`.

#### BC2-394: An `id-jag` entry that lists `tenants` needs `auth.tenant`

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-394-an-id-jag-entry-that-lists-tenants-needs-authtenant)

**Applies when:** a release candidate of 2.0 redeems ID-JAGs on your server, and an entry lists `tenants` or maps `audTenants`:

```bash
rg -n "tenants: \[|audTenants|resolvePerson" -g '!node_modules'
rg -n "tenant: ['\"(]|tenantRequired" -g '!node_modules' # auth.tenant, when it is set
```

**Change:** set `auth.tenant` to the claim that carries the tenant (`'tenant'`), also where only
`authorities.claimsMapping.tenantId` reads it. Set `auth.tenantRequired: false` when the server also serves people without
a tenant. Give each value of `audTenants` a tenant of its own, or say in `resolvePerson` who a person is, with `audTenant`.
Look a person up there by `issuer`, `tenant` and `subject`. Tell the people of such an entry to connect their accounts
again.

**Verify:** the server starts, and `this.auth.user.tenantId` is the tenant that the ID-JAG names.

#### BC2-395: Each claim of an ID-JAG has a type and a size, and the token says how a person signed in and who acts for them

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-395-each-claim-of-an-id-jag-has-a-type-and-a-size-and-the-token-says-how-a-person-signed-in-and-who-acts-for-them)

**Applies when:** a release candidate of 2.0 redeems ID-JAGs on your server, and a rule or `claimsMapping` reads one of these claims, or
your provider sends `authorization_details`:

```bash
rg -n "profile: 'id-jag'" -g '!node_modules'
rg -n "claims\.(acr|amr|auth_time|act)|: '(acr|amr|auth_time|act)" -g '!node_modules'
```

**Change:** put a condition on `claims.id_jag.iss` beside one on `claims.acr`, `claims.amr`, `claims.auth_time` or
`claims.act`. Read roles, permissions, the user and the tenant from other claims. Answer `keepSignIn: true` in `resolvePerson`
where you take the provider's word for how your own user signed in. Where the log says `invalid_claim`, have the provider's
administrator correct the claim it names. For a `jwksUri` at a private address, or a server whose `fetch` goes through a proxy, set `jwks` instead.

**Verify:** the token of an ID-JAG that says `amr` has it, and a rule that asks for `mfa` refuses one that does not.

#### BC2-396: A machine that requests more scopes than it may have gets those it may have

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-396-a-machine-that-requests-more-scopes-than-it-may-have-gets-those-it-may-have)

**Applies when:** a client of your own uses the `client_credentials` grant of this server, and relies on `invalid_scope`:

```bash
rg -n "client_credentials|invalid_scope" -g '!node_modules'
```

**Change:** compare the `scope` of the answer with the scopes the client needs.

**Verify:** a request with one allowed and one other scope answers 200, and `scope` names the allowed one.

#### BC2-397: A remote app's `oauth` sign-in takes the metadata of exactly its issuer, and a method that server lists

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-397-a-remote-apps-oauth-sign-in-takes-the-metadata-of-exactly-its-issuer-and-a-method-that-server-lists)

**Applies when:** the server has a remote app with `remoteAuth: { mode: 'oauth' }` and no `tokenUrl`:

```bash
rg -n "mode: ['\"]oauth['\"]" -g '!node_modules'
curl -s https://auth.example.com/.well-known/oauth-authorization-server
```

**Change:** set `issuer` to the `issuer` of that metadata, character for character, or set `tokenUrl`. For a server that
lists `private_key_jwt` alone in `token_endpoint_auth_methods_supported`, set `clientKey` instead of `clientSecret`.

**Verify:** the server starts, and lists the remote's tools.

#### BC2-398: A remote app with `remoteAuth` mode `oauth` declares the client credentials extension

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-398-a-remote-app-with-remoteauth-mode-oauth-declares-the-client-credentials-extension)

**Applies when:** the server has a remote app with `remoteAuth: { mode: 'oauth' }`, and you run that remote or test
what it receives:

```bash
rg -n "mode: ['\"]oauth['\"]" -g '!node_modules'
```

**Change:** nothing for a remote that ignores extensions it does not know. Update one that compares the client's
capabilities with an empty object.

**Verify:** the remote's log shows `io.modelcontextprotocol/oauth-client-credentials` in `capabilities.extensions`, and the
server lists the remote's tools.

#### BC2-399: A server of several instances needs a shared token storage for clients that sign assertions

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-399-a-server-of-several-instances-needs-a-shared-token-storage-for-clients-that-sign-assertions)

**Applies when:** `dcr.clients` has a client with a key, and the server runs as several instances:

```bash
rg -n "private_key_jwt|strictClientAssertionStorage" -g '!node_modules'
rg -n "FRONTMCP_DEPLOYMENT_MODE" -g '!node_modules'
```

**Change:** set `auth.tokenStorage` to a storage that all instances share. Remove `future.strictClientAssertionStorage`.

**Verify:** the server starts, and its log has no line with `Used assertions (jti)`.

#### BC2-434: Shown HTML and Markdown keep no style elements, forms or frames

**Package:** `@frontmcp/ui` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-434-shown-html-and-markdown-keep-no-style-elements-forms-or-frames)

**Applies when:** the app shows HTML or Markdown with `@frontmcp/ui/renderer`: `rg -n "ContentView|renderContent\(|htmlRenderer|mdxRenderer" -g '!node_modules'`,
and the text has style elements, forms, frames or tool buttons of its own, or the app calls `DOMPurify.addHook()` or `DOMPurify.setConfig()`.

**Change:** move the styles to `style` attributes, or into the app around the text. Render forms, frames and tool buttons with components of
your own, beside `ContentView`. Apply hooks of your own by sanitizing the text before you give it to the renderer.

**Verify:** the output looks as before, and the forms and buttons beside it work.

#### BC2-435: A widget keeps its saved state per server, and opens no links that can run code

**Package:** `@frontmcp/uipack`, `@frontmcp/ui`, `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-435-a-widget-keeps-its-saved-state-per-server-and-opens-no-links-that-can-run-code)

**Applies when:** a widget saves state or opens links:

```bash
rg -n "setWidgetState|frontmcp:widget|openLink" -g '!node_modules'
```

**Change:** replace a `data:` or `blob:` URL given to `openLink()` with an `https:` URL that serves the same content, and code or tests that read the
`localStorage` key `frontmcp:widget:<tool>` with `getWidgetState()`.

**Verify:** the widget finds its state after a reload of the page, and its links open.

#### BC2-436: The `html` tag writes a `javascript:` URL as `#`

**Package:** `@frontmcp/uipack` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-436-the-html-tag-writes-a-javascript-url-as-)

**Applies when:** a widget template gives a script URL to the `html` tag: `rg -n "javascript:" -g '*.ts' -g '*.tsx' -g '!node_modules'`.

**Change:** write the code into the template itself, for example as `onclick`, or wrap the value in `trustedHtml()`.

**Verify:** the link or button of the widget works.

#### BC2-437: `mset()` of a Redis store fails when Redis refuses a write

**Package:** `@frontmcp/utils` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-437-mset-of-a-redis-store-fails-when-redis-refuses-a-write)

**Applies when:** your code calls `mset()` on a Redis store, or reads the arguments of a failed command:

```bash
rg -n "\.mset\(|command\??\.args" -g '*.ts' -g '!node_modules'
```

**Change:** catch the error of `mset()` where the caller can go on without the values, and leave `error.command.args` out of logs and
checks.

**Verify:** the tests of the code that calls `mset()` pass, with a store that refuses a write among them.

#### BC2-438: `this.orchestration`, `this.secureStore` and `this.credentials` are typed

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-438-thisorchestration-thissecurestore-and-thiscredentials-are-typed)

**Applies when:** the code declares these names itself, or gives a tool class a member with one of them:

```bash
rg -n "interface ExecutionContextBase|(private|protected|readonly|declare)\s+(orchestration|secureStore|credentials)\b" -g '*.ts' -g '!node_modules'
```

**Change:** remove the declaration, and casts such as `(this as any).orchestration`. Rename a member of your own.

**Verify:** `tsc --noEmit` passes.

#### BC2-450: An approval request names the call's arguments, and an `alwaysPrompt` approval is for that call

**Package:** `@frontmcp/plugin-approval` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-450-an-approval-request-names-the-calls-arguments-and-an-alwaysprompt-approval-is-for-that-call)

**Applies when:** `ApprovalPlugin` asks an approval system, by `webhook.url` or `recheck.url`:

```bash
rg -n "ApprovalPlugin|approval\.requested|approval\.status|alwaysPrompt" -g '!node_modules'
```

**Change:** allow the fields `arguments`, `argumentsDigest` and `argumentsOmitted` in the approval system, and show `arguments` to
the people who decide. Where they must not leave the server, set `includeArguments: false`: a
request then has the digest and `argumentsOmitted: true`, as one whose arguments are over 16 KiB. Accept a request without
`argumentsDigest` too: arguments nested too deeply have none. Raise
`webhook.maxPendingRequests` if more than 50 requests of one user wait at a time.

**Verify:** the approval system gets the arguments of a call, and an approved call of an `alwaysPrompt` tool runs when it is
sent again with the same arguments.

#### BC2-451: The dashboard page takes its token out of the address bar, and its cookie ends after 12 hours

**Package:** `@frontmcp/plugin-dashboard` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-451-the-dashboard-page-takes-its-token-out-of-the-address-bar-and-its-cookie-ends-after-12-hours)

**Applies when:** people or scripts open the dashboard with `?token=`, or keep its cookie:

```bash
rg -n "dashboard\?token=|frontmcp_dashboard" -g '!node_modules'
```

**Change:** open the link with the token again when the page answers `401`, at the latest 12 hours after it was loaded. A script
sends `Authorization: Bearer <token>` with each request instead of a kept cookie.

**Verify:** after opening `/dashboard?token=<token>` the address bar shows `/dashboard`, and the graph loads.

#### BC2-452: CodeCall budgets count anonymous callers without a session by their address

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-452-codecall-budgets-count-anonymous-callers-without-a-session-by-their-address)

**Applies when:** CodeCall has `budgets`, and the server answers callers without sign-in:

```bash
rg -n "budgets\s*:|FRONTMCP_TRUST_PROXY" -g '!node_modules'
```

**Change:** set `FRONTMCP_TRUST_PROXY=true` behind a reverse proxy that sets `X-Forwarded-For`. Review a limit that was meant for all
anonymous callers together.

**Verify:** with a small limit, a second address still gets an answer after a first one got `budget-exceeded`.

#### BC2-453: The formats for a model and inherited tools leave out tools for the app page only

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-453-the-formats-for-a-model-and-inherited-tools-leave-out-tools-for-the-app-page-only)

**Applies when:** a tool names a visibility without `'model'`, and a `connect*()` client for a model or an agent with
`inheritParentTools` uses the server's tools:

```bash
rg -n "visibility\s*:|inheritParentTools|connect(OpenAI|Claude|LangChain|VercelAI)|formatToolsForPlatform" -g '!node_modules'
```

**Change:** give a tool the model shall call `visibility: ['model', 'app']`. A client of your own in process that renders pages
declares `capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } }`.

**Verify:** `listTools()` of the client has every tool the model shall call, and none that only the page calls.

#### BC2-454: A remote tool is listed without a page that another app answers

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-454-a-remote-tool-is-listed-without-a-page-that-another-app-answers)

**Applies when:** the server has remote apps (`App.remote()`, `loadFrom` with a URL) whose tools name an MCP Apps page:

```bash
rg -n "App\.remote\(|resourceUri" -g '!node_modules'
```

**Change:** give each server's pages addresses of their own, such as `ui://<server>/<page>`, where the log names a tool that is
listed without its page.

**Verify:** `tools/list` of the gateway names each remote tool's page, and `resources/read` of it answers the page of that
remote app.

#### BC2-455: A client that resumes after an event the server does not have goes on listening

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-455-a-client-that-resumes-after-an-event-the-server-does-not-have-goes-on-listening)

**Applies when:** the server sets `transport.eventStore`, and a client or test checks the answer to `Last-Event-ID`, or `eventStore.redis` has a `keyPrefix`:

```bash
rg -n -i "eventStore|last-event-id" -g '!node_modules'
```

**Change:** expect `200` with nothing replayed where a test expected `400` for an unknown event id. Let the Redis user of the
server touch `<keyPrefix>events:*`.

**Verify:** after a restart, a client that resumes with an old `Last-Event-ID` gets `200` and the next notification of its
session.

#### BC2-456: A Node server can limit open connections and arriving bodies

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-456-a-node-server-can-limit-open-connections-and-arriving-bodies)

**Applies when:** a production server listens on an address that other machines reach, and its log or a test checks the startup warnings:

```bash
rg -n "http: \{|maxConnections|maxPendingBodies" -g '!node_modules'
```

**Change:** set `http.maxConnections` and `http.maxPendingBodies` above what your clients need. Leave them out where a proxy
keeps such limits.

**Verify:** the startup log has no `OPEN_REQUESTS_UNLIMITED`, and your clients keep their streams.

#### BC2-457: Two apps with an endpoint each both run a scheduled workflow of the same name

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-457-two-apps-with-an-endpoint-each-both-run-a-scheduled-workflow-of-the-same-name)

**Applies when:** apps have endpoints of their own and scheduled workflows:

```bash
rg -n "splitByApp|standalone\s*:|trigger\s*:\s*['\"]schedule" -g '!node_modules'
```

**Change:** nothing in most servers. If two apps have a scheduled workflow of the same name and only one run was wanted, remove one of them.

**Verify:** after the next scheduled time the job store has a run of the workflow for each app.

#### BC2-433: A built command-line program sends only the options it is given

**Package:** `frontmcp` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-433-a-built-command-line-program-sends-only-the-options-it-is-given)

**Applies when:** the project is built with `frontmcp build --target cli` and a script calls the program, or something
copies files out of `dist/cli` or `dist/node`:

```bash
rg -n "target cli|target: 'cli'|dist/cli|dist/node|install-[a-z-]+\.sh" -g '!node_modules'
```

**Change:** in each call of the program, add `--no-<option>` where the tool must get `false` for a yes/no option: one that
is left out is no longer sent. Read a tool's error from stderr, or use `--output json` and look at `isError`. Where a
bundle is copied into a project with `"type": "module"`, copy the `package.json` next to it too.

```bash
my-server find-orders --no-late
```

**Verify:** `<name> <command> --help` lists `--no-<option>` for each yes/no option, a call without options gives the
tool's default answer, and `<name> <command> 2>/dev/null` prints nothing when the tool fails.

#### BC2-490: Requests about a background task name it in the `Mcp-Name` header

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-490-requests-about-a-background-task-name-it-in-the-mcp-name-header)

**Applies when:** your own code, a script or a proxy builds 2026-07-28 requests about tasks:

```bash
rg -n "tasks/(get|update|cancel)" -g '!node_modules'
```

**Change:** send `Mcp-Name: <taskId>` with each of them. Update FrontMCP 1.x clients of the server first.

**Verify:** `tasks/get` answers with the task, and HTTP 400 without the header.

#### BC2-491: A remote app on 2026-07-28 waits for the background tasks of the remote

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-491-a-remote-app-on-2026-07-28-waits-for-the-background-tasks-of-the-remote)

**Applies when:** the project has remote apps. The part about tasks counts for those on protocol 2026-07-28, the part
about repeated calls for all:

```bash
rg -n -A8 "\.remote\(" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** nothing for most remotes. Set `client: { maxWaitMs }` to what your callers wait for, or `client: { tasks: false }`
to have each call answered at once. Where a tool of your own remote may run twice, give it `idempotentHint: true`.

**Verify:** call a tool of the remote that runs as a task: the call answers with its result.

#### BC2-492: `McpStatelessClient` takes only the kinds of results it asked for

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-492-mcpstatelessclient-takes-only-the-kinds-of-results-it-asked-for)

**Applies when:** the project makes an `McpStatelessClient`:

```bash
rg -n "new McpStatelessClient\(" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** where its server runs tools as background tasks, add `TASKS_CLIENT_CAPABILITY` to `capabilities`, next to the
others: `{ ...TASKS_CLIENT_CAPABILITY, elicitation: { form: {} } }`.

**Verify:** a call of such a tool returns its result.

#### BC2-493: A skill does not publish files and folders whose names begin with a dot

**Package:** `@frontmcp/sdk, @frontmcp/skill-bundles, frontmcp` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-493-a-skill-does-not-publish-files-and-folders-whose-names-begin-with-a-dot)

**Applies when:** a skill folder has names that begin with a dot:

```bash
find . -name SKILL.md -not -path '*/node_modules/*' -exec dirname {} \; | while read -r d; do find "$d" -mindepth 1 -name '.*' -not -name .DS_Store; done
```

**Change:** rename the files that clients of the skill need, and the links to them in its Markdown. Leave the rest.

**Verify:** the start logs no `Not published from the skill folder` for a file you need.

#### BC2-494: A skill's entry lists its files as they are on disk

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-494-a-skills-entry-lists-its-files-as-they-are-on-disk)

**Applies when:** two skills share a name, or a `SKILL.md` uses `<<` or an unquoted date in its frontmatter:

```bash
rg -n "^\s*<<:|: [0-9]{4}-[0-9]{2}-[0-9]{2}" -g 'SKILL.md' -g '!node_modules'
```

**Change:** give one of two skills at one path another `name` or `skillPath`, also when a skill has files below the path
of another one and the log says that it is served without them. Write out the keys that `<<` merged. Code
that read a frontmatter date as a `Date` gets text.

**Verify:** the server starts, and logs no `Hosts of the Skills extension may refuse`.

#### BC2-495: The skills client refuses more of what a server sends

**Package:** `@frontmcp/sdk, @frontmcp/testing` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-495-the-skills-client-refuses-more-of-what-a-server-sends)

**Applies when:** the project reads skills with FrontMCP's client:

```bash
rg -n "SkillsExtensionClient|SkillVerificationError|\.(readSkill|readDirectory)\(|\.skills\.(list|get|read|readDirectory)\(" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** pass `limits` for skills above 512 files or 16 MiB, and `skipInvalid: true` to go on without the invalid
entries of a listing. Handle the reasons `'contents'` and `'limits'` where the code compares `reason`.

**Verify:** the client lists the skills and reads a file of each.

#### BC2-496: `publicAccess.resources` decides about every resource that is not a skill

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-496-publicaccessresources-decides-about-every-resource-that-is-not-a-skill)

**Applies when:** the server sets `publicAccess`, and a resource that is no skill has a `skill://` URI:

```bash
rg -n "uri(Template)?: *['\"\`]skill://" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** add its name or URI to `publicAccess.resources` when anonymous callers may read it.

**Verify:** an anonymous `resources/list` has the resource only when it is listed there.

#### BC2-497: A page does not call a tool whose visibility leaves out the page

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-497-a-page-does-not-call-a-tool-whose-visibility-leaves-out-the-page)

**Applies when:** a tool sets `visibility` in `_meta.ui`, or `ui.resourceUri`:

```bash
rg -n "visibility: *\[ *['\"]model['\"] *\]|resourceUri:" -g '*.{ts,tsx,js,mts,mjs}' -g '!node_modules'
```

**Change:** add `'app'` to the tools that your widgets call. Begin each `ui.resourceUri` with `ui://`.

**Verify:** the server starts, and the buttons of your widgets work.

#### BC2-498: The widget bridge uses the names of MCP Apps for the host context and answers its host

**Package:** `@frontmcp/ui, @frontmcp/uipack` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-498-the-widget-bridge-uses-the-names-of-mcp-apps-for-the-host-context-and-answers-its-host)

**Applies when:** a widget reads the host context:

```bash
rg -n "getHostContext|onContextChange|\.(safeArea|timezone|viewport)\b" -g '*.{ts,tsx,js,jsx}' -g '!node_modules'
```

**Change:** nothing has to change. Prefer `safeAreaInsets`, `timeZone` and `containerDimensions`.

**Verify:** on a phone, or in a host that sends insets, the widget keeps clear of the edges.

#### BC2-499: The methods `skills/search` and `skills/load` have the prefix `frontmcp/`

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-499-the-methods-skillssearch-and-skillsload-have-the-prefix-frontmcp)

**Applies when:** your own client sends these requests, or a test compares the texts that name them:

```bash
rg -n "skills/(search|load)\b" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** put `frontmcp/` before the method name. A client of 1.x servers tries the new name, and the old one after `-32601`.

**Verify:** the server log has no warning that begins with `A client sent "skills/`.

#### BC2-480: No cursor of an event stream or of the events client passes an event that was not received

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-480-no-cursor-of-an-event-stream-or-of-the-events-client-passes-an-event-that-was-not-received)

**Applies when:** an event has `check()` and is offered by push, or code reads events with `client.events.subscribe()`:

```bash
rg -n "\bcheck\s*[(:]|cursorStore|events\.subscribe\(" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** give each item of `check()` the `eventId` its upstream knows it by, and its `cursor` where the upstream has a
position for each event. After a cut, a client gets the events of the last `check()` that it has not confirmed again.
Make the handling of an occurrence safe to repeat, by its `eventId`: after a restart, the events client gives the one your
code was working on again. A test that reads `subscription.cursor` right after an occurrence asks for the next one first.

**Verify:** end an `events/stream` after its first event and open it again with the last cursor it sent: the events after
that one arrive, with the ids they had.

#### BC2-481: What the server sends for MCP Events follows the schema of the extension

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-481-what-the-server-sends-for-mcp-events-follows-the-schema-of-the-extension)

**Applies when:** a client of your own reads `deliveryStatus`, or a test compares answers of `events/list` or `events/stream`:

```bash
rg -n "failedSince|deliveryStatus|events/active|events/list" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** test `failedSince` for a value, not against `null`. Do not subscribe anew on `active: false`: the refresh that answers
it has reactivated the subscription. Add `heartbeatMs` and `description` to the expectations of tests.

**Verify:** `events/list` has a `description` for each event, and a refresh of a healthy subscription answers no `failedSince`.

#### BC2-482: A webhook subscription is known by its arguments as the client sent them

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-482-a-webhook-subscription-is-known-by-its-arguments-as-the-client-sent-them)

**Applies when:** an event has an `inputSchema` with a default, a transform or a coercion, and clients subscribe to it by webhook:

```bash
rg -n -A12 "@Event\(|\bevent\(\{" -g '*.{ts,js,mts,mjs}' -g '!node_modules' | rg "default\(|transform\(|coerce|toLowerCase\(|trim\("
```

**Change:** send the arguments of the subscribe again when you refresh or unsubscribe. Where you keep the `id` of a subscription,
take the new one from the answer of the first refresh after the upgrade. Where your own client repeats an
`events/unsubscribe`, take the error `-32023` as done.

**Verify:** subscribe with and without an argument that has a default: the answers have two ids, and both secrets sign.

#### BC2-483: The 2026-07-28 client writes its MCP headers itself, and events have the headers of tools

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-483-the-2026-07-28-client-writes-its-mcp-headers-itself-and-events-have-the-headers-of-tools)

**Applies when:** a remote app sets `protocolVersion: '2026-07-28'` or `'auto'` beside `headers`, the code makes a `McpStatelessClient`, or
an event marks an argument with `x-mcp-header`:

```bash
rg -n "McpStatelessClient|protocolVersion: '(auto|2026-07-28)'|x-mcp-header" -g '!node_modules'
```

**Change:** remove `Accept`, `Content-Type`, `Mcp-Session-Id` and every `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` and
`Mcp-Param-*` from those `headers`. If a tool of the remote is missing after the upgrade, read the warning
`Rejecting tool "..."` and correct its `x-mcp-header` on the remote. A client of your own that asks for an event with a
marked argument sends the argument in its `Mcp-Param-*` header too.

**Verify:** the server starts, and lists the tools of its remote apps.

#### BC2-484: The events client asks only servers that announce MCP Events, and follows their heartbeat

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-484-the-events-client-asks-only-servers-that-announce-mcp-events-and-follows-their-heartbeat)

**Applies when:** code catches what `client.events` throws for a server without events, subscribes after `client.events.close()`, or a test
counts on the time of a reconnection:

```bash
rg -n "events\.(list|subscribe)\(|heartbeatTimeoutMs|EventRequestError" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** where the code tests `rpcCode === -32601`, test for `EventsNotSupportedError`. Set `heartbeatTimeoutMs: 60_000` for the
fixed time of 1.x. Make a new client instead of one that was closed.

**Verify:** against a server without events, `client.events.list()` rejects with `EVENTS_NOT_SUPPORTED`.

#### BC2-485: The startup list of state kept in memory names webhook subscriptions

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-485-the-startup-list-of-state-kept-in-memory-names-webhook-subscriptions)

**Applies when:** a server declares events, signs callers in, sets no `events.store` and sets `storage: { memory: 'error' }`:

```bash
rg -n "memory: 'error'" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** set `events.store` to a store that outlives the process, or `events: { webhook: { enabled: false } }` where no client
subscribes by webhook.

**Verify:** the server starts with `NODE_ENV=production`.

#### BC2-486: A JWT_SECRET under 32 bytes is not used as a key for requestState or connect links

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-486-a-jwt_secret-under-32-bytes-is-not-used-as-a-key-for-requeststate-or-connect-links)

**Applies when:** a `transparent` server runs on several instances, sets `JWT_SECRET` and no `VAULT_SECRET`, and a tool calls
`elicit()` or `sample()`, or a provider of `authProvidersVault` has a `connect` page:

```bash
rg -n "JWT_SECRET|VAULT_SECRET" --hidden -g '!node_modules' -g '!.git' -l
rg -n "\.(elicit|sample)\(|connect:" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** where the value of `JWT_SECRET` has fewer than 32 bytes, set `VAULT_SECRET` (`openssl rand -hex 32`) to the same
value on every instance, or a `JWT_SECRET` of 32 bytes or more. Ask the operator for the length; do not print the value.

**Verify:** the startup logs no `JWT_SECRET is under 32 bytes`.

#### BC2-487: A server on Vercel's edge runtime reads its environment variables

**Package:** `@frontmcp/utils` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-487-a-server-on-vercels-edge-runtime-reads-its-environment-variables)

**Applies when:** a FrontMCP server runs in a Vercel function on the edge runtime:

```bash
rg -n "runtime\s*[:=]\s*['\"](experimental-)?edge['\"]" -g '*.{ts,tsx,js,mjs}' -g '!node_modules'
```

**Change:** ask the operator for the names of the project's variables (`vercel env ls` lists them without their values), as
those set for the Node functions count on the edge runtime now:

- With `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`, install `@upstash/redis`: a store of `type: 'auto'` is in
  Upstash.
- With only `KV_REST_API_URL` and `KV_REST_API_TOKEN`, set the two Upstash variables to the same values and install
  `@upstash/redis` (BC2-052).
- With only `REDIS_URL` or `REDIS_HOST`, do the same with an Upstash database, or set `type: 'memory'` on a store that may
  stay in the memory of each instance.
- With `JWT_SECRET`, make sure that it has 32 bytes or more. Ask for the length; do not print the value.
- With `FRONTMCP_HTTP_ENTRY_PATH`, make sure that the route and its clients use that path, or set `http.entryPath`.

**Verify:** a preview deployment answers `tools/list`, and its log has no `[storage] Warning`.

#### BC2-359: createEdgeMcp() serves every app at its own path, and /metrics

**Package:** `@frontmcp/edge` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-359-createedgemcp-serves-every-app-at-its-own-path-and-metrics)

**Applies when:** a Worker calls `createEdgeMcp()`, and the server has `splitByApp`, a `standalone` app (`DashboardApp` is
one) or `metrics`; or a server on `createEdgeMcp()`, `createFetchHandler()` or the `cloudflare` build has a function in
`http.cors.origin`:

```bash
rg -n "createEdgeMcp\(|createFetchHandler\(|splitByApp|standalone:|DashboardApp|metrics:|origin:" -g '!node_modules'
```

**Change:** a Worker that sets `metrics: { enabled: true }` and calls `createEdgeMcp()` in an entry of its own does not
start after the update until that entry hands `@frontmcp/observability` over:

```ts
import * as observability from '@frontmcp/observability';
import { registerOptionalModule } from '@frontmcp/sdk';

registerOptionalModule('@frontmcp/observability', observability);
```

The Worker then serves `/metrics`. Set the token of `auth: 'token'` with `wrangler secret put`: without it, the Worker
refuses to start too. Without use for `/metrics`, take `metrics` out. A Worker that `frontmcp build --target cloudflare`
builds hands the package over by itself. A Node server with `metrics` needs the package installed, also when
`metrics.include` leaves out `process`: without it, the server no longer starts.

Before the update, check which apps the server has. Each `standalone` app and each app of a `splitByApp` server
is reachable now at `<entryPath>/<app id>`, with the sign-in and the tokens it has on Node: the server's, unless it has an
`auth` of its own. Give an app that is to stay closed its own `auth`, or take it out of `apps`. With `splitByApp`, or when
every app is `standalone`, the first app no longer answers at the entry path: point its clients at `<entryPath>/<app id>`.
They initialize again there, and sign in again unless their token's audience is the server's address without the app, or
the configured `expectedAudience`.

A function in `http.cors.origin` decides now, where 1.x ignored it with a warning and gave no origin the CORS headers.
Read it before the update: pages of each origin it allows can call the server from the browser, with the visitor's
cookies when `credentials: true` is set. An origin is refused when the function throws.

**Verify:** `tools/list` at each app's path lists that app's tools, and answers `401` without a token where the app has a
sign-in. With `splitByApp`, `POST` to the entry path answers `404`, and its `entryPaths` name every endpoint you expect and
no other. `/metrics` answers `401` without its token, or `404` when `metrics` is off. An `OPTIONS` request with an
`Origin` that the function refuses gets no `Access-Control-Allow-Origin`.

#### BC2-360: The dashboard page sends POST to the dashboard path

**Package:** `@frontmcp/plugin-dashboard` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-360-the-dashboard-page-sends-post-to-the-dashboard-path)

**Applies when:** the server has `DashboardApp`, and a proxy, a firewall or path rules before it know the paths the page
used in 1.x:

```bash
rg -n "dashboard/(sse|message)" -g '!node_modules'
```

**Change:** let `POST` through on the dashboard's path (`/dashboard`, after the server's `entryPath`), which the page now
calls once for its graph. Take `/dashboard/sse` and `/dashboard/message` away, unless a page of your own from
`cdn.entrypoint` or an older client uses them. Where the proxy adds the credential of the server's sign-in, let it do so
only after it has checked the visitor's own sign-in: `POST` on this path can call every tool of the dashboard, as the two
old paths can.

**Verify:** the dashboard page shows its graph, and `POST` to its path without a sign-in gets the proxy's refusal.

#### BC2-500: A frontmcp.config in a parent folder is loaded when only its owner can change it

**Package:** `frontmcp` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-500-a-frontmcpconfig-in-a-parent-folder-is-loaded-when-only-its-owner-can-change-it)

**Applies when:** `frontmcp` commands run in a folder below the one that holds `frontmcp.config.*`, and other users can
write to that config, its folder or a folder above it, through a group with other members, as others or by an access
control list, or own one of them, or the config is a symbolic link. Such are a Windows drive in WSL, a clone made with a umask of `0`, as on some CI runners, a
workspace that a group shares, and a container on a mounted folder of the host. The write access of a group that holds
your user alone, as on Ubuntu and Fedora, needs no change where `/usr/bin/getfacl` (package `acl`) is installed and shows
no access control list that names somebody else. In the folder that holds the config, as the user who runs the
commands, this lists it and its folder when the group or others can write to them or another user owns them, and a config
that is a link:

```bash
find . -maxdepth 1 \( -name . -o -name 'frontmcp.config.*' \) \
  \( -perm -g+w -o -perm -o+w -o -type l -o ! -user root ! -user "$(id -u)" \)
```

On macOS, `ls -led . frontmcp.config.*` shows their access control lists, and the same with the folders above shows
theirs. An `allow` entry with more than rights to read, for anybody but you and root, is write access of somebody else.

**Change:** name the file with `--config` or `FRONTMCP_CONFIG`, or run the command in the folder that holds the config.
Where modes can be changed (not on a Windows drive in WSL, for example), you can take the access away instead; do it again
when git has written the config anew:

```bash
chmod go-w . frontmcp.config.*
```

On macOS, `chmod -N` with the path takes an access control list away. Where `/bin/ls` cannot show the lists, as for a
folder with a line break in its name, name the file.

Where only your private group can write on Linux, install the package `acl` instead, which many container images are without. When
root runs the command on macOS, or where `/etc/nsswitch.conf` names a directory service, that group also needs the name of
the user who owns the folder, in `/etc/group`; otherwise name the file or take the access away.

Replace a link with a `.ts` or `.js` file that imports the shared config.

**Verify:** a command run in the folder below, such as `npx frontmcp check`, loads the config and ends without
`so it was not loaded`.

#### BC2-501: compileSkilledBundleFromOpenApi reads no other document unless refResolution allows it

**Package:** `@frontmcp/skill-bundles`, `@frontmcp/adapter-openapi` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-501-compileskilledbundlefromopenapi-reads-no-other-document-unless-refresolution-allows-it)

**Applies when:** code calls `compileSkilledBundleFromOpenApi()` (`rg -n "compileSkilledBundleFromOpenApi" -g '!node_modules'`) with an
OpenAPI document that has a `$ref` to another document, one that does not start with `#`; or an `OpenapiAdapter` for such
a document sets `loadOptions.refResolution` without `allowedProtocols` (`rg -n "refResolution" -g '!node_modules'`).

**Change:** pass the hosts the document may read from, or put the schemas in the document:

```typescript
const refResolution = { allowedProtocols: ['https'], allowedHosts: ['schemas.example.com'] };
await compileSkilledBundleFromOpenApi(openapiDocument, skills, { bundleId, version, refResolution });
```

In an adapter, add `allowedProtocols` to `loadOptions.refResolution`. These options say nothing of the servers that the
tools call (BC2-518). For the other changes of `compileSkilledBundleFromOpenApi()`, see BC2-519 and BC2-521.

**Verify:** the call returns a bundle, and its operations have the `inputSchema` and `outputSchema` of the other document.

#### BC2-502: FetchCredentialMiddleware takes the origins of its providers

**Package:** `@frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-502-fetchcredentialmiddleware-takes-the-origins-of-its-providers)

**Applies when:** code makes a `FetchCredentialMiddleware`: `rg -n "FetchCredentialMiddleware" -g '!node_modules'`; or a request
with the credential of a provider, to a host that only a wildcard entry of its origins allows, has a `dispatcher`, goes to an
address that is not public, or is a `Request` with a body of more than 10 MiB.

**Change:** list the origins of each provider, and pass them as the third argument:

```typescript
const origins: Record<string, string[]> = { maps: ['https://maps.example.com'] };
const middleware = new FetchCredentialMiddleware(
  tokenAccessor,
  { maps: queryApplier('key') },
  (provider) => origins[provider],
);

const {
  init,
  url = target,
  send = fetch,
} = await middleware.applyCredentials(target, { credentials: { provider: 'maps' } });
const response = await send(url, init);
```

`send` is the fetch that connects to the addresses that were checked, for a host that only a wildcard entry allows; your own
`fetch` looks the host up again. For a `dispatcher`, or an address that is not public, list the exact origin of the host.
Give a longer body as a stream in `init.body`.

**Verify:** the project compiles, and a request to each API your providers are for still carries its credential.

#### BC2-503: A token for skills HTTP with auth 'bearer' names its audience

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-503-a-token-for-skills-http-with-auth-bearer-names-its-audience)

**Applies when:** `skillsConfig` sets `auth: 'bearer'` without `jwt.audience`:

```bash
rg -n -A8 "skillsConfig" -g '!node_modules' | rg "bearer|audience"
```

**Change:** set the audience your identity provider puts in the tokens for the skills endpoints:

```ts
skillsConfig: { enabled: true, auth: 'bearer', jwt: { issuer: 'https://login.example.com', audience: 'skills-api' } },
```

Without the option, a token must name the server's own address, such as `FRONTMCP_PUBLIC_URL`. Set that variable behind a proxy
that ends TLS: the address has the scheme of the connection otherwise.

**Verify:** `curl -H "Authorization: Bearer <token>" https://<server>/llm.txt` answers 200 with a token for that audience.

#### BC2-504: A subscription follows the feature flag of its resource, and runs the hooks of its app

**Package:** `@frontmcp/plugin-feature-flags, @frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-504-a-subscription-follows-the-feature-flag-of-its-resource-and-runs-the-hooks-of-its-app)

**Applies when:** a resource has a `featureFlag`, or a plugin installed on an app hooks `resources:subscribe`:

```bash
rg -n "featureFlag|resources:subscribe" -g '!node_modules'
```

**Change:** let the client go on when a subscription is answered `FEATURE_FLAG_DISABLED`. For a hook that is to see every app:

```ts
@(FlowHooksOf('resources:subscribe').Will('subscribe', { appliesTo: 'all-apps' }))
```

**Verify:** subscribe to a resource with its flag on, change the resource and see the update arrive; turn the flag off, and the next change brings none.

#### BC2-505: A field that a plugin enforces needs a hook on every flow that serves the entry

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-505-a-field-that-a-plugin-enforces-needs-a-hook-on-every-flow-that-serves-the-entry)

**Applies when:** a plugin of yours declares `enforcesMetadata`, or a job or a workflow declares `approval` or `featureFlag`:

```bash
rg -n "enforcesMetadata|@Job\(|@Workflow\(" -g '!node_modules'
```

**Change:** give the plugin a hook on each flow that the error names:

```ts
@(FlowHooksOf('resources:subscribe').Will('subscribe'))
subscribe(ctx: FlowCtxOf<'resources:subscribe'>) {
  assertNoEmbargo(ctx.state.resource);
}
```

Take `approval` and `featureFlag` off jobs and workflows, and give those `permissions`.

**Verify:** the server starts, and a subscription and a completion for an entry with the field are refused as its read is.

#### BC2-506: The page of a tool follows its feature flag

**Package:** `@frontmcp/sdk, @frontmcp/plugin-feature-flags` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-506-the-page-of-a-tool-follows-its-feature-flag)

**Applies when:** a tool has a `ui` and a `featureFlag`, or a plugin of yours hooks `tools:filter`:

```bash
rg -n "featureFlag|tools:filter" -g '!node_modules'
```

**Change:** where the flag is on for some users only, serve the page through the host instead of from a route:

```ts
ui: { template: SalesChart, servingMode: 'static' },
```

**Verify:** with the flag on, the host shows the widget; with the flag off, `resources/read` of its page answers `Resource not found`.

#### BC2-507: An error result of a tool is the script's in CodeCall, whatever its code

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-507-an-error-result-of-a-tool-is-the-scripts-in-codecall-whatever-its-code)

**Applies when:** a tool that CodeCall scripts call answers with an error result that has a `_meta.code`:

```bash
rg -n "isError: true" -g '!node_modules'
```

**Change:** raise the error where the client has to act:

```ts
throw new ToolCredentialsRequiredError({ toolId: 'github-deploy', providers: ['github'] });
```

**Verify:** a script that calls the tool without the credential stops, and `codecall.execute` answers `TOOL_CREDENTIALS_REQUIRED`.

#### BC2-508: A skill is served by name where its `visibility` says

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-508-a-skill-is-served-by-name-where-its-visibility-says)

**Applies when:** a skill has `visibility: 'http'`, or an external provider serves skills with `visibility`, `availableWhen` or `featureFlag`:

```bash
rg -n "visibility: 'http'|externalProvider" -g '!node_modules'
```

**Change:** give a skill that MCP clients load the default `visibility`:

```ts
visibility: 'both',
```

**Verify:** `frontmcp/skills/load` returns the skills your clients load by name, and the server's log names no skill that is not served.

#### BC2-509: A task that runs longer than its ttl is kept, and counted, until it ends

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-509-a-task-that-runs-longer-than-its-ttl-is-kept-and-counted-until-it-ends)

**Applies when:** the server has `tasks` enabled, and a tool with `taskSupport` can run longer than the ttl of its tasks:

```bash
rg -n "taskSupport|defaultTtlMs|maxConcurrentPerSession" -g '!node_modules'
```

**Change:** bound how long the tool runs, and pass its signal on:

```ts
timeout: { executeMs: 10 * 60_000 },
```

**Verify:** a caller at `maxConcurrentPerSession` gets a new task once one of its tasks ended or was cancelled.

#### BC2-510: A condition in a rule needs two values it can compare

**Package:** `@frontmcp/auth` | **Severity:** high | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-510-a-condition-in-a-rule-needs-two-values-it-can-compare)

**Applies when:** a rule of `authorities` leaves someone or something out, by a claim, an argument or a variable that can be
missing, or compares one whose type varies (a number sent as text, a claim that is a text or a list):

```bash
rg -n "op: '(neq|notIn)'|\bnot: \{|value: (null|'')" -g '!node_modules'
```

The 2.0 server names each such rule at startup, in one warning that ends with `(BC2-510)`: go through that list.

**Change:** for each such rule, decide what a caller without the claim, or a call without the argument, gets. Admitted: say
so with `empty: true`, which holds for a value that is absent, `null`, an empty text or an empty list. Refused: for a claim, put
`empty: false` beside the condition; for an argument, make it required (in the `inputSchema`, with a prompt's `required`, or
as a path parameter), with `.min(1)` where it can be empty. Both end the warning. Don't put `empty: false` or `exists: true`
on an argument: a list has no arguments, so the entry leaves `tools/list`. Read rules with `exists: true` on a claim that can
be an empty text or list by hand: they deny on it, and most of them are not in the list.

```ts
const notSuspended = {
  anyOf: [
    { attributes: { conditions: [{ path: 'claims.status', op: 'empty', value: true }] } },
    { attributes: { conditions: [{ path: 'claims.status', op: 'neq', value: 'suspended' }] } },
  ],
};
// match: { 'claims.deleted_at': null }, and eq with '', now deny every caller: ask for no value instead. This also
// admits a token without the claim, which 1.x did not
const notDeleted = { attributes: { conditions: [{ path: 'claims.deleted_at', op: 'empty', value: true }] } };
// not: { attributes: { match: { 'input.region': 'eu' } } }, for a call without `region` too
const otherRegion = {
  anyOf: [
    { attributes: { conditions: [{ path: 'input.region', op: 'empty', value: true }] } },
    { not: { attributes: { match: { 'input.region': 'eu' } } } },
  ],
};
```

Write each `value` in the type the token and the arguments have, `5` or `'5'`: nothing is converted. For a claim that is a
list, write `not` around `contains` instead of `neq` or `notIn`. Where that list can be empty, add the `empty: true`
branch, or map it with `claimsMapping.roles` and write `not: { roles: { any: [...] } }`.

Look at the claim behind `roles` and `permissions` in a real token: a list of texts, or a text with spaces between the names.
For any other shape, such as a list of objects, map the path of the names or build the list in a `claimsResolver`, which
returns `[]` for a caller who has none. A text a `claimsResolver` returns, `'staff,editor'` or `'staff'`, is no list, and
every rule on it denies: split it there. Names are compared whole. A token without the claim still is a caller without roles.
While either list can't be read, guards, custom evaluators and the relationship resolver are not called, and a rule that needs
one denies, under `not` too.

**Verify:** the server starts without a warning that names BC2-510; a caller with a token of each kind you issue reaches
the entries meant for them; outside production, the refusal of a condition that has no two values to compare reads
`could not be checked`, with the reason.

#### BC2-511: An initialize goes on with an anonymous session only while that session is open

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-511-an-initialize-goes-on-with-an-anonymous-session-only-while-that-session-is-open)

**Applies when:** the server serves anonymous session clients, and a client of your own sends `initialize` or opens `/sse` with a session id it kept:

```bash
rg -n "mode: 'public'|allowAnonymous" -g '!node_modules'
rg -n -i "mcp-session-id|sse\?sessionId" -g '!node_modules'
```

**Change:** read the session id from the answer to each `initialize`, and open `/sse` without one:

```ts
const sessionId = answer.headers.get('mcp-session-id');
```

**Verify:** restart the server, and the client goes on after its next `initialize`, without a `404`.

#### BC2-512: Legacy SSE streams count towards transport.sessions.maxSessions

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-512-legacy-sse-streams-count-towards-transportsessionsmaxsessions)

**Applies when:** the server has legacy SSE clients (the default `transport.protocol` serves them), and sets `maxSessions` or has thousands of clients connected to one process:

```bash
rg -n "maxSessions" -g '!node_modules'
```

**Change:** count the legacy SSE clients that are connected at once too:

```ts
transport: { sessions: { maxSessions: 3_000 } }, // Streamable HTTP sessions and open SSE streams
```

**Verify:** no `GET /sse` and no `initialize` is answered `503` with `SESSION_LIMIT_REACHED` at your peak load.

#### BC2-514: A fetch handler and a Worker answer the hosts named in FRONTMCP_ALLOWED_HOSTS

**Package:** `@frontmcp/sdk, @frontmcp/edge` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-514-a-fetch-handler-and-a-worker-answer-the-hosts-named-in-frontmcp_allowed_hosts)

**Applies when:** the environment of a server on `createFetchHandler()`, a Worker included, sets the variable:

```bash
rg -n "FRONTMCP_ALLOWED_HOSTS" --hidden -g '!node_modules' -g '!.git'
```

**Change:** name every host the server is reached under:

```toml
# wrangler.toml
[vars]
FRONTMCP_ALLOWED_HOSTS = "api.example.com,my-worker.example.workers.dev"
```

**Verify:** a request under each of those hosts is served, and one under another host is answered `403` with
`Invalid Host header`.

#### BC2-515: The server's log lines show the start of a long text a request sent

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-515-the-servers-log-lines-show-the-start-of-a-long-text-a-request-sent)

**Applies when:** something reads the server's own log lines, such as an alert, a parser or a `@LogTransport` that
looks for a long value of a request, or a widget logs more than 4,000 characters at once.

**Change:** match on the start of the value, or find the line by its `requestId` or `errorId`. Log a long value you need
whole from the tool itself:

```typescript
this.logger.info(report); // written whole
```

**Verify:** the alert or parser still finds the line of a usual request.

#### BC2-513: A Worker with sessions counts a caller's requests over all its sessions

**Package:** `@frontmcp/edge, @frontmcp/sdk, @frontmcp/guard` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-513-a-worker-with-sessions-counts-a-callers-requests-over-all-its-sessions)

**Applies when:** a Worker is built with `sessions`, and its clients have several sessions open, share an address, or the
server hooks the `http:request` flow:

```bash
rg -n "sessions:|http:request|throttle" -g '*.ts' -g '!node_modules' -g '!dist'
```

**Change:** set `throttle.global` to what one caller sends over all its sessions, and give the limits one store:

```typescript
throttle: {
  enabled: true,
  global: { maxRequests: 1800, windowMs: 60_000, partitionBy: 'caller' },
  storage: { type: 'cloudflare-durable-object' },
}
```

Put a hook of `http:request` that must run once for a request in a session at a stage that only the object runs:
`handleWebFetch`, or `handleMcp2026` for MCP 2026-07-28.

**Verify:** a client with two sessions gets `429` once both together passed the limit.

#### BC2-516: A request that names a legacy SSE session is answered on every path and method

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-516-a-request-that-names-a-legacy-sse-session-is-answered-on-every-path-and-method)

**Applies when:** a client you wrote yourself uses legacy SSE and names its session on `GET /sse`, or sends its messages
to a path other than the one in the `endpoint` event:

```bash
rg -n "/sse|/message" -g '*.ts' -g '!node_modules' -g '!dist'
```

**Change:** open a stream with `GET /sse` without a session id, and post to the URL of the `endpoint` event.

**Verify:** the client reconnects after its stream closed, and gets `202` for each message.

#### BC2-517: The input schemas of an OpenAPI document have a limit for all tools together

**Package:** `@frontmcp/adapter-openapi`, `@frontmcp/plugin-skilled-openapi` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-517-the-input-schemas-of-an-openapi-document-have-a-limit-for-all-tools-together)

**Applies when:** the server loads a very large OpenAPI document with `OpenapiAdapter`
(`rg -n "OpenapiAdapter" -g '!node_modules'`), and its start fails with "The input schemas of the tools have more than
250000 parts", or an error says that `generateOptions.maxTotalSchemaNodes` must be a whole number; or the log of
`SkilledOpenApiPlugin` says that a bundle was not applied, as "the schemas of its operations" have more than 250000 parts,
or those of one operation more than 40000. In a bundle, what a schema writes counts at least half a part for each schema,
object and item of a list, equal to another or not: one that writes more than 500,000 is refused by default.

**Change:** choose the operations with `generateOptions.includeTags`, `includePaths` or `includeOperations`, or set
`generateOptions.maxTotalSchemaNodes` to a whole number above 250,000, up to 100,000,000, which limits the size of all
generated tools too. Take a value such as `Infinity` out. For a bundle, take operations out, or set
`maxSchemaParts` of the plugin to a number up to 1,000,000. Where one operation is too large, take
`additionalProperties: false` out of the schema that its references share, and compile the bundle again.

**Verify:** the server starts, `tools/list` has the tools of the operations you need, and the log says "applied" for the bundle.

#### BC2-518: With an empty baseUrl, an adapter calls only public servers, and with credentials only the origin of its document

**Package:** `@frontmcp/adapter-openapi` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-518-with-an-empty-baseurl-an-adapter-calls-only-public-servers-and-with-credentials-only-the-origin-of-its-document)

**Applies when:** an `OpenapiAdapter` has an empty `baseUrl`:

```bash
rg -n "baseUrl: ''" -g '!node_modules'
```

**Change:** set `baseUrl` to the server of the document, with its path (`https://api.example.com/v1`). An API at an address
inside your network always needs it: `loadOptions.refResolution.allowInternalIPs` is for the documents that are read.

**Verify:** the server starts, and a call of a tool of the adapter returns an answer of the API.

#### BC2-519: An operationId that several operations have chooses none of them

**Package:** `@frontmcp/adapter-openapi`, `@frontmcp/skill-bundles` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-519-an-operationid-that-several-operations-have-chooses-none-of-them)

**Applies when:** an `OpenapiAdapter` has `includeOperations`, or code calls `compileSkilledBundleFromOpenApi()`, with a document that
repeats an `operationId`:

```bash
rg -n "includeOperations|compileSkilledBundleFromOpenApi" -g '!node_modules'
```

**Change:** give each operation an `operationId` of its own, in the document or with `loadOptions.overlays`, or add `includePaths`
or `includeMethods` for the operation you mean.

**Verify:** the startup log has no line with "of includeOperations to", and `tools/list` has the tool you expect.

#### BC2-520: What the aliases of a YAML file repeat has a limit

**Package:** `@frontmcp/utils`, `@frontmcp/sdk`, `@frontmcp/skill-bundles`, `@frontmcp/plugin-skilled-openapi`, `frontmcp` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-520-what-the-aliases-of-a-yaml-file-repeat-has-a-limit)

**Applies when:** a YAML file that FrontMCP reads, or a Skilled OpenAPI bundle, repeats large parts or long texts with
aliases, or one schema of a bundle has more than 2,000,000 characters and writes many of them more than once, as a bundle
does whose OpenAPI document uses one component with long descriptions hundreds of times in one answer:

```bash
rg -n "[:-] \*[A-Za-z0-9_-]+\s*$" -g '*.{yml,yaml,md}' -g '!node_modules'
```

**Change:** use `$defs` and `$ref` for the parts of a schema that repeat, or split the file. An alias of a small part needs no
change. For a bundle that `compileSkilledBundleFromOpenApi()` makes, change the OpenAPI document: the compiler writes each
`$ref` out. Use the component less often in the operation that the error names, or shorten its descriptions.
`limitAliases: false` is an option of `loadYaml()` and `loadAllYaml()` in your own code; the limits of a bundle have none.

**Verify:** the server starts, its log has no line with "repeat too much" or "Bundle repeats too much", and `load_skill` answers
for each skill.

#### BC2-521: A bundle has no argument for a header that a client, a credential or a proxy sets

**Package:** `@frontmcp/skill-bundles`, `@frontmcp/plugin-skilled-openapi` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-521-a-bundle-has-no-argument-for-a-header-that-a-client-a-credential-or-a-proxy-sets)

**Applies when:** a Skilled OpenAPI bundle that `compileSkilledBundleFromOpenApi()` did not build has header entries in a `mapper`, or an
earlier version built it from a document with a header parameter such as `X-Real-IP`:

```bash
rg -n "\"type\": ?\"header\"|type: '?header" -g '!node_modules'
```

**Change:** build the bundle again with 2.0, or remove the entry and its input from `inputSchema`. Set the media type of a body in
`serialization.contentType`, and send a credential with the auth binding.

**Verify:** the bundle is applied at startup: the log has no line with "takes no argument".

#### BC2-522: Headers that name the client are no inputs, and path filters leave out unclear paths

**Package:** `@frontmcp/adapter-openapi` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-522-headers-that-name-the-client-are-no-inputs-and-path-filters-leave-out-unclear-paths)

**Applies when:** an OpenAPI document has a header parameter that names the client, or `includePaths` or `excludePaths` is set and a
path of the document has `%2F`, `%5C`, a backslash or `//`:

```bash
rg -n -i "x-real-ip|client-ip|connecting-ip|includePaths|excludePaths" -g '!node_modules'
```

**Change:** send the header with `headersMapper` or `additionalHeaders`, and choose an operation with such a path by its
`operationId`, its tags or `filterFn`. `excludePaths` compares a path as the document writes it (`/admin/` is not `/admin`):
for a document that is not your own, name what you want with `includePaths` or `includeOperations`.

**Verify:** `tools/list` has the tools you expect, and the startup log has no line that begins with "includePaths and
excludePaths make no tool".

#### BC2-523: run_workflow in a web page ends after 8 seconds, its calls included

**Package:** `@frontmcp/plugin-skilled-openapi` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-523-run_workflow-in-a-web-page-ends-after-8-seconds-its-calls-included)

**Applies when:** a server that runs in a web page has `SkilledOpenApiPlugin`, and its scripts make slow or many calls:

```bash
rg -n "SkilledOpenApiPlugin|@enclave-vm/browser" -g '!node_modules'
```

**Change:** run slow actions with `execute_action`, or split a script that needs more than 8 seconds.

**Verify:** `run_workflow` in the page answers without `Script execution timed out after 8000ms`.

#### BC2-524: CodeCall's sidecar has default limits of its own

**Package:** `@frontmcp/plugin-codecall` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-524-codecalls-sidecar-has-default-limits-of-its-own)

**Applies when:** a server turns CodeCall's sidecar on:

```bash
rg -n "sidecar" -g '!node_modules'
```

**Change:** name the limits your scripts need. For scripts that pass on files of up to 20 MiB, or join strings to them:

```ts
CodeCallPlugin.init({
  sidecar: {
    enabled: true,
    maxReferenceSize: 20 * 1024 * 1024,
    maxTotalSize: 64 * 1024 * 1024,
    maxResolvedSize: 20 * 1024 * 1024,
    allowComposites: true,
  },
});
```

**Verify:** the server starts, and `codecall.execute` runs a script that handles your largest tool result without
`TOOL_RESULT_NOT_STORED` or `Cannot concatenate reference IDs`.

#### BC2-525: CodeCall on node-vm does not start with --unhandled-rejections=strict

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-525-codecall-on-node-vm-does-not-start-with---unhandled-rejectionsstrict)

**Applies when:** a server with the CodeCall plugin is started with the flag:

```bash
rg -n -e "--unhandled[-_]rejections" -g '!node_modules'
```

Look in the environment of the deployment too (`NODE_OPTIONS`), and in a Node configuration file (`node.config.json`).

**Change:** take the flag away, or keep it and run scripts in the interpreter:

```ts
CodeCallPlugin.init({ vm: { runtime: 'interpreter' } });
```

**Verify:** the server starts, and `codecall.execute` runs a script.

#### BC2-526: A server accepts only tokens that name it

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-526-a-server-accepts-only-tokens-that-name-it)

**Applies when:** the server runs in public, local or remote mode without `auth.local.issuer` (`auth.issuer` in public mode), and
the project comes from 1.15.4 or older, or code or tests of its own sign tokens with the server's `JWT_SECRET` or
`signKey`:

```bash
rg -n -g '!node_modules' 'JWT_SECRET|hmacSecret|signKey|SignJWT|jwt\.sign'
```

**Change:** add the claim `frontmcp_server`, with the server's `info.name`, to each token your own code signs. Give a
`TestTokenFactory` that signs with `hmacSecret` the option `serverName`; `auth.createToken()` of `@frontmcp/testing` needs
nothing, unless the server sets `health: { enabled: false }`: then name it with `test.use({ serverName })`. Coming from
1.15.4 or older, run the latest 1.15.x on every instance for a day before 2.0, or let clients renew their tokens once.

```ts
new SignJWT({ sub: 'user-1', scope: 'openid', frontmcp_server: 'desk' }); // info: { name: 'desk' }
```

**Verify:** a request with a token of your own code gets 200, and the server log has no `Token does not name the server that
issued it` a day after the upgrade.

#### BC2-527: A deny list refuses a request whose client address is not known

**Package:** `@frontmcp/guard` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-527-a-deny-list-refuses-a-request-whose-client-address-is-not-known)

**Applies when:** the config has `throttle.ipFilter.denyList`, and the server runs on the fetch handler inside code of its own or as
a route handler of a web framework, or code calls `IpFilter` or `checkIpFilter()` of `@frontmcp/guard`:

```bash
rg -n -g '!node_modules' 'denyList|checkIpFilter|new IpFilter'
rg -n -g '!node_modules' 'createFetchHandler|createHandler|createEdgeMcp'
```

**Change:** hand the runtime's second argument to the handler (`(request, info) => handler(request, info)`), or
`{ remoteAddr: { hostname: <client address> } }`. Behind a proxy that writes `X-Forwarded-For`, set
`ipFilter.trustProxy: true` instead. Where the address cannot be known, take `denyList` out and filter at the proxy.

**Verify:** a request from an address on neither list gets 200, and the server log has no `request rejected by ipFilter` with
the reason `unknown-address`.

#### BC2-528: Local and remote mode need a token storage with a conditional write

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-528-local-and-remote-mode-need-a-token-storage-with-a-conditional-write)

**Applies when:** `auth.mode` is `local` or `remote`, and `auth.tokenStorage` is Cloudflare KV or an adapter of your own:

```bash
rg -n -A4 -g '!node_modules' 'tokenStorage'
rg -n -g '!node_modules' 'CloudflareKv|cloudflare-kv|extends BaseStorageAdapter|implements StorageAdapter'
```

**Change:** use Redis, Upstash, SQLite, D1 or a Durable Object for `auth.tokenStorage`, or give your adapter `set()` with
`ifNotExists: true`. For one use per instance, set the option:

```ts
auth: { mode: 'local', tokenStorage, clientAssertions: { allowPerInstanceReplay: true } },
```

**Verify:** the server starts, and a connect link that connected a credential is refused when its page is submitted again.

#### BC2-529: A distributed server that takes signed requests, DPoP proofs or uploads needs a store

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-529-a-distributed-server-that-takes-signed-requests-dpop-proofs-or-uploads-needs-a-store)

**Applies when:** the server runs in the deployment mode `distributed`, takes signed requests, DPoP proofs or uploads, and has no
`redis` or other shared store:

```bash
rg -n -g '!node_modules' "FRONTMCP_DEPLOYMENT_MODE|target: 'distributed'"
rg -n -g '!node_modules' "trigger: 'webhook'|type: 'hmac'|publishEndpoint|dpop:|files:"
```

**Change:** set the top-level `redis`. To let each instance remember its own, set the option:

```ts
idempotency: { allowPerInstanceReplay: true },
```

**Verify:** the server starts, and of two copies of one signed request sent to two instances the second gets a 401.

#### BC2-530: The CLI takes a version, a range or a dist-tag of plain letters

**Package:** `frontmcp` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-530-the-cli-takes-a-version-a-range-or-a-dist-tag-of-plain-letters)

**Applies when:** a script or a `package.json` names a dist-tag with a character other than letters, digits, `_`, `-`, `~` and `.`,
or a range with a number after a wildcard (`1.x.5`, `^1.x.5`), or a command installs `node_modules` or `favicon.ico`, which npm has no package
for:

```bash
rg -n -g '!node_modules' 'frontmcp (upgrade|install)'
```

**Change:** name the version, a range such as `1.x`, or a tag of plain letters: `frontmcp upgrade --to next`.

**Verify:** `frontmcp upgrade --dry-run --to <tag>` names the version it would move to.

#### BC2-531: A wildcard origin of a provider stands for public addresses

**Package:** `@frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-531-a-wildcard-origin-of-a-provider-stands-for-public-addresses)

**Applies when:** a provider in `authProvidersVault` lists an origin with `*.`, and a host under it resolves to an address that is
not public:

```bash
rg -n "origins:.*\*\." -g '!node_modules'
```

**Change:** list the exact origin of that host: `origins: ['https://*.example.com', 'https://crm.corp.example']`.

**Verify:** a tool that calls the host with the provider's credential gets its answer, not `CREDENTIAL_ORIGIN_NOT_ALLOWED`.

#### BC2-532: A ticket your own code signs names its server and endpoint

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-532-a-ticket-your-own-code-signs-names-its-server-and-endpoint)

**Applies when:** code of your own signs tickets: `rg -n "signIncrementalAuthTicket" -g '!node_modules'`.

**Change:** name the server and endpoint in each ticket:

```ts
signIncrementalAuthTicket({ sub, appId: 'billing', audience: incrementalTicketAudience(this.scope) }, secret);
```

**Verify:** the link adds the app as the server's own links do (BC2-219), and the server's log has no
`does not name this server and endpoint`.

#### BC2-533: An app is granted by its own id only

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-533-an-app-is-granted-by-its-own-id-only)

**Applies when:** an app's id is `constructor`, `toString`, `valueOf`, `hasOwnProperty` or another member of every object:

```bash
rg -n "id: '(constructor|toString|valueOf|toLocaleString|hasOwnProperty|isPrototypeOf|propertyIsEnumerable)'" -g '!node_modules'
```

**Change:** give the app another id, or list its id among the apps a caller is granted.

**Verify:** a caller with the grant calls the app's tools.

#### BC2-534: Three names are no CodeCall namespace

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-534-three-names-are-no-codecall-namespace)

**Applies when:** a server with the CodeCall plugin has a tool whose name starts with one of the three names:

```bash
rg -n "name: '(hasOwnProperty|isPrototypeOf|propertyIsEnumerable)\." -g '!node_modules'
```

**Change:** call it by name in stored scripts: `callTool('hasOwnProperty.check', { ... })`.

**Verify:** `codecall.execute` runs a script that calls the tool.

#### BC2-535: The check of a call's arguments has a limit of its work

**Package:** `@frontmcp/adapter-openapi, @frontmcp/plugin-skilled-openapi` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-535-the-check-of-a-calls-arguments-has-a-limit-of-its-work)

**Applies when:** a server has the OpenAPI adapter or the Skilled OpenAPI plugin, and its callers send very long lists or very
large objects (more than about 5,000 rows of 10 fields in one call), or an action answers with one:

```bash
rg -n "OpenapiAdapter|SkilledOpenApiPlugin|defaultMaxResponseBytes" -g '!node_modules'
```

**Change:** send fewer items at once, or raise `maxCheckSteps` on the adapter or the plugin. Where a warning at startup says
that a union is too large (more than about 19,500 branches that are not all constants), raise `maxCheckSteps`, or write the
constants among its branches as one `enum`. Where one says that an object declares more than 12,480 properties, put some of
them into objects of their own, or describe equal ones with `additionalProperties` or `patternProperties`. An action whose answer is above
the limit fails after its request was made, and its error says `the request was sent`: do not repeat one that changes
something.

```ts
OpenapiAdapter.init({
  name: 'desk',
  url: 'https://api.example.com/openapi.json',
  maxCheckSteps: 3_000_000, // for calls with very long lists
});
```

**Verify:** the largest call your clients make succeeds; a refused one says `too much work to check` and names the argument.

#### BC2-536: The token's email and name are the ones `authenticate()` returns

**Package:** `@frontmcp/sdk, @frontmcp/auth` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-536-the-tokens-email-and-name-are-the-ones-authenticate-returns)

**Applies when:** local sign-in has `auth.authenticate`, and a rule, a tool, `claimsMapping`, `auth.tenant` or a
client reads `email`, `email_verified` or `name` of the token:

```bash
rg -n "authenticate\s*[:(]|user\.email|claims\.(email|email_verified|name)" -g '!node_modules'
```

**Change:** return the verified account's `email` and `name` among the `claims` of `authenticate()`, with
`email_verified: true` where you checked the address. An email that is only typed in the form is in the token with
`email_verified: false`, and in `this.auth.user.email` too, so have each tool that reads it look at
`this.auth.claims['email_verified']` as well. Rules, `claimsMapping` and `auth.tenant` take no such email
(BC2-545).

Declare in `login.fields` the `email` and `name` inputs of a `login.render` page that the token should carry.

**Verify:** after a sign-in the token and `/oauth/userinfo` have the account's `email`, without `email_verified:
false`.

#### BC2-537: A custom `AuthorizationStore` is told which client presents a replaced refresh token

**Package:** `@frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-537-a-custom-authorizationstore-is-told-which-client-presents-a-replaced-refresh-token)

**Applies when:** your code implements `AuthorizationStore`, or calls one of these:

```bash
rg -n "revokeReusedRefreshToken|reusedRefreshTokenFamily|deletePendingAuthorization|implements AuthorizationStore" -g '!node_modules'
```

**Change:** add the `RefreshTokenProof` to the tokens your store creates, and pass the client that presents a token to
`reusedRefreshTokenFamily`. `replacedRefreshToken(record, proof)` gives the record to keep of a replaced token: that of
an earlier version is kept until its grant ends. The store has a new method too, `updatePendingAuthorization(record)`,
which keeps a changed sign-in only while the store still has its record, and `deletePendingAuthorization(id)` returns a
boolean: `true` from the one call that removed the record, else `false`. A sign-in gives its code only after `true`:
with a store that returns nothing, each one ends with a `400` page. Add `updatePendingAuthorization`, and return from
`deletePendingAuthorization` whether it removed the record.

**Verify:** the code type-checks, a sign-in completes, and a refresh token presented by its client after it was replaced
answers `400 invalid_grant` and ends the token that replaced it.

#### BC2-538: A stream ends when its client does not read it, or reads very slowly

**Package:** `@frontmcp/sdk, @frontmcp/protocol` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-538-a-stream-ends-when-its-client-does-not-read-it-or-reads-very-slowly)

**Applies when:** clients keep a stream open without reading it, or read many or large answers over a slow connection.
Look at how `transport` is set:

```bash
rg -n -A4 "transport:|sse:" -g '*.ts' -g '!node_modules'
```

**Change:** set the limits of `transport.sse` for your clients: `stallTimeoutMs`, `minBytesPerSecond` and
`maxUnsentBytes` for one stream, and `maxUnsentBytesTotal` for all streams of the process (256 MiB; set it above your
largest answer, and within the memory of the process). `false` is no limit. Have a legacy SSE client send a request
again that is answered 503 with `Retry-After`. On an `events/stream`, a client that reads gets every answer of an
event's `check()` whole, also one larger than `maxUnsentBytes`: the next is asked for once it has room. For a client
that does not read, the stream keeps up to `maxUnsentBytes`, or one answer where that is larger, and asks for no other;
what is published meanwhile has `maxUnsentBytes` of its own. `check()` may be asked again from the same cursor, so it
must answer the same events for it. Keep the bytes of one answer bounded, by `maxEvents` and the size of its events, and
well below `maxUnsentBytesTotal`.

**Verify:** a client of your own that reads its streams sees no `STREAM_NOT_READ` and no stream that ends early.

#### BC2-539: An anonymous caller without a session is counted under its client IP

**Package:** `@frontmcp/guard, @frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-539-an-anonymous-caller-without-a-session-is-counted-under-its-client-ip)

**Applies when:** a limit with `partitionBy: 'userId'` or `'session'` serves anonymous callers:

```bash
rg -n "partitionBy: '(userId|session)'" -g '*.ts' -g '!node_modules'
```

**Change:** where that limit was your cap on all anonymous calls together, cap them with `partitionBy: 'global'` (for
the server, `throttle.global`).

**Verify:** two anonymous clients at two addresses each get the full limit.

#### BC2-540: The texts of an event subscription have a maximum size

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-540-the-texts-of-an-event-subscription-have-a-maximum-size)

**Applies when:** your events have a `check()` that answers long cursors, or clients subscribe with long arguments:

```bash
rg -n -A12 'check\(' -g '*.event.ts' -g '!node_modules'
```

**Change:** have `check()` answer a position, not the state behind it, or raise
`events.subscriptions.maxCursorLength`.

**Verify:** a client polls with the cursor of the answer before it, and gets no `Invalid cursor`.

#### BC2-541: The definition of a workflow registered at runtime has a maximum size

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-541-the-definition-of-a-workflow-registered-at-runtime-has-a-maximum-size)

**Applies when:** `jobs.allowDynamicRegistration` is on and callers register workflows with long texts or large static
step inputs:

```bash
rg -n 'allowDynamicRegistration|register_workflow|update_workflow' -g '*.ts' -g '!node_modules'
```

**Change:** keep a definition under 64 KiB: give large data to `execute_workflow`, or name a file or record that the
job reads.

**Verify:** your callers' `register_workflow` and `update_workflow` calls are answered `success: true`.

#### BC2-542: A list of a remote MCP server has a maximum size

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-542-a-list-of-a-remote-mcp-server-has-a-maximum-size)

**Applies when:** a remote MCP server of yours lists more than 10,000 tools, resources, resource templates or prompts,
or one of these lists is over 16 MiB:

```bash
rg -n "App\.remote\(|\.remote\(|urlType: 'url'|new McpStatelessClient\(" -g '*.ts' -g '!node_modules'
```

**Change:** raise `transportOptions.maxListEntries` and `transportOptions.maxListBytes` of that remote.

**Verify:** the log has no warning that names `maxListEntries` or `maxListBytes`, and `tools/list` holds the remote's
tools.

#### BC2-543: A session keeps at most 64 KiB of what its client declares

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-543-a-session-keeps-at-most-64-kib-of-what-its-client-declares)

**Applies when:** a client of yours sends large values in `clientInfo` (an icon as a `data:` URL, for example) or in its
`capabilities`, or reads the HTTP status of a refused `initialize`:

```bash
rg -n 'icons:|experimental:|extensions:|UNSUPPORTED_CLIENT_VERSION' -g '*.ts' -g '!node_modules'
```

**Change:** have the client declare less, or raise `transport.sessions.maxClientDataBytes`.

**Verify:** your clients' `initialize` is answered with a result and an `Mcp-Session-Id`.

#### BC2-544: The id of a request has at most 1,024 characters

**Package:** `@frontmcp/sdk, @frontmcp/protocol` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-544-the-id-of-a-request-has-at-most-1024-characters)

**Applies when:** a client of your own writes its request ids, and builds them from other data:

```bash
rg -n "jsonrpc: '2.0'" -g '*.ts' -g '!node_modules'
```

**Change:** have it count its requests, or use a UUID.

**Verify:** no request of the client is answered `REQUEST_ID_TOO_LONG`.

#### BC2-545: An unverified email decides nothing about its user

**Package:** `@frontmcp/auth, @frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-545-an-unverified-email-decides-nothing-about-its-user)

**Applies when:** `authorities.claimsMapping`, `auth.tenant` or a rule reads `email`, and users sign in with a typed
email or at a provider that does not say `email_verified: true`:

```bash
rg -n "(userId|roles|permissions|tenantId|tenant): *'email'|claims\.email|fromClaims: *'email'|email.*split\('@'\)" -g '*.ts' -g '!node_modules'
```

**Change:** return `email` and `email_verified: true` from `authenticate()` for an address it checked; with a
provider, have it send `email_verified: true`. For one that never sends the claim, set `verifiesEmail: true` on its
entry (`auth.providers`, `auth.assertionGrants.issuers`, or `providerConfig` in remote mode), by which you state that
this provider checks the addresses of its users, or go by another claim.

**Verify:** a user signed in each way you offer reaches what the address gives them, and `this.auth.user.sub` is the
address.

#### BC2-546: The URL of a skill's instructions reaches what `fetch.egress` allows

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-546-the-url-of-a-skills-instructions-reaches-what-fetchegress-allows)

**Applies when:** a skill takes its instructions from a URL on localhost or a private network, or one that redirects
there:

```bash
rg -n "instructions: \{ url" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** list the hosts in `fetch: { egress: { allow: ['docs.internal'] } }`, those of redirects too.

**Verify:** the start logs no `Failed to load skill`, and `skill://<name>/SKILL.md` has the text.

#### BC2-547: A subscribed resource URI has at most 4096 characters

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-547-a-subscribed-resource-uri-has-at-most-4096-characters)

**Applies when:** clients subscribe to resources whose URIs can be longer than 4096 characters, such as a template
that takes a whole query or document as a parameter.

**Change:** put an id in the URI in place of the long value.

**Verify:** `resources/subscribe` of the longest URI your clients build answers `{}`.

#### BC2-548: A webhook receiver's declared path covers what continues it at a slash

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-548-a-webhook-receivers-declared-path-covers-what-continues-it-at-a-slash)

**Applies when:** an origin your clients give as a webhook callback serves the document, a path in its `receivers` has
no `/` at its end, and the callback does not answer the challenge.

**Change:** list the path of each callback, or its folder with a `/` at the end, in `receivers`.

**Verify:** `events/subscribe` with the callback succeeds, and the callback gets no `verification` request.

#### BC2-549: Transparent mode takes public keys only in `providerConfig.jwks`

**Package:** `@frontmcp/sdk, @frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-549-transparent-mode-takes-public-keys-only-in-providerconfigjwks)

**Applies when:** `auth.mode` is `'transparent'` and `providerConfig.jwks` is set inline:

```bash
rg -n -A6 "providerConfig:" -g '*.{ts,js,mts,mjs}' -g '!node_modules' | rg jwks
```

**Change:** list the public members of each key.

**Verify:** the server starts, and `/.well-known/jwks.json` lists the keys.

#### BC2-550: On Linux a browser of another user does not complete a sign-in

**Package:** `@frontmcp/auth, frontmcp` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-550-on-linux-a-browser-of-another-user-does-not-complete-a-sign-in)

**Applies when:** a program that calls `signInNative`, or a CLI built with `authRequired`, runs on Linux as another
user than the browser, or on a Mac that blocks `osascript`; or a program opens the sign-in page more than once on
Linux, which ends the sign-in with `opened_elsewhere`.

**Change:** run `login` with `--no-browser` and open the URL it prints; in your own program, show the URL in
`openBrowser` and set `callbackFromAnyUser: true`, and call `openPage()` once.

**Verify:** the browser shows `Signed in`, the program has its tokens, and `login` prints the account of the user.

#### BC2-551: A refreshed token holds only the scopes that are allowed now

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-551-a-refreshed-token-holds-only-the-scopes-that-are-allowed-now)

**Applies when:** a server in `local` or `remote` mode has a scope in the tokens of earlier sign-ins that
`auth.allowedScopes`, or the `scope` of their client, does not list.

**Change:** list the scope before the upgrade, or let the users of that client sign in again.

**Verify:** a `refresh_token` request answers with the scopes the client needs in `scope`.

#### BC2-552: An encrypted SQLite value is bound to its row

**Package:** `@frontmcp/storage-sqlite` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-552-an-encrypted-sqlite-value-is-bound-to-its-row)

**Applies when:** `encryption.secret` is set for a SQLite file, and several processes share the file during the
update, a rollback must keep the file, or your own code reads or writes its rows:

```bash
rg -n "decryptValue|expires_at" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** stop the processes that share the file, update them, and start them again, the first time as BC2-559
says. Keep a copy of the file for a rollback. Read and write rows through the store.

**Verify:** after the update sessions and stored values are found, and the log has no `SqliteDecryptionError`.

#### BC2-553: A record of `EncryptedTypedStorage` is bound to its storage key

**Package:** `@frontmcp/utils, @frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-553-a-record-of-encryptedtypedstorage-is-bound-to-its-storage-key)

**Applies when:** your code uses `EncryptedTypedStorage`, and copies or renames its records in the store, or several
processes share the store during the update:

```bash
rg -n "EncryptedTypedStorage" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** move records with `get()` and `set()`. Before a namespace or a key prefix is renamed, read the records
through the old one and write them through the new one. For records of earlier versions, see BC2-559.

**Verify:** `get()` returns the moved records.

#### BC2-554: `codecall.describe` counts every name of a call towards `maxDefinitions`

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-554-codecalldescribe-counts-every-name-of-a-call-towards-maxdefinitions)

**Applies when:** your code calls `codecall.describe` with more than 8 names, or more than your `maxDefinitions`:

```bash
rg -n "codecall.describe|maxDefinitions" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** split the names over several calls, or raise `maxDefinitions` in `CodeCallPlugin.init()`.

**Verify:** your `codecall.describe` calls are not answered `describes at most <n> tools per call`.

#### BC2-555: An answer of the OpenAPI adapter does not repeat the server's credential

**Package:** `@frontmcp/adapter-openapi` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-555-an-answer-of-the-openapi-adapter-does-not-repeat-the-servers-credential)

**Applies when:** an operation answers with the credential the server calls the API with, such as one that reads the
current API key, and your client uses that value.

**Change:** read the value where the server has it from, and not from the answer of the tool.

**Verify:** call the operation: its answer has `[REDACTED]` at most where your client does not read.

#### BC2-556: The flow of protocol 2026-07-28 is named handle:mcp-20260728

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-556-the-flow-of-protocol-2026-07-28-is-named-handlemcp-20260728)

**Applies when:** your code hooks or runs this flow, or a log query or an alert names it:

```bash
rg -n "mcp-202607280728"
```

**Change:** replace the name with `handle:mcp-20260728`, in queries together with the update.

**Verify:** the search finds nothing, and your queries find requests of protocol 2026-07-28.

#### BC2-557: The dashboard page loads from the hosts that cdn names only

**Package:** `@frontmcp/plugin-dashboard` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-557-the-dashboard-page-loads-from-the-hosts-that-cdn-names-only)

**Applies when:** `cdn.entrypoint` is set for the dashboard, and that UI loads scripts, data, styles, images or fonts
from another host than its own, a `cdn` library loads its modules from another host than its own, or a `cdn` value is no
`https:` URL:

```bash
rg -n "DashboardPlugin\.init|entrypoint:" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** list those origins in `cdn.origins`, and write each `cdn` value as an `https:` URL or a path that starts
with `/`.

**Verify:** open the dashboard: the browser's console shows no `Content Security Policy` error.

#### BC2-558: A feature flag adapter gets a hash of the session id

**Package:** `@frontmcp/plugin-feature-flags` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-558-a-feature-flag-adapter-gets-a-hash-of-the-session-id)

**Applies when:** Flags are evaluated by LaunchDarkly, Split.io, Unleash or an adapter of your own, for callers
without a user, or with Unleash's `sessionId` stickiness:

```bash
rg -n "adapter: '(launchdarkly|splitio|unleash|custom)'" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** replace session ids in rules with the value of `featureFlagSessionId(id)`, and set one
`MCP_SESSION_SECRET` for all instances.

**Verify:** call a flagged tool twice in one session without a user: the flag service shows one key of 32 hex digits
for both.

#### BC2-559: Encrypted values of earlier versions open after a start with `earlierValues: 'rewrite'` only

**Package:** `@frontmcp/storage-sqlite, @frontmcp/utils, @frontmcp/sdk, @frontmcp/auth, @frontmcp/plugin-remember` | **Severity:** high | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-559-encrypted-values-of-earlier-versions-open-after-a-start-with-earliervalues-rewrite-only)

**Applies when:** a SQLite file with `encryption.secret`, secrets of a persistent `auth.secureStore`, entries of the
Remember plugin in Redis, Upstash or another store that lasts, or records of `EncryptedTypedStorage`, were written by
a version before 2.0.0 and must be kept:

```bash
rg -n "encryption: \{ ?secret|secureStore|RememberPlugin|EncryptedTypedStorage" -g '*.{ts,js,mts,mjs}' -g '!node_modules'
```

**Change:** stop every process of the earlier version, and keep a copy of the file. Start once with `earlierValues:
'rewrite'` beside each `encryption.secret`, then remove it. Read every record of an `EncryptedTypedStorage` once with
`earlierValues: 'rewrite'`. With a persistent `auth.secureStore`, set its `encryption.earlierValues: 'rewrite'` until
the secrets were read, and with `RememberPlugin` in a store that lasts set it until the log says how many entries were
bound.

**Verify:** the first start logs `rewrote <n> values of an earlier version`, and the next one, without the option, has
no line that names `earlierValues`.

#### BC2-560: An answer of a Skilled OpenAPI action or a remote MCP server does not repeat the server's credential

**Package:** `@frontmcp/plugin-skilled-openapi, @frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-560-an-answer-of-a-skilled-openapi-action-or-a-remote-mcp-server-does-not-repeat-the-servers-credential)

**Applies when:** an action of a Skilled OpenAPI bundle, or a tool, resource or prompt of a remote app, answers with
the credential it was called with, and your client or a workflow script uses that value.

**Change:** read the value where the server has it from, and not from the answer.

**Verify:** call it: the answer has `[REDACTED]` at most where your client and scripts do not read.

### Removals

### Removals

### Removals

#### BC2-008: Skills serve only the MCP Skills extension (SEP-2640)

**Package:** `@frontmcp/sdk` | **Severity:** medium | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-008-skills-serve-only-the-mcp-skills-extension-sep-2640)

**Applies when:** the server serves skills (`@Skill`, `skillDir()`, skills registered at runtime, Skilled OpenAPI, an
external provider) and a client, test or script uses the draft surface, or a skill's name breaks the Agent Skills
rules:

```bash
rg -n 'skill://index\.json|notifications/skills/list_changed|io\.modelcontextprotocol\.skills/path'
rg -n -A3 "skills/list" # params offset, limit, tags, sortBy, sortOrder, includeHidden; fields id, name, total, hasMore
rg -n "skills list --output json|skills read "
```

1.15 logs a one-time notice for each draft part a client uses, and a warning for each skill name 2.0 refuses.

**Change:** list skills with `skills/list` and its `cursor`, and read each entry's `frontmatter` and `uri`; fetch one
with `skills/get`, or read the `SKILL.md` at its `uri` and its other files at the URIs its `resources` list; watch
`notifications/resources/list_changed`; treat `-32602` on a `skill://` read as "unknown or not yours". Name every skill
in lowercase kebab-case, at most 64 characters, with a description of 1 to 1024 characters.

```ts
// 1.x
await client.readResource({ uri: 'skill://index.json' });
// 2.0
const page = await client.request({ method: 'skills/list', params: { cursor } });
await client.readResource({ uri: page.skills[0].uri });
```

**Verify:** `skills/list` lists every skill of the baseline, a `skill://` read of an unknown skill answers `-32602`, and
the startup log refuses no skill.

#### BC2-043: servingMode 'hybrid' is removed

**Package:** `@frontmcp/sdk` | **Severity:** medium | **Automatic fix:** `serving-mode-hybrid` | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-043-servingmode-hybrid-is-removed)

**Applies when:** a tool, `@App` or `@FrontMcp` sets `servingMode: 'hybrid'`, or a test or client reads
`_meta['ui/component']` or expects `hasToolUI()` to be false for a widget served from its resource:
`rg -n "servingMode|ui/component|hasToolUI\("`.

**Change:** `frontmcp upgrade` (`serving-mode-hybrid`) rewrites `'hybrid'` to `'static'` in TypeScript and JavaScript.
Change it by hand in JSON and YAML. Drop reads of `ui/component`, `ui/type` and `ui/mimeType` for these tools. Where a
test meant "no page in the result", assert `expect(result).toNotHaveMetaKey('ui/html')`.

```ts
// 2.0
@Tool({ name: 'queue', ui: { template: Queue, servingMode: 'static' } })
```

**Verify:** `rg -n "servingMode:\s*['\"]hybrid"` finds nothing, the startup log has no warning naming BC2-043, and
`tools/list` gives each UI tool `_meta.ui.resourceUri`.

#### BC2-052: Vercel KV storage is removed

**Package:** `@frontmcp/utils` | **Severity:** medium | **Automatic fix:** `vercel-kv-to-upstash` | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-052-vercel-kv-storage-is-removed)

**Applies when:** the project uses Vercel KV: `rg -n -uu -g '!node_modules' "vercel-kv|vercelKv|@vercel/kv|VercelKv|KV_REST_API"`.

**Change:** `frontmcp upgrade` (`vercel-kv-to-upstash`) rewrites literal configs to Upstash and adds `@upstash/redis`
beside `@vercel/kv`. Change what it listed by hand, remove `@vercel/kv` and the removed names (`VercelKvStorageAdapter`,
`createVercelKvClient`, `VercelKvSessionStore`, `CacheVercelKvProvider`, `RememberVercelKvProvider`, ...). Upstash
reads `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`: pass a migrated store's `KV_REST_API_URL` and
`KV_REST_API_TOKEN` as `url` and `token`, or set them under the Upstash names. A production server that relied on
auto-detection from `KV_REST_API_*` alone sets `type: 'upstash'` explicitly.

```ts
// 2.0
@FrontMcp({ redis: { provider: 'upstash', url: process.env['KV_REST_API_URL'], token: process.env['KV_REST_API_TOKEN'] } })
RememberPlugin.init({ type: 'upstash' }) // UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN
await createStorage({ type: 'upstash', upstash: { url: process.env['KV_REST_API_URL'], token: process.env['KV_REST_API_TOKEN'] } })
```

**Verify:** the search above finds only the variables you pass on purpose, the server starts without an error naming
BC2-052, and sessions stored before the upgrade are read (the keys stay where they were).

#### BC2-053: The pre-1.0 session options and transport.sessionMode are removed

**Package:** `@frontmcp/sdk` | **Severity:** low | **Automatic fix:** `removed-session-options` | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-053-the-pre-10-session-options-and-transportsessionmode-are-removed)

**Applies when:** `@FrontMcp({...})` sets `session` or `transport.sessionMode`, or code imports `SessionOptions`,
`SessionOptionsInput`, `SessionOptionsInterface`, `sessionOptionsSchema` or `SessionModeOption`:
`rg -n 'sessionMode|SessionOptions|sessionOptionsSchema|SessionModeOption|session\s*:\s*\{'`.

**Change:** `frontmcp upgrade` (`removed-session-options`) deletes both from `@FrontMcp({...})`; nothing changes at
runtime. Move a `session.platformDetection` to `transport.platformDetection`; serve without sessions with
`transport.protocol: 'stateless-api'`; drop the removed imports.

**Verify:** the server starts (a leftover key fails with `... is removed (BC2-053)`), and the type-check passes.

#### BC2-054: Error classes nothing throws are removed

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-054-error-classes-nothing-throws-are-removed)

**Applies when:** code imports or checks a removed error class or code:

```bash
rg -n 'InvalidResourceUriError|SessionMissingError|JobRunNotCancellableError|JOB_RUN_NOT_CANCELLABLE|Remote(Disconnect|Authorization|Transport|UnsupportedTransport|CapabilityNotSupported|Configuration)Error'
```

**Change:** drop the import and the check, or check the class FrontMCP throws: `UnauthorizedError` for a missing
session, `InvalidInputError` or `ResourceNotFoundError` for a bad resource URI. Code that threw one of them throws
`ToolError` or its own `PublicMcpError` subclass. Where it checked `JOB_RUN_NOT_CANCELLABLE`, read the run's state.

```ts
// 2.0
if (error instanceof UnauthorizedError) relogin();
```

**Verify:** the search finds nothing, and the type-check passes.

#### BC2-055: The Orchestrated auth option aliases are removed

**Package:** `@frontmcp/auth` | **Severity:** low | **Automatic fix:** `orchestrated-auth-aliases` | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-055-the-orchestrated-auth-option-aliases-are-removed)

**Applies when:** code uses an `Orchestrated*` auth alias: `rg -n 'Orchestrated(Local|Remote|Auth)|orchestrated(Local|Remote)Schema|OrchestratedType'`.

**Change:** `frontmcp upgrade` (`orchestrated-auth-aliases`) renames the imports and their uses. For `OrchestratedType`,
write `'local' | 'remote'`.

```ts
// 2.0
import { localAuthSchema, type LocalAuthOptions } from '@frontmcp/auth';
```

**Verify:** the search finds nothing (`isOrchestratedLocal()` and `isOrchestratedRemote()` stay), and the type-check
passes.

#### BC2-157: auth.reopenEndedSessions is removed

**Package:** `@frontmcp/sdk` | **Severity:** low | **Automatic fix:** `reopen-ended-sessions` | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-157-authreopenendedsessions-is-removed)

**Applies when:** `auth.reopenEndedSessions` is set: `rg -n 'reopenEndedSessions'`.

**Change:** `frontmcp upgrade` (`reopen-ended-sessions`) deletes it from each `@FrontMcp` and `@App` config literal;
delete it by hand elsewhere (a JS or JSON config with it doesn't start). An `initialize` that names an ended session
always gets a new session (BC2-151).

**Verify:** the search finds nothing, and the server starts.

#### BC2-180: ProviderScope.SESSION and ProviderScope.REQUEST are removed

**Package:** `@frontmcp/di` | **Severity:** low | **Automatic fix:** `provider-scope-context` | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-180-providerscopesession-and-providerscoperequest-are-removed)

**Applies when:** code uses `ProviderScope.SESSION` or `ProviderScope.REQUEST`, or a JavaScript provider sets
`scope: 'session'` or `'request'`: `rg -n "ProviderScope\.(SESSION|REQUEST)|scope:\s*['\"](session|request)['\"]"`.
Check that a `scope: 'session'` hit is a provider's and not an `authProvidersVault` provider's, which keeps it.

**Change:** `frontmcp upgrade` (`provider-scope-context`) rewrites `ProviderScope.SESSION` and `.REQUEST` to
`ProviderScope.CONTEXT`; nothing changes at runtime. Change JavaScript string scopes by hand.

```ts
// 2.0: one instance per request context, as before
@Provider({ name: 'cart', scope: ProviderScope.CONTEXT })
```

**Verify:** the search finds no `ProviderScope.SESSION` or `ProviderScope.REQUEST`, and the type-check passes.

#### BC2-181: A tool's hideFromDiscovery is removed

**Package:** `@frontmcp/sdk` | **Severity:** medium | **Automatic fix:** `tool-hide-from-discovery` | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-181-a-tools-hidefromdiscovery-is-removed)

**Applies when:** a tool sets `hideFromDiscovery`: `rg -n 'hideFromDiscovery'`, then keep the hits on `@Tool` and
`tool()`. Skills, jobs, workflows, agents, events and the OpenAPI adapter's `x-frontmcp` keep `hideFromDiscovery`.

**Change:** `frontmcp upgrade` (`tool-hide-from-discovery`) replaces `hideFromDiscovery: true` with
`visibility: 'hidden'` and deletes `false`, in `@Tool({...})` and `tool({...})`. Change the values it listed by hand.

```ts
// 2.0: not listed, still callable by name
@Tool({ name: 'admin_reset', inputSchema: {}, visibility: 'hidden' })
```

**Verify:** the server starts (a JavaScript tool with it fails to load, naming BC2-181), and `tools/list` leaves out
the same tools as the baseline.

#### BC2-182: availableWhen.platform and RuntimeContext.platform are removed

**Package:** `@frontmcp/utils, @frontmcp/sdk` | **Severity:** medium | **Automatic fix:** `availability-platform-os` | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-182-availablewhenplatform-and-runtimecontextplatform-are-removed)

**Applies when:** an `availableWhen` sets `platform` (SKILL.md frontmatter included), or code reads `.platform` off
`getRuntimeContext()` or `this.runtimeContext`: `rg -n 'availableWhen|\.platform\b'`.

**Change:** `frontmcp upgrade` (`availability-platform-os`) renames them in `availableWhen: {...}` literals and on the
runtime context. Merge a `platform` it listed beside an `os`, and rename it by hand in SKILL.md frontmatter.

```ts
// 2.0
@Tool({ name: 'notes', inputSchema: {}, availableWhen: { os: ['darwin'] } })
const onMac = getRuntimeContext().os === 'darwin'; // getRuntimeContext from @frontmcp/utils
```

**Verify:** the server starts (a leftover fails with `availableWhen.platform is removed (BC2-182)`), and `tools/list`
matches the baseline.

#### BC2-183: createRedisClient() is removed

**Package:** `@frontmcp/utils` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-183-createredisclient-is-removed)

**Applies when:** code calls `createRedisClient()` or uses `CreateRedisClientOptions`: `rg -n 'createRedisClient|CreateRedisClientOptions'`.

**Change:** call `createRedisConnection(options).client` (both from `@frontmcp/utils`), with the same options, and use
`CreateRedisConnectionOptions`. Narrow the client to ioredis's `Redis` for commands FrontMCP doesn't type (BC2-167).

```ts
// 2.0
const redis = createRedisConnection({ url: process.env['REDIS_URL'] }).client;
```

**Verify:** the search finds nothing, and the type-check passes.

#### BC2-184: CodeCall's vm.maxSteps and the error fields it never sets are removed

**Package:** `@frontmcp/plugin-codecall` | **Severity:** low | **Automatic fix:** `codecall-max-steps` | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-184-codecalls-vmmaxsteps-and-the-error-fields-it-never-sets-are-removed)

**Applies when:** `CodeCallPlugin.init()` sets `vm.maxSteps`, or code reads `error.stack`, `error.toolInput` or
`error.details` from a `codecall.execute` result: `rg -n 'maxSteps|toolInput|error\.details'`.

**Change:** `frontmcp upgrade` (`codecall-max-steps`) renames `vm.maxSteps` to `vm.maxToolCalls` in
`CodeCallPlugin.init({...})`. Drop the reads of the three error fields, which were always undefined.

```ts
// 2.0
CodeCallPlugin.init({ vm: { preset: 'secure', maxToolCalls: 50 } });
```

**Verify:** the server starts (a leftover fails with `vm.maxSteps is removed (BC2-184)`), and the type-check passes.

#### BC2-185: AgentContent, AgentSearch and useApiClient's fetch option are removed

**Package:** `@frontmcp/react` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-185-agentcontent-agentsearch-and-useapiclients-fetch-option-are-removed)

**Applies when:** a React app uses `AgentContent`, `AgentSearch` or `useApiClient()`'s `fetch` option:
`rg -n 'AgentContent|AgentSearch|SearchInputRenderProps|useApiClient\('`.

**Change:** wrap the component an `AgentContent` rendered with `mcpComponent()`; show `AgentSearch` results with
`mcpComponent(null, { name, schema, columns })`; pass `client: createFetchClient(fetch)` (from `@frontmcp/react/api`)
instead of `fetch`.

```tsx
// 2.0
const Weather = mcpComponent(WeatherCard, {
  name: 'show_weather',
  description: 'Show the weather',
  schema: z.object({ city: z.string() }),
});
useApiClient({ baseUrl, operations, client: createFetchClient(authedFetch) });
```

**Verify:** the app compiles, and the model still lists the component tools.

#### BC2-186: The JWKS orchestrator key and the 1.13 authorization record fields are removed

**Package:** `@frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-186-the-jwks-orchestrator-key-and-the-113-authorization-record-fields-are-removed)

**Applies when:** code uses `JwksService`'s orchestrator key or the 1.13 authorization record fields:
`rg -n 'getOrchestratorJwks|getOrchestratorSigningKey|orchestratorAlg|rotateDays|issuedRefreshToken|previousToken'`.

**Change:** publish `getPublicJwks()` instead of `getOrchestratorJwks()`, sign with your own key through `signKey`
instead of `getOrchestratorSigningKey()`, and drop `orchestratorAlg` and `rotateDays`. An `AuthorizationStore` of your
own drops the two fields and records `refreshTokenFamilyId` in `markCodeUsed()`.

```ts
// 2.0
const jwks = await jwksService.getPublicJwks();
```

**Verify:** the search finds nothing, and the type-check passes.

#### BC2-187: The old names of sendToSubscribedSessions() and resetTelemetrySnapshotForTesting() are removed

**Package:** `@frontmcp/sdk, @frontmcp/observability` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-187-the-old-names-of-sendtosubscribedsessions-and-resettelemetrysnapshotfortesting-are-removed)

**Applies when:** code calls `sendToAllCapableSessions()` or `resetMetricSnapshot()`: `rg -n 'sendToAllCapableSessions|resetMetricSnapshot'`.

**Change:** call `sendToSubscribedSessions()` and `resetTelemetrySnapshotForTesting()`, which do the same.

```ts
// 2.0
channelNotifications.sendToSubscribedSessions(content, meta);
resetTelemetrySnapshotForTesting();
```

**Verify:** the search finds nothing, and the type-check passes.

#### BC2-188: parseArgs(), the Nx build executor's adapter and mcpb includeNodeModules are removed

**Package:** `frontmcp, @frontmcp/nx` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-188-parseargs-the-nx-build-executors-adapter-and-mcpb-includenodemodules-are-removed)

**Applies when:** a project.json `@frontmcp/nx:build` target sets `adapter`, an `mcpb` deployment in frontmcp.config
sets `includeNodeModules`, or code imports `parseArgs` from `frontmcp`:
`rg -n '"adapter"\s*:|includeNodeModules|parseArgs'`.

**Change:** rename `adapter` to `target` in project.json, delete `includeNodeModules`, and build a program with
`createProgram()` instead of `parseArgs()`.

```jsonc
// 2.0
{ "executor": "@frontmcp/nx:build", "options": { "target": "vercel" } }
{ "target": "mcpb" }
```

**Verify:** `nx build` and `frontmcp build --target mcpb` pass, with no message naming BC2-188.

#### BC2-189: OpenAIMetaFields, BuildManifestResult.size and TypeFetchResult.content are removed

**Package:** `@frontmcp/uipack` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-189-openaimetafields-buildmanifestresultsize-and-typefetchresultcontent-are-removed)

**Applies when:** code uses `OpenAIMetaFields`, `BuildManifestResult.size` or a type fetch result's `content`:
`rg -n 'OpenAIMetaFields|BuildManifestResult|TypeFetchResult|fetchBatch\('`.

**Change:** use `UIMetaFields`, `htmlSize`, and the result's `files` (each `{ path, url, content }`).

```ts
// 2.0: each file at its own path
const { results } = await fetcher.fetchBatch({ imports });
for (const file of results[0].files)
  monaco.languages.typescript.typescriptDefaults.addExtraLib(file.content, file.path);
```

**Verify:** the type-check passes, and a browser editor resolves the fetched types.

#### BC2-369: A job given as a script is refused

**Package:** `@frontmcp/sdk` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-369-a-job-given-as-a-script-is-refused)

**Applies when:** a client calls `register_job`, `update_job` or `remove_job`, or your code uses a class or type that went
with them:

```bash
rg -n "register_job|update_job|remove_job|UpdateJobTool|RemoveJobTool|JobDynamicRecord|JobKind.DYNAMIC|DynamicJobDirectExecutionError|EnclaveExecutionError" -g '!node_modules'
```

**Change:** declare the job as a class with `@Job`, or let agents run scripts with the CodeCall plugin. Set
`jobs.allowDynamicRegistration` only for `register_workflow` and `update_workflow`:

```ts
// 1.x: answers success, but the job never runs
register_job({ name: 'greet', script: "return { text: 'Hello' };" });
// 2.0
@Job({ name: 'greet', inputSchema: {}, outputSchema: { text: z.string() } })
class GreetJob extends JobContext {
  async execute() {
    return { text: 'Hello' };
  }
}
```

**Verify:** the server starts, `list_jobs` lists the job, and `execute_job` runs it.

#### BC2-372: Session types no longer have a place for provider tokens

**Package:** `@frontmcp/auth` | **Severity:** low | [Full entry](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-372-session-types-no-longer-have-a-place-for-provider-tokens)

**Applies when:** code uses the type or the field:

```bash
rg -n "StatelessSessionJwtPayload|storedSessionSchema|StoredSession\b" -g '!node_modules'
```

**Change:** remove them. In a tool, `this.orchestration.getToken('<provider>')` gives the token of a provider the user
signed in to.

**Verify:** the project compiles.

### Steps without an entry

These are not breaking changes, but an upgraded project meets them.

**The 1.15 `future` flags and opt-ins.** Delete every key under `@FrontMcp({ future })`: 2.0 has no `future` flags. A
JS or JSON config that still sets one logs `future.<flag> is no longer an option ...` naming its entry, and a typo logs
`future.<key> is not a FrontMCP option`. The opt-ins of Phase 1 that became defaults (`missingSessionStatus: 400`,
`keepLegacyRoute: true`, `foreignTokens` and the others) can stay or go; an explicit 1.x value keeps the 1.x behaviour.

**State kept in memory.** A production server now logs once, at startup, each store it keeps in process memory
(sessions, sign-ins, rate-limit counts, tasks and others) and the option that moves it to a shared store. With more than
one instance, set those stores. To keep memory on purpose, set `storage: { memory: 'acknowledged' }`;
`storage: { memory: 'error' }` refuses to start instead (`IN_MEMORY_STATE`).

**Remember values stored before 2.0 (#1846).** 2.0 keeps an owner index beside each Remember value, and `quota`,
retention and erasure work from it; values a 1.x server stored have none. Applies when `RememberPlugin.init()` sets
`quota` or `retention` over a store that already holds values. Add `reindex: true`: the `remember-reindex` duty writes
the missing entries once, safely while the server serves, and later starts read one key. It runs on the `memory`,
`redis` and `upstash` types, on `type: 'storage'` over memory, Redis, Upstash, SQLite, Cloudflare D1 or Durable
Objects, and on custom stores with `setIfAbsent`; elsewhere it logs a warning and writes nothing. Verify: the log shows
`Remember reindex: wrote <n> index entries`.

## Phase 4: Final verification

Run each check, compare it with the Phase 1 baseline, and put the results in the report.

1. **Install from scratch:** `rm -rf node_modules && npm install`. No `ERESOLVE` and no unmet peer warning for a
   FrontMCP package. `npm ls frontmcp @frontmcp/sdk` shows one 2.x version.
2. **Every package moved:** `npx frontmcp@2 upgrade --to 2 --dry-run` says that every FrontMCP package is already at
   the version and there is nothing to upgrade.
3. **Type-check:** passes, as in the baseline.
4. **Tests:** the same tests pass as in the baseline; each test you changed names its entry in the report.
5. **Build:** `npm run build` (or `npx frontmcp build --target <your target>`) succeeds.
6. **Publishing checks:** `npx frontmcp check` prints the same numbers of tools, resources and prompts as the baseline
   (or a difference an entry explains), and no finding the baseline didn't have.
7. **Start the server** as the project does, once in development and once with `NODE_ENV=production` and the
   production environment (it refuses to start on `AUTH_MODE_REQUIRED`, `VAULT_SECRET_REQUIRED`,
   `SERVER_ADDRESS_REQUIRED`, `GUARD_STORAGE_UNKNOWN_KEYS`, `EVENT_PUBLISH_ENDPOINT`, `METRICS_AUTH_REQUIRED`,
   `MISSING_PACKAGE` or an `is removed (BC2-...)` error until its entry is done). Search the startup log for what is
   left:

   ```bash
   rg -n 'BC2-|is no longer an option|is not a FrontMCP option|HttpHostFeatureError|MissingPackageError' server.log
   ```

8. **What clients see:** list tools, resources, templates and prompts again with the same commands as the baseline, and
   compare. Each difference must come from an entry: names with `.` instead of `:` (BC2-045, BC2-056), ESM app
   prefixes (BC2-044), hidden tools (BC2-181), resources anonymous callers no longer see (BC2-155).

   ```bash
   npx @modelcontextprotocol/inspector --cli http://localhost:3000/ --transport http --method tools/list > after-tools.json
   diff <(jq '[.tools[].name] | sort' baseline-tools.json) <(jq '[.tools[].name] | sort' after-tools.json)
   ```

9. **Removed names are gone:**

   ```bash
   rg -n "servingMode:\s*['\"]hybrid|vercel-kv|ProviderScope\.(SESSION|REQUEST)|reopenEndedSessions|createRedisClient|sendToAllCapableSessions|resetMetricSnapshot|getOrchestratorJwks|OpenAIMetaFields|includeNodeModules|Orchestrated(Local|Remote|Auth)"
   ```

   finds nothing (`hideFromDiscovery` and `maxSteps` may stay where their entries say they stay).

10. **Report** as "For coding agents" describes, then commit.

## After you upgrade

Optional 2.0 features, none of which an upgrade needs. Turn them on in their own change, once 2.0 runs.

- **Messages the model reads:** `this.fail('message')` and `ToolError` reach the client in production too, where a
  plain `Error` is masked (BC2-029).
- **Schemas from any library:** a tool's, job's or agent's `inputSchema` and `outputSchema`, a workflow's `inputSchema`,
  a prompt's `argsSchema`, a resource template's `paramsSchema` and `this.elicit()` take Zod, any Standard Schema
  (Valibot, ArkType, Effect Schema), a TypeBox schema or a plain JSON Schema object.
- **Files:** the MCP files extension (`@FrontMcp({ files })`, `fileInput()` arguments, `this.files` in a tool).
- **Idempotent tools:** `@Tool({ idempotent: { ttl } })` replays a call's result for a repeated idempotency key instead
  of running the tool twice.
- **File-based registration:** `discover` in frontmcp.config and `frontmcp discover` register the tools, resources and
  prompts found in their folders.
- **Agent grants:** `auth.assertionGrants` (local and remote mode) redeems JWT authorization grants at `/oauth/token`,
  one entry per issuer and grant profile; `profile: 'id-jag'` takes enterprise identity assertions (ID-JAG, SEP-990).
  Its token names a user of that provider; with `subjects: 'server'` on the entry it names your server's own user.
  It needs a pinned issuer (`FRONTMCP_PUBLIC_URL` or `local.issuer`) or `allowedHosts`.
- **Credentials:** several accounts per provider (`connections: true`, BC2-075), upstream revocation (`onRevoke`,
  `strictRevoke`, BC2-074), connect confirmation codes (`authProvidersVault.confirmationCode`,
  `auth.connect.confirmationCode`, BC2-228), and DPoP
  (`auth.dpop`, BC2-080).
- **Outbound requests:** `fetch.egress.strict` refuses requests whose connection can't be pinned to the checked
  addresses (behind a proxy, on a runtime without DNS) (BC2-028).
- **Development:** `frontmcp dev --tunnel` serves the dev server on a public HTTPS URL; `frontmcp check` runs the
  publishing checks in CI.

**Help.** Each entry links to its full text in
[`BREAKING_CHANGES.v2.md`](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md). Report a gap in
this guide, or a change it misses, at
[github.com/agentfront/frontmcp/issues](https://github.com/agentfront/frontmcp/issues). To go back, revert the upgrade
branch: the 1.x lockfile and build come back with it. Connect links made by one version fail on the other (BC2-070), and
credentials stored under an empty pepper are not read by 2.0 (BC2-152).

## What each error answers in 2.0

The reference for BC2-029 to BC2-037, BC2-110 and BC2-120. A tool error is an `isError: true` result whose
`_meta.code` names it; every other error is a JSON-RPC error whose `data.code` names it (a schema refusal on a
2025-era session has no `data`). `_meta` and `data` carry the same fields: `code`, `errorId`, `timestamp`, `remedy`
when set, the error's own public fields, and `stack` outside production only.

| Case                                                                                                                                                | 1.x                                                                                                              | 2.0                                                                                                                                                                                            | Entry   |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| A tool's `this.fail(new Error())`                                                                                                                   | `_meta.code: SERVER_ERROR`                                                                                       | `TOOL_EXECUTION_ERROR`, as when thrown (masked in production either way)                                                                                                                       | BC2-029 |
| A resource's or prompt's `this.fail(new Error())`                                                                                                   | `-32603`, `data.code: SERVER_ERROR`                                                                              | `-32603`, `RESOURCE_READ_ERROR` / `PROMPT_EXECUTION_FAILED`                                                                                                                                    | BC2-029 |
| `this.fail('message')`, `ToolError`                                                                                                                 | (new)                                                                                                            | the message as it is; `TOOL_ERROR` (or `RESOURCE_ERROR`, `PROMPT_ERROR`, or the `code` given)                                                                                                  | BC2-029 |
| A guard error thrown in a tool                                                                                                                      | `TOOL_EXECUTION_ERROR`                                                                                           | its own code (`CONCURRENCY_LIMIT`, `EXECUTION_TIMEOUT`, ...)                                                                                                                                   | BC2-029 |
| A 429, 408, 409 or 503 error outside `tools/call`                                                                                                   | `-32602`                                                                                                         | `-32603`, with `data.code` (`data.retryAfterMs` for a rate limit)                                                                                                                              | BC2-029 |
| `RemoteResourceNotFoundError` on a 2025-era session                                                                                                 | `-32602`                                                                                                         | `-32002`, as `ResourceNotFoundError`                                                                                                                                                           | BC2-029 |
| `data.status` (`FEATURE_OFF`, `LAZY_APP_LOAD_FAILED`, `STALE_TOOL_LIST`)                                                                            | present                                                                                                          | removed; `data.timestamp` added                                                                                                                                                                | BC2-029 |
| A 2026-07-28 error with its own JSON-RPC shape                                                                                                      | no `data.code` / `data.errorId`                                                                                  | `data.code`, `data.errorId`                                                                                                                                                                    | BC2-029 |
| An error in a list method or `completion/complete` on a 2025-era session                                                                            | `-32603` with the error's own message, no `data`, also in production                                             | the class's code (`-32602` invalid cursor), masked in production, `data.code`; a refused completion is empty                                                                                   | BC2-029 |
| A request a method's schema refuses with at least one issue                                                                                         | `-32603` with the raw validation issues                                                                          | `-32602` `Invalid params: <path>: <problem>`, with `data.code: INVALID_REQUEST_PARAMS`, `data.errorId` and `data.issues` on 2026-07-28 (no `data` on a 2025-era session; `tools/call`: below)  | BC2-029 |
| `MissingClientCapabilityError` inside a task                                                                                                        | stored as `-32602`                                                                                               | stored as `-32021`                                                                                                                                                                             | BC2-029 |
| `tools/call` of an unknown tool, or one hidden from the caller (`internal`, `availableWhen`, skills-only, `authorities`)                            | `isError` result, `TOOL_NOT_FOUND` (`ENTRY_UNAVAILABLE` for `availableWhen`)                                     | JSON-RPC `-32602`, `data.code: TOOL_NOT_FOUND`, before any hook runs                                                                                                                           | BC2-030 |
| A malformed `tools/call`                                                                                                                            | `-32602`, no `data`                                                                                              | 2026-07-28: `-32602` with `data.code: INVALID_REQUEST_PARAMS`; 2025-era session: unchanged, the MCP SDK's `-32602` `Invalid tools/call request: ...`, no `data`                                | BC2-030 |
| A name the session's older list never showed                                                                                                        | `STALE_TOOL_LIST`                                                                                                | `-32602`, `TOOL_NOT_FOUND` where the process knows the session's list (a gone tool it showed stays `STALE_TOOL_LIST`; with no list here, any name from an unknown hash does too)               | BC2-030 |
| A `taskSupport: 'required'` tool without the tasks extension (2026-07-28)                                                                           | `-32602`, HTTP 200                                                                                               | `-32021`, HTTP 400, `data.requiredCapabilities`                                                                                                                                                | BC2-030 |
| A task over `tasks.maxConcurrentPerSession`                                                                                                         | `CONCURRENCY_LIMIT`                                                                                              | `TASK_CONCURRENCY_LIMIT`, with `maxConcurrent`                                                                                                                                                 | BC2-037 |
| `ToolCredentialsRequiredError`, client without URL-mode elicitation                                                                                 | thrown: `-32001`, link in `data.authUrl` / `data.auth_url`; failed: `isError` without the link                   | `isError`, text `Connect github to use deploy_app: <authUrl>`, `_meta.code: TOOL_CREDENTIALS_REQUIRED`, `tool`, `providers`, `authUrl` (or `signInRequired`)                                   | BC2-031 |
| `ToolCredentialsRequiredError`, 2025-11-25 client with URL-mode elicitation to a server with `elicitation.enabled`                                  | in-band `elicitation/create`, then `-32001`                                                                      | `-32042` with `data.elicitations` (`mode: 'url'`, `elicitationId`, `url`, `message`); the client retries                                                                                       | BC2-031 |
| `ToolCredentialsRequiredError` or `AuthorizationRequiredError`, 2026-07-28 request with URL-mode elicitation to a server with `elicitation.enabled` | `input_required` (credentials only); `-32001` on an answered retry                                               | `input_required` with `connect-<provider>` / `authorize-<app>` in `tools/call`, `resources/read` and `prompts/get` (`-32003` in any other method); an answered retry gets the `isError` result | BC2-031 |
| `AuthorizationRequiredError`, client without URL-mode elicitation                                                                                   | `isError`, `_meta.auth_url`, `authorization_required`, `required_scopes`, `session_mode`, `supports_incremental` | `isError`, text `Authorize slack to use send_message: <authUrl>`, `_meta.code: AUTHORIZATION_REQUIRED`, `app`, `tool`, `authUrl`, `requiredScopes`, `signInRequired`                           | BC2-031 |
| Either, in `resources/read` or `prompts/get` without URL-mode elicitation                                                                           | `-32001` / `-32003`                                                                                              | `-32003` with the same `data`                                                                                                                                                                  | BC2-031 |
| Either, inside a task                                                                                                                               | stored as `-32001` / `isError`                                                                                   | stored as the `isError` result                                                                                                                                                                 | BC2-031 |
| A tool's uncaught `this.callTool()` failure                                                                                                         | the called tool's error as the caller's own (`INVALID_INPUT`, ...)                                               | `CALLED_TOOL_FAILED` naming the tool and why (masked if internal), `innerCode`, `innerTool`                                                                                                    | BC2-033 |
| A `catch` around `this.callTool()`                                                                                                                  | `FlowControl` (`originalError`) after `this.fail()`, else the error                                              | `CalledToolError` (`cause`, `innerCode`, `innerTool`); client signals pass unwrapped                                                                                                           | BC2-033 |
| A CodeCall script's call needing credentials or client input                                                                                        | a `tool_error` the script could catch                                                                            | the signal, answered to the client; the run is kept paused there, and the client's retry continues it                                                                                          | BC2-033 |
| A request without a session id (not `initialize`)                                                                                                   | HTTP 200, `-32600`, no `data.code`                                                                               | HTTP 400, `-32600`, `SESSION_NOT_INITIALIZED` (`missingSessionStatus: 200` keeps 200)                                                                                                          | BC2-020 |
| `throttle.global` exceeded                                                                                                                          | HTTP 429, `-32029`, no `data`                                                                                    | HTTP 429 + `Retry-After`, `-32603`, `RATE_LIMIT_EXCEEDED`, `data.retryAfterMs`                                                                                                                 | BC2-032 |
| A session the server does not hold                                                                                                                  | HTTP 404, `-32001` (or `-32000`)                                                                                 | HTTP 404, `-32600`, `SESSION_NOT_FOUND`                                                                                                                                                        | BC2-032 |
| An IP `throttle.ipFilter` rejects (MCP endpoint)                                                                                                    | HTTP 403, `-32001`                                                                                               | HTTP 403, `-32003`, `IP_REJECTED`                                                                                                                                                              | BC2-032 |
| A `DELETE` of an ended or another caller's session                                                                                                  | HTTP 404, `text/plain` `Session not found`                                                                       | HTTP 404, JSON-RPC `-32600`, `SESSION_NOT_FOUND`                                                                                                                                               | BC2-034 |
| A `PublicMcpError` thrown out of the MCP request                                                                                                    | its status, `{ "error": message }`                                                                               | its status, JSON-RPC error with the class's code and `data.code`                                                                                                                               | BC2-034 |
| Any other error out of the MCP request                                                                                                              | HTTP 500, `text/plain` `Internal Server Error`                                                                   | HTTP 500, `-32603`, `SERVER_ERROR`, masked in production                                                                                                                                       | BC2-034 |
| 401 / 403 on the MCP endpoint                                                                                                                       | `{ "error": "Unauthorized" }` / `{ "error": "Forbidden" }`                                                       | `-32001` `UNAUTHORIZED` / `-32003` `INSUFFICIENT_SCOPE`, same `WWW-Authenticate`                                                                                                               | BC2-034 |
| 415, 503 (owner unreachable, unconfirmed `DELETE`) on the MCP endpoint                                                                              | `-32000`, `data.code` only on the unconfirmed `DELETE`                                                           | 415 `-32600` `UNSUPPORTED_MEDIA_TYPE`; 503 `-32603` with `data.code` and `data.retryAfterMs`                                                                                                   | BC2-034 |
| `GET` / `DELETE` under 2026-07-28                                                                                                                   | HTTP 405, `text/plain`                                                                                           | HTTP 405 + `Allow: POST`, `-32600`, `METHOD_NOT_ALLOWED`                                                                                                                                       | BC2-034 |
| An unknown run from `get_job_status` / `get_workflow_status` / `cancel_job`                                                                         | `INVALID_INPUT` / masked `SERVER_ERROR` / `JOB_RUN_NOT_FOUND`                                                    | `JOB_RUN_NOT_FOUND`, with `runId`                                                                                                                                                              | BC2-035 |
| A job or workflow tool imported by hand, on a server whose jobs system is off                                                                       | masked `SERVER_ERROR`                                                                                            | `JOBS_DISABLED`, its message public                                                                                                                                                            | BC2-035 |
| `register_workflow` with a taken name                                                                                                               | masked `SERVER_ERROR`                                                                                            | `JOB_ALREADY_EXISTS`                                                                                                                                                                           | BC2-035 |
| `remove_workflow` of a workflow declared in code                                                                                                    | masked `SERVER_ERROR`                                                                                            | `INVALID_INPUT`                                                                                                                                                                                | BC2-035 |
| An OpenAPI tool's upstream non-2xx answer                                                                                                           | `_meta.errorCode: OPENAPI_ERROR`, `_meta.status`                                                                 | `_meta.code: OPENAPI_UPSTREAM_ERROR`, `_meta.status`; no `errorCode`                                                                                                                           | BC2-036 |
| An OpenAPI tool's refused redirect                                                                                                                  | `_meta.errorCode: OPENAPI_REDIRECT_NOT_FOLLOWED`                                                                 | `_meta.code: OPENAPI_REDIRECT_NOT_FOLLOWED`, `_meta.status`                                                                                                                                    | BC2-036 |
| An OpenAPI argument of the wrong shape                                                                                                              | masked `TOOL_EXECUTION_ERROR`                                                                                    | `INVALID_INPUT`, its message public, never the value                                                                                                                                           | BC2-036 |
| `ApprovalRequiredError` (the approval plugin refuses a call)                                                                                        | `_meta.code: APPROVAL_REQUIRED` only; `-32600` outside `tools/call`                                              | `_meta.approval: { tool, state, options? }`; `-32003` outside `tools/call`                                                                                                                     | BC2-029 |
| CodeCall's `SelfReferenceError`, `ToolAccessDeniedError`, `ToolNotFoundError`                                                                       | masked `TOOL_EXECUTION_ERROR`                                                                                    | `SELF_REFERENCE`, `ACCESS_DENIED`, `TOOL_NOT_FOUND`                                                                                                                                            | BC2-029 |
| `codecall.resume`, `codecall.cancel` or a client's retry of a run `codecall.cancel` ended                                                           | `RUN_NOT_PAUSED` (409)                                                                                           | `RUN_CANCELLED` (410)                                                                                                                                                                          | BC2-120 |
