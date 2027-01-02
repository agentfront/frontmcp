# @frontmcp/plugin-feature-flags

Turns the tools, resources, resource templates, prompts, skills and agents of a [FrontMCP](https://frontmcp.dev) server
on and off with feature flags. Give an entry `featureFlag: 'bulk-export'`, and while that flag is off for the caller,
the entry is left out of every list and refused when called, so you can ship a capability to some users before
everyone. Flags come from fixed values, LaunchDarkly, Split, Unleash or your own adapter, and are evaluated for each
caller. Inside your code, `this.featureFlags` reads a flag.

[![npm](https://img.shields.io/npm/v/@frontmcp/plugin-feature-flags.svg)](https://www.npmjs.com/package/@frontmcp/plugin-feature-flags) [![License](https://img.shields.io/npm/l/@frontmcp/plugin-feature-flags.svg)](https://github.com/agentfront/frontmcp/blob/main/LICENSE)

## Install

```bash
npm install @frontmcp/plugin-feature-flags
```

The plugin runs inside a FrontMCP server, so your app needs `@frontmcp/sdk`, at the same version as this package, and
Node.js 24 or later.

The flag services' SDKs are optional peer dependencies. Install the one for the adapter you use:

| `adapter`        | Install                                 |
| ---------------- | --------------------------------------- |
| `'launchdarkly'` | `@launchdarkly/node-server-sdk` (9, 10) |
| `'splitio'`      | `@splitsoftware/splitio` (10, 11)       |
| `'unleash'`      | `unleash-client` (5, 6)                 |

Without it, the server fails to start with an error such as
`LaunchDarkly SDK not found. Install it: npm install @launchdarkly/node-server-sdk`. The `'static'` and `'custom'`
adapters need nothing else.

## Usage

Register the plugin with `FeatureFlagPlugin.init()`, then gate entries with `featureFlag`:

```ts
import { FeatureFlagPlugin } from '@frontmcp/plugin-feature-flags';
import { App, FrontMcp, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'bulk_export',
  description: 'Export every ticket as CSV',
  inputSchema: {},
  featureFlag: 'bulk-export',
})
class BulkExportTool extends ToolContext {
  async execute() {
    return { csv: 'id,title\nT-1,Cannot log in' };
  }
}

@Tool({ name: 'search_tickets', description: 'Search support tickets', inputSchema: { query: z.string() } })
class SearchTicketsTool extends ToolContext {
  async execute({ query }: { query: string }) {
    const ranking = (await this.featureFlags.isEnabled('semantic-search', false)) ? 'semantic' : 'keyword';
    return { query, ranking, tickets: ['T-1'] };
  }
}

@App({ id: 'help-desk', name: 'Help Desk', tools: [SearchTicketsTool, BulkExportTool] })
class HelpDeskApp {}

@FrontMcp({
  info: { name: 'help-desk', version: '1.0.0' },
  apps: [HelpDeskApp],
  plugins: [
    FeatureFlagPlugin.init({
      adapter: 'static',
      flags: { 'bulk-export': false, 'semantic-search': true },
    }),
  ],
})
export default class Server {}
```

[`examples/basic`](https://github.com/agentfront/frontmcp/tree/main/plugins/plugin-feature-flags/examples/basic) is a
small server you can run, with flags that differ by caller and a test.

Here `bulk_export` is left out of `tools/list`, and a call to it is refused with
`Tool "bulk_export" is disabled by feature flag "bulk-export"` and the code `FEATURE_FLAG_DISABLED`.

Registered on `@FrontMcp`, the plugin gates every app's entries. Registered on an `@App`, it gates that app's entries,
and those of any app without a feature-flag plugin of its own. If an entry declares `featureFlag` and no feature-flag
plugin reaches it, the server doesn't start. Jobs and workflows have no flag: a server where one declares `featureFlag`
doesn't start either.

## The `featureFlag` option

The plugin adds `featureFlag` to `@Tool`, `@Resource`, `@ResourceTemplate`, `@Prompt`, `@Skill` and `@Agent`:

| Form                    | Meaning                                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `'key'`                 | Gated by the flag `key`. When the adapter has no answer for it, the entry is off, unless the plugin's `gateDefaultValue` is `true`.            |
| `{ key, defaultValue }` | The same, except that `defaultValue` decides when the adapter has no answer for the flag, or throws. A flag the adapter reports off stays off. |

## Options

`adapter` picks where flags come from, and which other option it needs:

| `adapter`        | Also required                                          | Flags come from      |
| ---------------- | ------------------------------------------------------ | -------------------- |
| `'static'`       | `flags: Record<string, boolean \| FeatureFlagVariant>` | The values you give. |
| `'launchdarkly'` | `config: { sdkKey }`                                   | LaunchDarkly.        |
| `'splitio'`      | `config: { apiKey }`                                   | Split.               |
| `'unleash'`      | `config: { url, appName, apiKey? }`                    | Unleash.             |
| `'custom'`       | `adapterInstance: FeatureFlagAdapter`                  | Your adapter.        |

Every adapter also takes:

| Option               | Type                                                | Default            | Description                                                                                                                                                                                                                                                                                                                                |
| -------------------- | --------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `defaultValue`       | `boolean`                                           | `false`            | What `this.featureFlags.isEnabled()` returns, when the call passes no default, for an unknown flag or an error.                                                                                                                                                                                                                            |
| `gateDefaultValue`   | `boolean`                                           | `false`            | What lists and gates answer for an unknown flag, or an adapter error, when the entry's `featureFlag` has no `defaultValue`. `true` fails open.                                                                                                                                                                                             |
| `cacheStrategy`      | `'session' \| 'request' \| 'none'`                  | `'none'`           | Caches `this.featureFlags.isEnabled()` results: `'session'` for the requests of a session (a caller without one, for the request), `'request'` for the request. Lists and gates never cache.                                                                                                                                               |
| `cacheTtlMs`         | `number`                                            | `30000`            | How long a cached result lasts, in milliseconds.                                                                                                                                                                                                                                                                                           |
| `userIdResolver`     | `(ctx: FrontMcpContext) => string \| undefined`     | the signed-in user | The `userId` adapters evaluate flags for: the subject, and for a user whose token comes from another issuer than the server's own `issuer-principal:<encoded issuer>:<subject>` (BC2-240). A user a host names in process has the subject the host gives: `extra.userId`, else `extra.sub`, else `user.sub`. An anonymous caller has none. |
| `attributesResolver` | `(ctx: FrontMcpContext) => Record<string, unknown>` | `{}`               | Targeting attributes, such as a tenant or a plan.                                                                                                                                                                                                                                                                                          |

`FeatureFlagPlugin.init()` without a supported `adapter` throws a `FeatureFlagConfigurationError`.

```ts
FeatureFlagPlugin.init({
  adapter: 'launchdarkly',
  config: { sdkKey: process.env.LAUNCHDARKLY_SDK_KEY! },
  attributesResolver: (ctx) => ({ plan: ctx.authInfo?.extra?.['plan'] }),
});
```

### Your own adapter

Pass any object that implements `FeatureFlagAdapter` as `adapterInstance`. Here `flagService` stands for your flag
service's client:

```ts
import { FeatureFlagPlugin, type FeatureFlagAdapter } from '@frontmcp/plugin-feature-flags';

const flagAdapter: FeatureFlagAdapter = {
  async isEnabled(flagKey, context) {
    return (await flagService.isOn(flagKey, context.userId)) === true;
  },
  async getVariant(flagKey, context) {
    const enabled = (await flagService.isOn(flagKey, context.userId)) === true;
    return { name: enabled ? 'on' : 'off', value: enabled, enabled };
  },
  async evaluateFlags(flagKeys, context) {
    const results = new Map<string, boolean>();
    for (const flagKey of flagKeys) {
      const answer = await flagService.isOn(flagKey, context.userId);
      if (answer !== undefined) results.set(flagKey, answer);
    }
    return results;
  },
};

FeatureFlagPlugin.init({ adapter: 'custom', adapterInstance: flagAdapter });
```

- `evaluateFlags()` is what lists, gates and `this.featureFlags.isEnabled()` call. Leave out a key you know nothing
  about, so the caller's `defaultValue` applies; answer `false` for a flag that's off.
- `getVariant()` serves `this.featureFlags.getVariant()`. `isEnabled()` is required, though the plugin doesn't call it.
- The optional `initialize()` runs when the server starts, and `destroy()` when it's disposed.
- The optional `subscribe(listener)` calls `listener` when flags may have changed and returns the function that stops
  it. With it, a flag flip sends connected clients `list_changed` for the lists your flags gate. The Split.io,
  LaunchDarkly and Unleash adapters implement it.

The built-in adapters are exported too: `StaticFeatureFlagAdapter`, `LaunchDarklyFeatureFlagAdapter`,
`SplitioFeatureFlagAdapter` and `UnleashFeatureFlagAdapter`.

### A flag as `enabled`

`featureFlagSource(adapter, ref)` is a flag as an SDK `EnabledSource`, for `enabled` on a tool, resource, template
or prompt. Give the plugin the same adapter. The SDK then filters the lists, refuses the entry with `FEATURE_OFF`
and the remedy `Turn on the feature flag "beta".`, and sends `list_changed` when the adapter reports a change. The
sources of one adapter share one listener on its SDK client:

```ts
import { FeatureFlagPlugin, featureFlagSource, UnleashFeatureFlagAdapter } from '@frontmcp/plugin-feature-flags';

const flags = new UnleashFeatureFlagAdapter({ url: 'https://unleash.example.com/api', appName: 'my-mcp-server' });

@Tool({ name: 'beta_report', inputSchema: {}, enabled: featureFlagSource(flags, 'beta-reports') })
class BetaReportTool extends ToolContext {}

FeatureFlagPlugin.init({ adapter: 'custom', adapterInstance: flags });
```

To map many entries to flags in one place, return the sources from the server's `enabled` instead of setting `enabled`
on each entry: `@FrontMcp({ enabled: (entry) => (entry.name.startsWith('beta_') ? featureFlagSource(flags, 'beta') : undefined) })`.
Create each source once and return the same one for every entry of a flag.

## Several callers

Each list, gate and `this.featureFlags` call asks the adapter for the caller of the request, so two callers can get two
answers for one flag. The adapter gets:

| The caller                   | `userId`                                   | `sessionId`      |
| ---------------------------- | ------------------------------------------ | ---------------- |
| Signed in                    | the user, or what `userIdResolver` returns | its hash, if any |
| Anonymous, in a session      | none                                       | its hash         |
| Anonymous, without a session | none                                       | none             |

The `userId` does not say the caller's tenant (`auth.tenant`). An identity provider with several tenants may give one
subject to a person in each, and a flag that targets it then targets both: give the tenant with `attributesResolver` and
target that too, or name it in `userIdResolver`.

The `sessionId` is a keyed hash of the session's id, the same for every request of the session. `MCP_SESSION_SECRET` is
what its key comes from: instances that share it give a session the same hash, so a percentage rollout gives it one
answer. Without it each process makes its own key at each start, so callers without a user change buckets then. `featureFlagSessionId(id)` gives the hash of an id, to target one
session.

A session id counts only when the server checked it, so a client can't pick the session a rollout targets. LaunchDarkly
and Split target the user, else the session, else the key `anonymous`, which all callers without either share. When
`userIdResolver` or `attributesResolver` throws, lists and gates ask for nobody in particular.

By default the plugin keeps no answers. With `cacheStrategy: 'session'` it keeps those of
`this.featureFlags.isEnabled()` in the process, for each session apart, and with `'request'` only until the request
ends.

## `this.featureFlags`

`this.featureFlags` is available in tools, resources and prompts, and evaluates flags for the current caller:

| Method                              | Returns                         | Description                                                                                                  |
| ----------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `isEnabled(flagKey, defaultValue?)` | `Promise<boolean>`              | The flag's value. For an unknown flag, or an adapter error: `defaultValue`, else the plugin's, else `false`. |
| `getVariant(flagKey)`               | `Promise<FeatureFlagVariant>`   | The flag's variant, `{ name, value, enabled }`. Adapter errors are thrown.                                   |
| `evaluateFlags(flagKeys)`           | `Promise<Map<string, boolean>>` | Several flags in one adapter call. Adapter errors are thrown.                                                |
| `resolveRef(ref)`                   | `Promise<boolean>`              | The value of a `featureFlag` ref: a key, or `{ key, defaultValue }`.                                         |

`this.get(FeatureFlagAccessorToken)` returns the same accessor, and `this.tryGet(FeatureFlagAccessorToken)` returns it
or `undefined` where the plugin isn't installed.

## When the flag service fails

| Where                             | What happens when the adapter throws                                                                                                     |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| A list, such as `tools/list`      | The ref's `defaultValue`, else the plugin's `gateDefaultValue`, else `false`, with a warning in the log. The rest of the list is served. |
| A gate, such as `tools/call`      | The ref's `defaultValue`, else the plugin's `gateDefaultValue`, else `false`.                                                            |
| `this.featureFlags.isEnabled()`   | The call's `defaultValue`, else the plugin's `defaultValue`, else `false`.                                                               |
| `getVariant()`, `evaluateFlags()` | The error is thrown to your code.                                                                                                        |

Up to 1.11.2 a list failed with the adapter's error (`-32603`), and no default applied.

## Security

- **A gate checks the call, not only the list.** An entry whose flag is off is refused in `tools/call`,
  `resources/read`, `resources/subscribe`, `prompts/get` and `completion/complete`, and a skill isn't found, also for a
  client that knows the name from before. The server asks again before each update of a resource, so a subscription
  pauses while the flag is off. The page of a tool with a `ui` isn't found while the tool's flag is off. A page that a
  frame opens from the server's route (`servingMode: 'direct-url'`) has no caller: its flag is evaluated without a user
  id.
- **Gates are closed by default.** Without an answer from the adapter the entry is off. `gateDefaultValue: true`, or
  `defaultValue: true` on an entry, opens it while the flag service is down.
- **A flag is no permission.** Whoever can change your flags can turn an entry on. Decide who may use an entry with
  `authorities`, and use the flag for when it ships.
- **A refusal names the entry and the flag**, so a caller who guesses a name learns that the entry exists. Put nothing
  secret in a flag key.
- **The adapter gets the user id, a hash of the session id and your attributes**, and the SDK of a flag service can send
  them on. Return only the attributes your flags target. Read the service's key from the environment.

## Limits

| Limit                                                  | Default    | Option       |
| ------------------------------------------------------ | ---------- | ------------ |
| How long a cached answer lasts                         | 30 seconds | `cacheTtlMs` |
| Sessions with cached answers, the oldest removed first | 10,000     | None         |

- The plugin sets no timeout. The server waits for the adapter's `initialize()` when it starts, and a request for its
  `evaluateFlags()`.
- LaunchDarkly, Split and Unleash answer `false` for a flag they don't know. With them, a `defaultValue` counts only when
  the adapter throws.
- `getVariant()` and `evaluateFlags()` always ask the adapter. Only `isEnabled()` answers are cached, and errors never
  are.
- The flags of the `'static'` adapter don't change while the server runs. Clients hear of a change from an adapter with
  `subscribe()` only.

## Docs

- [Feature flags plugin reference](https://frontmcp.dev/reference/plugins/feature-flags): every option, each adapter,
  targeting, and troubleshooting.
- [Turning features on and off](https://frontmcp.dev/learn/turning-features-on-and-off): a step-by-step guide.

## Related packages

- [`@frontmcp/sdk`](https://www.npmjs.com/package/@frontmcp/sdk): the FrontMCP framework this plugin runs in.
- [`@frontmcp/plugin-approval`](https://www.npmjs.com/package/@frontmcp/plugin-approval): refuses a tool until an
  approval is recorded for the caller.

## Contributing

Source:
[`plugins/plugin-feature-flags`](https://github.com/agentfront/frontmcp/tree/main/plugins/plugin-feature-flags). Issues
and pull requests are welcome; see [CONTRIBUTING.md](https://github.com/agentfront/frontmcp/blob/main/CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/frontmcp/blob/main/LICENSE).
