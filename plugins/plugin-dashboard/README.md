# @frontmcp/plugin-dashboard

A FrontMCP add-on that shows a server's apps, tools, resources and prompts in a browser, as a graph. Use it while
you build a server, to see what it serves. It has two parts: `DashboardApp`, which you add to `apps` and which
serves the dashboard, and `DashboardPlugin`, which sets its options. It runs on FrontMCP's Node HTTP server, in
`FrontMcpInstance.createFetchHandler()`, and on a Worker with `createEdgeMcp()`.

[![npm](https://img.shields.io/npm/v/@frontmcp/plugin-dashboard.svg)](https://www.npmjs.com/package/@frontmcp/plugin-dashboard) [![License](https://img.shields.io/npm/l/@frontmcp/plugin-dashboard.svg)](https://github.com/agentfront/frontmcp/blob/main/LICENSE)

## Install

```bash
npm install @frontmcp/plugin-dashboard @frontmcp/sdk
```

Requires Node.js 24 or later. Keep `@frontmcp/sdk` on the same version as this package.

## Usage

Add `DashboardApp` to `apps`, and register `DashboardPlugin.init()` for its options:

```ts
import { DashboardApp, DashboardPlugin } from '@frontmcp/plugin-dashboard';
import { App, FrontMcp } from '@frontmcp/sdk';

@App({ id: 'help-desk', name: 'Help Desk' })
class HelpDeskApp {}

@FrontMcp({
  info: { name: 'help-desk', version: '1.0.0' },
  apps: [HelpDeskApp, DashboardApp],
  plugins: [DashboardPlugin.init({ auth: { enabled: true, token: process.env.DASHBOARD_TOKEN } })],
})
export default class Server {}
```

[`examples/basic`](https://github.com/agentfront/frontmcp/tree/main/plugins/plugin-dashboard/examples/basic) is a small
server you can run, with the token from the environment, and a test.

Then open `/dashboard` on the server's port (`PORT`, else 3000), with the token as `Authorization: Bearer <token>` or
`?token=<token>`. The page then takes the token out of the address bar and sets a cookie
that its own requests send. The cookie ends 12 hours after the page was loaded: open the page with the token again then.

- **`GET /dashboard`** answers with an HTML page that loads React, React Flow and dagre from `esm.sh`, so the browser
  needs internet access.
- **`/dashboard`** is also an MCP endpoint of its own. The page reads its tool `dashboard.graph`, which describes the
  whole server: its apps, tools, resources and prompts. The endpoint's tools aren't listed at the server's main endpoint.
- **`dashboard.list-tools`** and **`dashboard.list-resources`** give a caller of that endpoint what the server's own
  `tools/list`, `resources/list` and `resources/templates/list` give them, every page at once: no hidden entry, and none
  the caller's `authorities`, `publicAccess`, a feature flag or a hook leaves out. An app with an endpoint of its own is
  included when it uses the server's `auth`, and left out when it declares its own. The list tools run the listing and no
  HTTP request, so they also list the tools of an endpoint that an `HttpHook` closes to the caller.
- **`DashboardPlugin.init()` alone serves nothing.** `DashboardApp` serves the dashboard, with the default options
  when there's no plugin.
- **It's off in production.** Unless you set `enabled`, the dashboard is on only when `NODE_ENV` is `development` or
  `test`, or `FRONTMCP_DEV` is `1`, and answers `404` otherwise. To use it in production, set `enabled: true` with `auth`.

## Options

| Option                       | Default                     | Description                                                                                                                                                                                                                                |
| ---------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `enabled`                    | On in development, else off | Serve the dashboard.                                                                                                                                                                                                                       |
| `basePath`                   | `'/dashboard'`              | Where the page is served. The MCP endpoint stays at `/dashboard`.                                                                                                                                                                          |
| `auth.enabled`, `auth.token` | Off                         | Require the token for the page and the MCP endpoint, and answer `401` without it. `enabled` without `token` makes `init()` throw.                                                                                                          |
| `cdn`                        | `esm.sh` URLs               | Where the page loads its libraries from: `entrypoint`, `react`, `reactDom`, `reactDomClient`, `reactJsxRuntime`, `reactRouter`, `xyflow`, `dagre`, `xyflowCss`. `origins` lists further hosts your `entrypoint`, or a library, loads from. |

The dashboard's MCP endpoint applies the server's own authentication first, then the dashboard's `auth`. On a server
with its own authentication, send the dashboard token in the `x-frontmcp-dashboard-token` header.

Dashboard options apply to the whole process: a second `DashboardPlugin.init()` with a different `auth` throws, and
one with other differences replaces the first for every server, with a warning.

## Several callers

The dashboard keeps nothing about a caller. It keeps the server's graph for 5 seconds, and gives the same graph to
everyone it lets in: the name and description of every app, tool, resource and prompt, and with `includeSchemas` the
schemas. That includes hidden entries, and entries the caller may not use. The two list tools differ from caller to
caller, as the server's own listings do.

Who is let in depends on the server and on `auth`:

| Server                    | Without `auth`                    | With `auth`                                     |
| ------------------------- | --------------------------------- | ----------------------------------------------- |
| Public                    | Everyone who can reach the server | Everyone with the token                         |
| With a sign-in of its own | Every signed-in caller            | Every signed-in caller who also sends the token |

The token stands for no user: the dashboard can't tell two of its holders apart. A caller with no identity gets the
graph of a public server, with the token when `auth` is on.

## Security

- **The token protects the page, the MCP endpoint and its tools.** The page takes it as `Authorization: Bearer` or as
  `?token=`, and the MCP endpoint as `Authorization: Bearer` or `x-frontmcp-dashboard-token`. A URL ends up in browser
  history and access logs, so prefer a header.
- **The page's cookie holds a value derived from the token**, not the token. It is `HttpOnly` and `SameSite=Strict`, and
  `Secure` over HTTPS. It works until you change the token.
- **Without `auth`, the server decides alone.** That is meant for your own machine. When you turn the dashboard on
  outside development without `auth`, the server logs a warning at startup.
- **The page runs the scripts that `cdn` names**, by default from `esm.sh`, and doesn't check their content. Point `cdn`
  at copies you host when that matters.
- **The page loads from nowhere else.** Its `Content-Security-Policy` names the hosts of the `cdn` URLs, and of
  `cdn.origins`, for scripts, and its own server for data; no other inline script runs. A UI of your own
  (`cdn.entrypoint`) may load data, styles, images and fonts from its host and from `cdn.origins`. Each `cdn` value is
  an `https:` URL (`http:` for localhost only) with the name of one host, or a path of this server such as
  `/assets/react.js`; the server doesn't start with another one.
- **Left to you:** HTTPS, a long random token that comes from the environment, and who gets it.

## Limits

- One set of options per process, for every server in it.
- The graph can be 5 seconds old. A call of `dashboard.graph` with `refresh: true` reads it again.
- `dashboard.graph` answers with the whole graph at once, without pages. A large server gets a large answer.
- The page needs the browser to reach the `cdn` URLs.
- The page sends the dashboard's cookie, and no credential of the server's own sign-in. On a server with a sign-in, read
  the graph with an MCP client instead.
- The page reads the graph once, with a `tools/call` of MCP 2026-07-28, which the Node server and a Worker both serve
  whatever `transport` says. Reload the page to read it again.
- It shows what the server has, not what it does: no calls, logs or metrics.

## Docs

- [The dashboard](https://frontmcp.dev/reference/plugins#the-dashboard): options, tokens, and the MCP endpoint
- [Plugins and adapters](https://frontmcp.dev/reference/plugins): every official plugin, and where to register it

## Related packages

- [`@frontmcp/sdk`](https://www.npmjs.com/package/@frontmcp/sdk): the framework this add-on extends
- [`@frontmcp/plugins`](https://www.npmjs.com/package/@frontmcp/plugins): a meta-package that re-exports
  `DashboardApp` and `DashboardPlugin` with three other plugins

## Contributing

Source: [`plugins/plugin-dashboard`](https://github.com/agentfront/frontmcp/tree/main/plugins/plugin-dashboard).
Issues and pull requests are welcome; see
[CONTRIBUTING.md](https://github.com/agentfront/frontmcp/blob/main/CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/frontmcp/blob/main/LICENSE).
