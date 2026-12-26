# @frontmcp/plugin-webmcp

Offers the tools of a [FrontMCP](https://frontmcp.dev) server that runs **in the page** to the agents in the user's
browser, through [WebMCP](https://webmachinelearning.github.io/webmcp/) (`document.modelContext`): the browser's own
assistant, an extension, or the developer tools. Use it on a website that creates a FrontMCP server in the page, often
under `@frontmcp/react`. The plugin registers the server's tools, keeps them in step as tools come and go, and runs each
agent's call through the server's own flow.

[![npm](https://img.shields.io/npm/v/@frontmcp/plugin-webmcp.svg)](https://www.npmjs.com/package/@frontmcp/plugin-webmcp) [![License](https://img.shields.io/npm/l/@frontmcp/plugin-webmcp.svg)](https://github.com/agentfront/frontmcp/blob/main/LICENSE)

## Install

```bash
npm install @frontmcp/sdk @frontmcp/plugin-webmcp
```

Use the same version for both packages. The plugin's peer dependency `@frontmcp/lazy-zod` comes with the SDK. The
build-time helper `listWebMcpTools()` runs in Node.js 24 or later.

## Usage

```typescript
import { WebMcpPlugin } from '@frontmcp/plugin-webmcp';
import { create } from '@frontmcp/sdk';

const server = await create({
  info: { name: 'shop', version: '1.0.0' },
  tools: [SearchProducts, AddToCart],
  plugins: [WebMcpPlugin.init({ prefix: 'shop.' })],
});
```

[`examples/basic`](https://github.com/agentfront/frontmcp/tree/main/plugins/plugin-webmcp/examples/basic) is a server
for such a page, with a script that prints its list of tools and a test. Both run without a browser.

Register the plugin with `WebMcpPlugin.init()`, with or without options; `plugins: [WebMcpPlugin]` uses the defaults.
Install it once: it offers every tool the server lists, whichever app it's registered on.

Once the server is ready, every tool it lists on the `'webmcp'` surface is registered with
`document.modelContext.registerTool()`:

- **Kept in sync.** Tools added or removed later, including tools added with `server.registerTool()` and React's
  `useDynamicTool()`, are registered or unregistered as they change.
- **Cleaned up.** Every tool is unregistered when `server.dispose()` runs.

An agent's call runs the server's `tools:call-tool` flow, so hooks, authorities, quota and `availableWhen` apply to it
as they do to any MCP client.

## Options

All optional.

| Option         | Type                                           | Default                            | Description                                                                               |
| -------------- | ---------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------- |
| `prefix`       | `string`                                       | `''`                               | Prepended to every exposed tool name, e.g. `'shop.'`.                                     |
| `include`      | `(tool) => boolean`                            | every tool                         | Decides which listed tools are exposed. Runs after `availableWhen` and authorities.       |
| `exposedTo`    | `string[]`                                     |                                    | Other origins (e.g. an iframe's parent) the tools are offered to.                         |
| `authContext`  | `DirectAuthContext \| () => DirectAuthContext` | an anonymous caller, `anon:webmcp` | Who the server sees calling. A function is called again for every listing and every call. |
| `modelContext` | `ModelContext`                                 | `document.modelContext`            | The context to register with: a polyfill, or a test double.                               |
| `result`       | `'structured' \| 'content' \| 'both'`          | `'structured'`                     | What a call resolves to (see [Results](#how-tools-are-translated)).                       |

## Several callers

A page has one visitor, and the agents in the browser call for that visitor. `authContext` says who that is:

- **Without `authContext`** every call comes from an anonymous caller, so a tool that refuses anonymous callers refuses
  agents too.
- **With `authContext`** agents act as the person using the page, for example
  `authContext: () => ({ user: { sub: userId, roles: ['agent'] } })`. A function is asked again for every call, so an
  agent acts as the user of that moment.

Each caller has a session of its own on the page, told apart by issuer (a `user.iss` that is not the server's own),
tenant (`extra.tenant`) and subject (`extra.userId`, else `extra.sub`, else `user.sub`), and finds it again when
`authContext` names it again. A page that names its user later starts their session then: what it kept before stays with
the page's own. The sessions end with the page: a reload starts new ones.

A caller without a subject is told apart by the `token` and the tenant, so a new token starts a new session: name the
user to keep it. Such a caller is anonymous, as `anon:webmcp:<hash>`. Callers given a `user` without a `sub`, and no
`token` or tenant, count as one.

A `sessionId` you give is used as it is. Give each caller another one: what is kept for a session, approvals and
credentials included, belongs to whoever uses it.

## Choosing which tools agents see

Tools are listed through the `'webmcp'` call surface, so `availableWhen` decides per tool:

```typescript
import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({ name: 'checkout', description: 'Check out the cart', inputSchema: {}, availableWhen: { surface: ['webmcp'] } })
export class Checkout extends ToolContext {
  async execute() {
    return { ordered: true };
  }
}

@Tool({ name: 'admin_reset', description: 'Reset the store', inputSchema: {}, availableWhen: { surface: ['mcp'] } })
export class AdminReset extends ToolContext {
  async execute() {
    return { reset: true };
  }
}
```

`checkout` is offered only to in-browser agents, and `admin_reset` never through WebMCP.

## How tools are translated

- **Names.** Names become WebMCP-valid. Characters outside `[A-Za-z0-9_.-]` become `_` (a name with its app, such as
  `shop.search`, stays as it is), names are cut to 128 characters, and collisions get `_2`, `_3`, …
- **Annotations.** MCP's `readOnlyHint` maps to `readOnlyHint`. An explicit `destructiveHint: true` maps to
  `consequentialHint`, and an explicit `openWorldHint: true` to `untrustedContentHint`.
- **Results.** An agent reads the whole result as text, so by default it gets each result once. With
  `result: 'structured'` (the default) a call resolves to the tool's `structuredContent` alone when its content only
  repeats it: one text block with the same JSON, or the primitive a `{ content }` wrapper holds, as the server writes
  it for clients that don't read structured output. Otherwise it resolves to `{ content }`, plus `structuredContent`
  when there is one, so text that says more and images are kept. `'content'` always resolves to `{ content }`, and
  `'both'` to `{ content, structuredContent }` as an MCP client gets them (the shape up to 1.9.4). `_meta` is never
  included.
- **Errors.** An error result (`isError`) rejects with its text. An error of the server rejects with the public message
  an MCP client gets: a `PublicMcpError` keeps its text, and any other error is a neutral message with an error id. The
  log has the error itself under that id. The agent gets that neutral message in development too. Throw a
  `PublicMcpError`, also from `authContext` or a hook, for text the agent should read; its `remedy` follows as a
  `To fix:` line.

## Registering tools before the server loads

A server in the page is a large bundle, and starting it is one long task. To keep it off page load, compute the tool
list at build time and register it in the page; the server loads on an agent's first call.

`server.ts`, one factory for the build script and the page:

```typescript
import { WebMcpPlugin, type ModelContext } from '@frontmcp/plugin-webmcp';
import { create } from '@frontmcp/sdk';

export function createShopServer({ modelContext }: { modelContext?: ModelContext } = {}) {
  return create({
    info: { name: 'shop', version: '1.0.0' },
    tools: [SearchProducts, AddToCart],
    plugins: [WebMcpPlugin.init({ prefix: 'shop.', modelContext })],
  });
}
```

The build script (Node.js):

```typescript
import { writeFile } from 'node:fs/promises';

import { listWebMcpTools } from '@frontmcp/plugin-webmcp';

import { createShopServer } from './server';

const tools = await listWebMcpTools((modelContext) => createShopServer({ modelContext }));
await writeFile('src/webmcp-tools.json', JSON.stringify(tools));
```

The page entry, a chunk without the SDK:

```typescript
import { registerWebMcpTools, resolveDocumentModelContext } from '@frontmcp/plugin-webmcp/register';

import tools from './webmcp-tools.json';

void registerWebMcpTools(resolveDocumentModelContext(), tools, (modelContext) =>
  import('./server').then(({ createShopServer }) => createShopServer({ modelContext })),
);
```

- `listWebMcpTools(factory)` builds the server with a `modelContext` that records what the plugin registers, returns
  those descriptors (name, title, description, input schema, hints) and disposes the server. The factory must pass the
  `modelContext` it is given to `WebMcpPlugin.init()`.
- `registerWebMcpTools(modelContext, tools, loadServer, { exposedTo? })` registers the list at once. The first call
  loads the server with `loadServer` (once, however many calls arrive together) and runs through the plugin; a failed
  load rejects that call with a neutral message (a server it built is disposed, and the listed tools stay), names the
  reason in the page's console, and the next call tries again. A load that fails with a `PublicMcpError` rejects with its
  text and its `To fix:` line instead.
  Once the server is loaded the plugin registers and unregisters tools as the server's tools change, and `server.dispose()`
  unregisters them. A listed tool the loaded server lacks is unregistered. Without a `modelContext` (no WebMCP) it does
  nothing.
- `@frontmcp/plugin-webmcp/register` does not import `@frontmcp/sdk`; it is a few kilobytes. It exports
  `registerWebMcpTools`, `resolveDocumentModelContext` and `isWebMcpSupported`.

## Browser support

WebMCP is a draft. Chrome and Edge have it behind a flag or an origin trial; for local development, turn on
`chrome://flags/#enable-webmcp-testing`. The plugin follows the draft of 2026-09-30. See
[Browsers](https://frontmcp.dev/reference/plugins/webmcp#browsers) for where `document.modelContext` is available.

Where `document.modelContext` is missing, the plugin does nothing and the server works as before;
`isWebMcpSupported()` tells you up front. To support other browsers, load a polyfill that installs
`document.modelContext` before creating the server, such as
[`@mcp-b/global`](https://www.npmjs.com/package/@mcp-b/global), or pass one as `modelContext`.

## Security

- **The server in the page trusts the page.** The plugin takes `authContext` as it is and checks no token. The visitor
  can read and change everything in the page, so authorities there decide what agents are offered, not what reaches
  your backend: the backend must authorize each request itself. Put no server secret in the page.
- **Any agent in the browser can call a registered tool**, an extension included. The plugin doesn't know which agent
  calls, and asks nobody. A tool with `destructiveHint: true` is marked `consequentialHint`, and whether the user is
  asked is up to the browser. To ask in every browser, ask in the tool or on the page.
- **The same rules as for other clients.** Each call runs the server's flow, so authorities, hooks and rate limits
  apply. `include` only decides what is offered through WebMCP.
- **`exposedTo` offers the tools to other origins.** Name only origins you trust.
- **Text from elsewhere is data.** Mark a tool whose answers hold such text with `openWorldHint: true`, so the browser
  gets `untrustedContentHint`.

## Limits

- **Tools only.** WebMCP has no resources and prompts, so they stay MCP-only.
- **Names** are cut to 128 characters.
- **No limits of its own.** The plugin sets no timeout and no largest answer. The `timeout` and the rate limits of a
  tool apply, and an agent that cancels a call aborts it.
- **A new caller sees the old list until the tools change.** When `authContext` returns another caller, a call already
  runs as the new one, but the registered tools stay until the server's tools change.
- **A draft.** WebMCP changes, and most browsers don't have it, see [Browser support](#browser-support).

## Docs

- [WebMCP plugin reference](https://frontmcp.dev/reference/plugins/webmcp): options, translation, who the server sees
  calling, and troubleshooting.
- [Running in the browser](https://frontmcp.dev/reference/deployment/browser): what a FrontMCP server can do in a web
  page.

## Related packages

- [`@frontmcp/sdk`](https://www.npmjs.com/package/@frontmcp/sdk): the FrontMCP framework, including `create()` for a
  server in the page.
- [`@frontmcp/react`](https://www.npmjs.com/package/@frontmcp/react): React hooks and components for a server in the
  page; tools a component adds with `useDynamicTool()` are offered to agents while it's mounted.

## Contributing

Source: [`plugins/plugin-webmcp`](https://github.com/agentfront/frontmcp/tree/main/plugins/plugin-webmcp). Issues and
pull requests are welcome; see [CONTRIBUTING.md](https://github.com/agentfront/frontmcp/blob/main/CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/frontmcp/blob/main/LICENSE).
