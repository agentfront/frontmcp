---
name: ui-widgets
description: '@Tool({ ui }) — template formats, trusted markup (html / escapeStringResults), servingMode, resourceMode, CSP, ignored options, MCP Apps spec.'
---

# Tool UI widgets

The `ui:` field on `@Tool({...})` attaches an HTML widget to the tool's response. Supported hosts (OpenAI Apps SDK, Claude Artifacts, MCP Inspector) render the widget in a sandboxed iframe alongside the JSON output, using the MCP Apps extension ([SEP-1865](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/1865)) and the `ui://widget/{toolName}.html` resource URI scheme.

## Quick recipe

```typescript
import { fileURLToPath } from 'node:url';

const widgetPath = fileURLToPath(new URL('./weather.widget.tsx', import.meta.url));

@Tool({
  name: 'get_weather',
  description: 'Current weather for a city',
  inputSchema,
  outputSchema,
  ui: {
    template: { file: widgetPath },
    widgetDescription: 'Current weather card',
  },
})
class GetWeatherTool extends ToolContext {
  async execute(input: GetWeatherInput): Promise<GetWeatherOutput> {
    /* … */
  }
}
```

That's it. The framework:

- Builds the widget's page at startup and serves it at `ui://widget/get_weather.html`, which `tools/list` names. MCP Apps hosts, ChatGPT and Claude among them, load it from there and hand it the result of each call. A template that needs a call's data (a function, MDX, `hydrate`) is rendered for each call instead: see [Widget resources and per-call renders](#widget-resources-and-per-call-renders).
- Puts React and the widget's packages into the page, so it loads no script from another host.
- Emits `ui.csp` (if set) on the resource's `_meta.ui.csp` with the MCP Apps `connectDomains` / `resourceDomains` keys — Claude actually honors it (it ignores CSP declared on the tool). The snake_case keys sent up to 1.9.2 stay alongside.

## Template formats

| Format                           | Shape                                   | When                                                                                                                                                                                                                                                   |
| -------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **FileSource (recommended)**     | `{ file: widgetPath }`                  | `.tsx` / `.jsx` / `.html` source files. Anchor with `import.meta.url`.                                                                                                                                                                                 |
| **Function**                     | `` (ctx) => ctx.helpers.html`…` ``      | Quick demo / one-liner HTML. Annotate `ctx: TemplateContext<In, Out>` ([why](#typescript-gotcha-ts7006)).                                                                                                                                              |
| **HTML / Markdown / MDX string** | `'<div>…</div>'` or `'# Title\n- item'` | A string with both `<` and `>` is HTML as written; any other string is Markdown, converted on the server. With `mdxComponents` (or `uiType: 'mdx'`) it is MDX, rendered on the server.                                                                 |
| **React component**              | `MyWidget`                              | With `uiType: 'react'`, rendered to static HTML on the server (handlers don't run in the page). Without it, a bare reference can't be bundled, so the page is an empty root and startup warns once per tool. Use `{ file }` for an interactive widget. |

The renderer auto-detects which one you passed; `uiType` forces one.

### Rendering React on the server

- `uiType: 'react'` renders a component reference to static HTML on the server with React (from your project; install `react` and `react-dom`), with the widget props `{ output, input, loading }` (`output: null`, `loading: true` for a widget compiled at startup). Hooks run, data is escaped, and no React code reaches the page, so `onClick` doesn't run.
- `hydrate: true` on a `{ file }` widget renders it on the server too, inside `McpBridgeProvider`, and puts the HTML in `#root`. The page's mount calls `hydrateRoot` with the same props, so the widget shows before its script runs and stays interactive. The first render must match: don't read `window`, the time or random values in it. A component reference can't be hydrated (no source file to bundle for the page): startup refuses `hydrate` on one, and on any template that isn't a `{ file }` React widget.

  ```ts
  ui: {
    template: { file: fileURLToPath(new URL('./counter.widget.tsx', import.meta.url)) },
    hydrate: true,
  }
  ```

## TypeScript gotcha (TS7006)

Inline `template: (ctx) => …` under `strict` fails with `Parameter 'ctx' implicitly has an 'any' type` — `ui.template` is a union of multiple callable shapes so TypeScript can't pick a contextual type. Annotate explicitly:

```typescript
import { type TemplateContext } from '@frontmcp/sdk';

ui: {
  template: (ctx: TemplateContext<MyInput, MyOutput>) => ctx.helpers.html`<div>${ctx.output.label}</div>`,
}
```

Or use the FileSource form — it sidesteps the issue.

## `ToolUIConfig` fields

| Field                               | Default               | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `template`                          | —                     | Required. `{ file }` FileSource (recommended) / function / HTML or Markdown string / React component.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `widgetDescription`                 | —                     | Sent on the widget resource as `_meta['openai/widgetDescription']`, which the model reads when the widget loads.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `servingMode`                       | `'auto'`              | `'inline'` / `'static'` / `'direct-url'` / `'custom-url'`. `'auto'` is `'static'` for a `{ file }`, HTML or Markdown template (one page for every call), and `'inline'` for one that needs a call's data (a function, MDX, a component rendered on the server, `hydrate`). `'hybrid'` was removed in 2.0: a config that still says it is served as `'static'`, with a startup warning, and `frontmcp upgrade` rewrites it. `'direct-url'` serves the page compiled at startup on a route of the server, and `'custom-url'` loads the page at `customWidgetUrl`; for both the `ui://` resource frames the URL: see [Serving a widget from a URL](#serving-a-widget-from-a-url). Unset: the app's, then the server's `ui.servingMode` default. |
| `displayMode`                       | unset                 | `'inline'` / `'fullscreen'` / `'pip'`: how the host should first show the widget. The resource says it as `_meta.ui.preferredDisplayMode` (MCP Apps) and `_meta['openai/ui'].preferredDisplayMode` (ChatGPT, which has no `'pip'`), and the page asks for `'fullscreen'` and `'pip'` once the bridge connects, if the host offers them. The host may refuse.                                                                                                                                                                                                                                                                                                                                                                                 |
| `preferredHeight`                   | —                     | `number` (px) or CSS string (`'50vh'`). Initial widget height; auto-resize grows/shrinks from this baseline.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `minHeight` / `maxHeight`           | —                     | `number` (px) or CSS string. Clamp the widget height; auto-resize never reports outside this range.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `aspectRatio`                       | —                     | CSS `aspect-ratio` (`'16 / 9'` or `1.5`). Hosts that honor it size by ratio instead of measured height.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `autoResize`                        | `true`                | Report the document height (margins included) to the host after the handshake. Set `false` to opt out (CSS still applies).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `csp`                               | —                     | `{ connectDomains?, resourceDomains? }` — emitted on the resource content's `_meta.ui.csp` (#455) with these keys, and as `_meta['openai/widgetCSP']` in snake_case. Claude honors CSP only here. See [CSP origins](#csp-origins).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `contentSecurity`                   | unset                 | Unset: template markup is used as written. Set (even `{}`): the markup built on the server is sanitized (see [Markdown, MDX and sanitization](#markdown-mdx-and-sanitization)). Flags: `allowInlineScripts`, `allowUnsafeLinks`, `allowToolCallAttributes`, `bypassSanitization` (booleans), `maxMarkupLength` (default 2 Mi characters). Anything else, or on a `{ file }` widget, fails startup.                                                                                                                                                                                                                                                                                                                                           |
| `escapeStringResults`               | unset                 | Unset (the default since 1.9.2) and `true` escape plain string results of a template function (unset logs a one-time notice); `false` renders them as markup; `html` / `trustedHtml` stay markup.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `widgetAccessible`                  | `false`               | Sent in `tools/list` as `_meta['openai/widgetAccessible']`, which the OpenAI Apps SDK requires for `window.openai.callTool()`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `resourceUri`                       | auto                  | Override the `ui://widget/{toolName}.html` URI; it has to begin with `ui://`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `uiType`                            | `'auto'`              | Force the renderer: `'html'` (string as written, function as builder), `'markdown'` (string or a function's string result converted from Markdown), `'mdx'` (string rendered as MDX), `'react'` (component reference rendered on the server; `{ file }` bundled). A template the renderer can't take fails startup.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `resourceMode`                      | `'inline'`            | `'inline'`: React is in the page of a `{ file }` widget, which shows in every host. `'cdn'`: the page loads React from `https://esm.sh`, which the resource then declares in `_meta.ui.csp.resourceDomains`; a host may still block it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `hydrate`                           | `false`               | For a `{ file }` `.tsx` / `.jsx` widget: render it on the server into `#root` with the call's data and hydrate it in the page (`hydrateRoot`). Same as `runtimeOptions.hydrate`. On any other template, startup refuses it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `externals`, `dependencies`         | —                     | CDN externals for FileSource widgets.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `fileBundleOptions`                 | `{ minify: true }`    | How the page of a `{ file }` `.tsx` / `.jsx` widget is bundled: `minify`, `sourceMaps` (default `false`), `target` (default `'es2020'`). To debug one: `{ minify: false, sourceMaps: true }`; the map is in the page and holds the widget's source code. Since 2.0; before, only a Cloudflare Worker's pages were minified and the option had no effect.                                                                                                                                                                                                                                                                                                                                                                                     |
| `invocationStatus`                  | —                     | `{ invoking?, invoked? }`: what ChatGPT says while the tool runs and after it, up to 64 characters each. Sent in `tools/list` as `_meta['openai/toolInvocation/invoking']` / `['openai/toolInvocation/invoked']`, and to other clients as `ui/toolInvocation/…`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `customShell`, `widgetCapabilities` | —                     | Platform-specific knobs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `prefersBorder`, `sandboxDomain`    | —                     | Sent on the widget resource as `_meta.ui.prefersBorder` / `_meta.ui.domain` (MCP Apps) and `_meta['openai/widgetPrefersBorder']` / `_meta['openai/widgetDomain']`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `runtimeOptions.markdown`           | —                     | For a Markdown template: `gfm: true` adds GitHub-flavored tables, task lists, `~~strikethrough~~` and links for bare URLs; `highlightTheme: 'github'` highlights fenced code that names its language (needs the optional `highlight.js` peer) and puts the theme stylesheet in the page. On a template that isn't Markdown, startup refuses it.                                                                                                                                                                                                                                                                                                                                                                                              |
| `mdxComponents`                     | —                     | Makes a **string** template MDX: compiled with `@mdx-js/mdx` and rendered on the server with React, these components for its tags, `input` / `output` / `helpers` in its expressions. Needs `@mdx-js/mdx`, `react`, `react-dom`. On a function or `{ file }` template, startup refuses it.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `directPath`                        | `/widgets/{toolName}` | The route a `'direct-url'` widget is served on. See [Serving a widget from a URL](#serving-a-widget-from-a-url).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `customWidgetUrl`                   | —                     | The page a `'custom-url'` widget loads, e.g. on a CDN. See [Serving a widget from a URL](#serving-a-widget-from-a-url).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `bundlingMode`                      | unset                 | `'static'` builds the page once (no call data; the host sends each result), `'dynamic'` renders it per call. Picks the mode where `servingMode` is unset or `'auto'`: `'dynamic'` → `'inline'` on every platform, `'static'` → `'static'` (an inherited `'direct-url'` / `'custom-url'` stays). A tool's own `servingMode` that contradicts it fails startup. Unset: `servingMode` alone decides.                                                                                                                                                                                                                                                                                                                                            |
| `htmlResponsePrefix`                | unset                 | Turns on the dual payload: a client detected as `'claude'` (a Claude client that declares no MCP Apps support, so it renders no widget) gets a second text block, `{prefix}:` and this call's page in an `html` code fence. See [Clients that render no widget](#clients-that-render-no-widget).                                                                                                                                                                                                                                                                                                                                                                                                                                             |

## Components and hooks

`@frontmcp/ui` has **no** `card()`, `badge()`, `descriptionList()`, `button()`, `form()` or `input()` functions. Widgets use React: components from `@frontmcp/ui/components` (`Alert`, `Avatar`, `Badge`, `Button`, `Card`, `List`, `Loader`, `Modal`, `Select`, `Table`, `TextField`) and bridge hooks from `@frontmcp/ui/react` (`useToolInput`, `useToolOutput`, `useCallTool`, `useSendMessage`, `useUpdateModelContext`, `useTheme`, `useHostContext`, ...). A `.tsx` widget receives `{ output, loading }`.

`useCallTool` returns a **tuple**, not an object:

```tsx
import { Card } from '@frontmcp/ui/components';
import { useCallTool } from '@frontmcp/ui/react';

export default function Widget({ output }: { output: { id: string } | null }) {
  const [refresh, { data, loading, error, called }, reset] = useCallTool('get_order');
  if (!output) return <Card title="Loading..." />;
  return (
    <button disabled={loading} onClick={() => refresh({ orderId: output.id })}>
      Refresh
    </button>
  );
}
```

## Markdown, MDX and sanitization

- A string template with both `<` and `>` is HTML and is used as written. Any other string is Markdown: headings, paragraphs, fenced code, lists, bold, italic, inline code and links are converted server-side; raw HTML is escaped; a link survives only if its target starts with `http:`, `https:`, `mailto:`, `/` or `#`.
- `runtimeOptions.markdown` changes the conversion. `gfm: true` adds GitHub-flavored Markdown: tables (`:---:` aligns a column), task list items (`- [x]`), `~~strikethrough~~`, and links for bare `https://` and `www.` URLs. `highlightTheme` highlights fenced code that names its language on the server with highlight.js (install it: `npm install highlight.js`) and puts the theme's stylesheet in the page; the theme is a file name in `highlight.js/styles`, such as `'github'`, `'github-dark'` or `'base16/dracula'`. A missing highlight.js or theme fails startup, and so does `gfm` or `highlightTheme` on a template that isn't Markdown (`TOOL_UI_CONFIGURATION`).

  ````ts
  ui: {
    template: '| Region | Sales |\n|:---|---:|\n| EU | 12 |\n\n```ts\nconst total = 12;\n```',
    runtimeOptions: { markdown: { gfm: true, highlightTheme: 'github' } },
  }
  ````

- With `mdxComponents`, a **string** template is MDX. FrontMCP compiles it once with `@mdx-js/mdx` (at startup, so a syntax error fails startup) and renders it to HTML on the server with React for each render. Its tags name the components, and its expressions read `input`, `output` and `helpers`; the data is rendered as escaped text, never compiled. `runtimeOptions.markdown` (`gfm`, `highlightTheme`) applies to it too. Install `@mdx-js/mdx`, `react` and `react-dom` (and `remark-gfm` for `gfm`).

  ```ts
  const Alert = ({ type, children }: { type: string; children: React.ReactNode }) => (
    <div className={`alert alert-${type}`}>{children}</div>
  );

  ui: {
    template: `# {output.title}\n\n<Alert type="info">{output.items.length} items</Alert>`,
    mdxComponents: { Alert },
  }
  ```

  Only a string can be MDX: a template function's result carries the call's data, and compiling it would run that data as code, so `mdxComponents` on a function (or a `{ file }` widget) fails startup with `TOOL_UI_CONFIGURATION`. The page carries the rendered HTML, not React: `onClick` in MDX doesn't run. Use a `.tsx` FileSource widget for interactivity.

- Author-written markup (template literals, HTML strings, `.tsx`) is trusted and not sanitized unless the tool sets `contentSecurity`. Values interpolated into `` html`…` `` are escaped, and a `javascript:` or `vbscript:` URL that fills an attribute such as `href` becomes `#`; plain string results are escaped unless `escapeStringResults: false`.
- `contentSecurity: {}` sanitizes the markup FrontMCP builds on the server (an HTML, Markdown or MDX string, a template function's result, a component rendered with `uiType: 'react'`) before it goes into the page. It reads the markup as the browser does, decodes each attribute value once, checks it and writes it back escaped, and removes:
  - `<script>`, `on*` handlers, `srcdoc`, `<object>` / `<embed>` / `<applet>`, `<base>`, `<meta>`, comments;
  - SVG animations (`<animate>`, `<set>`, `<animateMotion>`, `<animateTransform>`), which can set an `href` later;
  - `data-tool-call` / `data-tool-args`, with which the bridge calls a tool on a click;
  - URL attributes (`href`, `src`, `action`, `formaction`, `xlink:href`, `srcset`, `ping`, …) whose scheme isn't `http:`, `https:` or `mailto:` (relative URLs and raster `data:image/…` in `<img src>` stay);
  - `@import` in `<style>`, `<link rel="stylesheet">` to another origin, and every `position` but `static`, `relative` and `absolute` in `style` attributes. Other CSS isn't filtered.

  The page around the markup (bridge, call data) is untouched. The flags relax it: `allowInlineScripts: true` keeps `<script>` without `src` and `on*` handlers (a `<script src>`, `<object>`, `<embed>` and `srcdoc` are still removed; inline script can do anything script can, so use it only for markup you trust); `allowUnsafeLinks: true` keeps any scheme but `data:` in navigation attributes only (`<a>` / `<area>` `href`, `<form action>`, `formaction`), never an `<iframe>` / `<img>` `src`; `allowToolCallAttributes: true` keeps `data-tool-call` / `data-tool-args`; `bypassSanitization: true` skips it. Markup longer than `maxMarkupLength` (default 2 Mi characters) isn't rendered, never passed through. Use it to render HTML a tool returns:

  ```ts
  ui: {
    template: (ctx) => ctx.output.summaryHtml,
    escapeStringResults: false, // render the string as markup...
    contentSecurity: {}, // ...without its scripts, handlers or unsafe links
  }
  ```

  A `{ file }` (`.tsx`) widget renders in the page, so there's nothing server-built to sanitize: setting `contentSecurity` on one fails startup with `TOOL_UI_CONFIGURATION`.

## Widget resources and per-call renders

- `resources/read ui://widget/{toolName}.html` serves only what was built at startup, without caller data: the widget itself, or, for a widget rendered for each call, a page that shows the page each result brings. For a `'direct-url'` or `'custom-url'` widget it serves a page that frames the widget's URL.
- An `inline` render embeds the call's input and output. It is returned only in that call's `_meta['ui/html']` and is never cached where `resources/read` can serve it, so one caller can't read another caller's widget (GHSA-rhr9-vhpf-jqp7).
- A page built at startup holds no call data (`window.__mcpToolInput` / `window.__mcpToolOutput` are `null`), so the bridge takes the result from the host: `ui/notifications/tool-result` (MCP Apps), or `window.openai.toolOutput` in an older ChatGPT. A `.tsx` widget renders with `loading: true` until it arrives, and `useToolOutput()` returns `null` until then. A script in an HTML template takes it from `window.FrontMcpBridge.onToolResult((output) => …)`.
- Set the mode once instead of per tool: `@FrontMcp({ ui: { servingMode: 'static' } })` for every tool, or `@App({ ui: { servingMode } })` for one app's tools. Precedence: the tool's own `ui.servingMode` > app > server > `'auto'`; the defaults take the same values (anything else fails startup), and a removed `'hybrid'` default is served as `'static'` with one warning per server or app. Before 2.0 `'auto'` rendered every widget for each call, and an MCP Apps host needed `servingMode: 'static'` to show it.
- The result of a widget rendered for each call carries its page in `_meta['ui/html']`, about 40 KB and up. A call the widget makes back gets the data only: `FrontMcpBridge.callTool()` marks it `_meta['frontmcp/widgetCall']: true`, kept when the host passes `_meta` on.
- A tool that returns a whole result (`content` and `structuredContent`) keeps both, and its widget gets the `structuredContent`.
- `ui.bundlingMode` says when the page is built and picks the mode where `servingMode` leaves it open: with no `servingMode` on the tool (whatever the app or server default) or `'auto'`, `'dynamic'` serves `'inline'` on every platform, ChatGPT included, and `'static'` serves `'static'` on every platform, or keeps an inherited `'direct-url'` / `'custom-url'`, which build the page once as well. Startup refuses a tool whose own `servingMode` contradicts it (`'dynamic'` with anything but `'inline'`, `'static'` with `'inline'`) with `InvalidToolUiConfigError`, and a value other than `'static'` or `'dynamic'`.
- Two tools of one name in two apps each have their own page and their own `ui.csp`, read by the full names `tools/list` gives them (`ui://widget/sales.report.html`).
- The advertised URI percent-encodes the tool name; a 2.0 name (`app.tool` → `ui://widget/app.tool.html`) needs no escape. Encoded and raw forms both read back; a name that decodes to anything outside `A-Z a-z 0-9 _ - . / : @` is rejected.
- `ui://widget/` and a tool's own `resourceUri` are kept for tool widgets: a read of or a subscription to one no tool with a UI declares answers "Resource not found", and so does the page of a tool the caller is never listed and cannot call (`authorities` that refuse the caller, `availableWhen`, `visibility: 'internal'`) or of one that is off. The page of a tool whose `authorities` read its arguments is served: no list shows that tool, and a call with the right ones runs. Any other `ui://` URI is an ordinary resource: a `@Resource` or `@ResourceTemplate` of your own (`ui://canvas/{id}` with mime type `text/html;profile=mcp-app`, say, a page per record that a tool's `_meta.ui.resourceUri` names) is read, subscribed to and checked like a resource on any other scheme. Up to 1.12.2 reading one answered "Resource not found".

## Serving a widget from a URL

`servingMode: 'direct-url'` compiles the page at startup, as `'static'` does, and serves it on a route of the server: `ui.directPath`, by default `/widgets/` and the tool name (characters other than letters, digits, `.`, `_`, `~` and `-` become `-`).

```typescript
@Tool({
  name: 'get_weather',
  inputSchema,
  outputSchema,
  ui: { template: { file: widgetPath }, servingMode: 'direct-url', directPath: '/widgets/weather' },
})
```

- MCP Apps hosts and the OpenAI Apps SDK load widgets only from `ui://` resources, so `resources/read ui://widget/get_weather.html` returns a small page that frames `https://<server>/widgets/weather` and relays the host's bridge messages (JSON-RPC over `postMessage`) between the host and the framed page.
- The resource declares that origin as a frame, beside the tool's `ui.csp`: `_meta.ui.csp.frameDomains` (MCP Apps) and `_meta['openai/widgetCSP'].frame_domains` (OpenAI Apps SDK). ChatGPT asks for a justification of frame domains when an app is submitted. A host that refuses the frame shows a line saying so in place of the widget.
- In the frame there is no `window.openai`: the bridge talks to the host over the MCP Apps protocol, which ChatGPT supports as well.
- `tools/call` results carry no page; the host sends each call's result to the widget, as with `'static'`. The template runs at startup with `ctx.output` set to `{}`, so render call data from the bridge (`tool:result`, `useToolOutput()`).
- The route answers `GET` without auth, in every auth mode, because a frame sends no credentials; `throttle.ipFilter` still applies. It serves the page compiled at startup, which holds no call's data, so keep secrets out of the template. While the tool's `enabled` or its `featureFlag` is off, its route answers as a path the server has no route for; a frame has no caller, so an `enabled` source that answers per caller is asked without one (`get(undefined)`), a flag is evaluated for a caller without a user id, and `authorities` are not checked. A tool whose flag is on for some users only keeps its page with `servingMode: 'static'`, which each caller reads as `ui://widget/<tool>.html`. It answers with `frame-ancestors *` in its `Content-Security-Policy`, in place of `X-Frame-Options: DENY`, so any host may frame it.
- The policy also has `sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads`: since 2.0 the page has an origin of its own instead of the server's. Its requests carry `Origin: null` and no cookies of the server, and widget state lasts as long as the page. Reading `localStorage`, `sessionStorage` or `document.cookie` throws a `SecurityError`, also in `typeof localStorage`, and so does opening IndexedDB: put such code in a `try`. A `fetch()`, a module script and a font from the server need an `Access-Control-Allow-Origin` header; classic scripts and images do not. Reach the server through the bridge (`callTool()`), and an API of yours needs a CORS policy that takes any origin. Use `'custom-url'` for a page that needs an origin with storage or cookies.
- The framed URL starts with `FRONTMCP_PUBLIC_URL` when it is set, else with the scheme and `Host` the `resources/read` came to (`X-Forwarded-*` only with `FRONTMCP_TRUST_PROXY`). Set `FRONTMCP_PUBLIC_URL` in production. Hosts frame `https://` pages only (and `http://localhost`).
- Startup refuses a `directPath` that isn't `/` followed by segments of letters, digits, `.`, `_`, `~` and `-` (no `.` or `..` segment); a path that collides with a FrontMCP endpoint (the MCP path, `/oauth/*`, `/.well-known/*`, `/_frontmcp/*`, health and metrics, skills endpoints), an `http.routes` route, an `@HttpRoute`, a channel webhook or another widget, compared case-insensitively as Express matches routes; and a `directPath` on a widget not served `'direct-url'`.
- `@FrontMcp({ ui: { servingMode: 'direct-url' } })` and `@App({ ui: { servingMode: 'direct-url' } })` work as for the other modes: each tool that inherits the mode gets its default route.
- An in-process server (`createDirect()`, `connect()`) serves no HTTP: startup logs a warning per widget, and reading its `ui://` resource fails.

`servingMode: 'custom-url'` frames the page at `ui.customWidgetUrl` instead, such as a CDN's or a separate deployment's; the server opens no route.

```typescript
ui: {
  template: '', // not rendered: the page at customWidgetUrl is the widget
  servingMode: 'custom-url',
  customWidgetUrl: 'https://cdn.example.com/widgets/weather.html',
  csp: { connectDomains: ['https://api.example.com'] },
}
```

- The `ui://` resource frames the URL as written, with its origin in `frameDomains` / `frame_domains`, as above. `tools/call` results carry no page.
- The page is yours, and it answers the host over the MCP Apps bridge: build it with `buildShell()` from `@frontmcp/uipack/shell` to get FrontMCP's bridge (`window.FrontMcpBridge`, the `tool:result` event), or use `@modelcontextprotocol/ext-apps`. It must allow framing (no `X-Frame-Options: DENY`). Its own scripts and requests follow its own Content-Security-Policy.
- FrontMCP adds no token or call data to the URL; the page gets each call's result from the host. Startup refuses a URL with a `{…}` placeholder (the old `{token}`), credentials, or a scheme other than `https://` (`http://` only on localhost), and doesn't repeat the URL in the message.
- Startup also refuses a `'custom-url'` widget without `customWidgetUrl`, including a tool that inherits `'custom-url'` from `@App` / `@FrontMcp({ ui })`, and a `customWidgetUrl` on a widget not served `'custom-url'`.

## Clients that render no widget

A client FrontMCP detects as `'claude'` is a Claude client that declares no MCP Apps support (one that does is `'ext-apps'`), so it renders no widget. Set `ui.htmlResponsePrefix` to send it the page as text, which it can show (an Artifact in Claude):

```typescript
ui: { template: { file: widgetPath }, htmlResponsePrefix: 'Here is the weather dashboard' }
```

- Its `tools/call` result has two text blocks: the JSON of the result, as without the option, then `Here is the weather dashboard:` and the page rendered with this call's data in an `html` code fence (longer than any run of backticks in the page).
- The page is rendered for the call whatever `servingMode` is (`'static'` and the URL modes included) and goes to that caller only.
- MCP Apps hosts, ChatGPT and every other client get the result as without the option, and so do a widget's own calls and an agent's.
- The page in the model's context costs tokens (about 38 KB for the default shell); set the option on the tools whose page is worth it.
- Startup refuses an empty prefix or one longer than 500 characters.

## Tools for the app page only

A tool the page calls but the model should not see, such as one that records what the person picked on the page, is marked as MCP Apps (SEP-1865) does it, with `_meta.ui.visibility`:

```typescript
@Tool({ name: 'canvas_answer', inputSchema: { answer: z.string() }, _meta: { ui: { visibility: ['app'] } } })
class CanvasAnswerTool extends ToolContext {
  /* … */
}
```

- A visibility without `'model'` makes it a tool for the page alone. It is listed to and callable by clients that render pages: those that declare the MCP Apps extension (`'ext-apps'`, whether or not they send `clientInfo`) and ChatGPT (`'openai'`), whose hosts keep it from the model.
- Any other client (Claude Code, Codex, an MCP inspector) has no page to call it, so `tools/list` leaves it out and `tools/call` answers it like an unknown tool. A call in process (`this.callTool()`, a job, an agent that has it in its own `tools`) still reaches it, and so does the run of a task, which was checked as the call that created it. An agent with `execution: { inheritParentTools: true }` does not inherit it. The MCP Apps support a client declares (on the request, or at `initialize`) wins over what its user agent suggests. Up to 1.12.2 it was listed to and callable by every client, whose model could then call it.
- The formats for a model (`connectOpenAI()`, `connectClaude()`, `connectLangChain()`, `connectVercelAI()`, `formatToolsForPlatform()`) leave it out, whatever the client declares. A client in process that renders pages declares the MCP Apps extension in its `capabilities`, also one named after OpenAI, and lists its tools in the `raw` format.
- CodeCall never offers it, whatever the client: its tools are the model's. In CodeCall's default mode `codecall_only`, also set `codecall: { visibleInListTools: true }`, so `tools/list` has it for the page. A tool for both names both: `visibility: ['model', 'app']`.
- The other way round, `visibility: ['model']` keeps a tool from pages: a call of a widget (`callTool()`) is answered as one to an unknown tool (BC2-497). This is no access check: the page's own bridge marks its calls, so a page that leaves out the mark, or calls `window.openai.callTool()`, which cannot carry it, is stopped by its host alone. What a caller must not run belongs under `authorities`.
- To list it to another client, map that client to `'ext-apps'` in `transport.platformDetection.mappings`, or hook the `filterByAppVisibility` stage of `tools:list-tools`.
- A tool with a widget keeps the `_meta.ui` fields it declares (`visibility` included) next to the `resourceUri` `tools/list` adds.
- A remote app's tool keeps the `_meta` its server lists, so a remote tool for the page alone stays one. The address of its page is left out, with one warning in the log, when a widget or a resource of this server, or another remote app, answers that address: the host would show the tool's results in a page that is not the tool's. Give each server's pages addresses of their own, such as `ui://<server>/<page>`.

## CSP origins

The page FrontMCP writes also carries its own Content-Security-Policy built from `ui.csp`:

- An origin must be `https://` or `wss://` (a WebSocket API needs `wss://` in `connectDomains`), a `https://*.` / `wss://*.` wildcard, or `http://` / `ws://` on `localhost` / `127.0.0.1` / `[::1]`.
- Declared origins are added to what the page already reaches: the CDNs and `resourceDomains` stay in `connect-src`.
- Any other origin (bare host, `ftp://`, plain `http://` host, a value with a `?query` or `#fragment`) is left out of the page policy; startup logs a warning naming the tool and the origin. The resource `_meta.ui.csp` keeps the origins as written.

```typescript
ui: {
  template: { file: widgetPath },
  csp: {
    connectDomains: ['https://api.example.com', 'wss://live.example.com'],
    resourceDomains: ['https://cdn.example.com'],
  },
}
```

## Trusted markup and escaping template results

Build function-template markup with the `ctx.helpers.html` tagged template. Literal parts stay markup; every interpolated value is HTML-escaped unless it is itself trusted markup:

```typescript
template: (ctx: TemplateContext<In, Out>) => {
  const { html } = ctx.helpers;
  return html`
    <h2>${ctx.output.title}</h2>
    <ul>${ctx.output.items.map((item) => html`<li>${item.name}</li>`)}</ul>
  `;
},
```

- Nested `html` values are never escaped twice; arrays are joined without a separator; `null` / `undefined` / `false` render nothing. Don't pre-escape with `escapeHtml` inside `html` (double escaping). Quote attribute values; escaping doesn't validate `href` / `src` URLs.
- `ctx.helpers.trustedHtml(markup)` marks markup you produced or sanitized yourself as trusted. Never wrap raw tool output or user input.
- In an inline `<script>`, embed data with `${trustedHtml(jsonEmbed(data))}` — `jsonEmbed` writes `<`, `>`, `&`, U+2028 and U+2029 as `\uXXXX`, so it is safe in a script, and `html` would otherwise HTML-escape its quotes.
- `html`, `trustedHtml`, `isTrustedHtml` and `TrustedHtml` are also exported from `@frontmcp/uipack`; `TrustedHtml` is re-exported from `@frontmcp/sdk`.

A **plain string** a template function returns is escaped and shown as text (since 1.9.2) — `template: (ctx) => ctx.output` cannot inject tags. `escapeStringResults: false` opts out:

| `escapeStringResults` | Plain string result                               | `html` / `trustedHtml` result |
| --------------------- | ------------------------------------------------- | ----------------------------- |
| unset (since 1.9.2)   | Escaped; one-time notice if it looked like markup | Markup                        |
| `true`                | Escaped, no notice                                | Markup                        |
| `false`               | Rendered as markup when it looks like HTML        | Markup                        |

Set it per tool (`ui: { escapeStringResults: false }`) or server-wide (`@FrontMcp({ ui: { escapeStringResults: false } })`; the tool setting wins). Prefer returning `html` / `trustedHtml` from every template function; a widget that shows its markup as text after upgrading to 1.9.2 returns a plain string.

Everything else is always escaped: plain text as text, objects as JSON inside `<pre>`, chart configs and base64 PDFs (`JVBERi…`) as script data. A value that starts with `JVBERi` but isn't base64 is shown as text. A static string template (`template: '<div>…</div>'`) is author markup and is never escaped.

## Path resolution gotcha (#444)

Bare `template: { file: './widget.tsx' }` resolves against `process.cwd()`, **not** the tool file. Always anchor:

```typescript
import { fileURLToPath } from 'node:url';

const widgetPath = fileURLToPath(new URL('./weather.widget.tsx', import.meta.url));
ui: {
  template: {
    file: widgetPath,
  },
}
```

See [`rules/widget-paths-anchor-with-import-meta-url.md`](../rules/widget-paths-anchor-with-import-meta-url.md).

The widget is read when the server starts (for a widget rendered for each call, when the tool is called), from the path the **compiled** tool computes — an anchored path points into the build output once the tool is compiled, so the file has to ship there (#649):

- `frontmcp build` copies every `*.widget.tsx` / `*.widget.jsx` under the entry's directory into the output. The tsc-output target `distributed` gets them at the same relative path, next to each compiled tool. Bundled targets (`node`, `cli`, `lambda`, `vercel`) get them directly next to the bundle, because every bundled module's `__dirname` is the bundle's directory — keep each widget beside its tool and give it a unique file name (the build skips, and warns about, names used twice).
- Only widget files are copied, not other local files a widget imports.
- `frontmcp build --target cloudflare` copies none. A Worker has no file system and can't run esbuild, so the build compiles each `.tsx` / `.jsx` widget that a tool names, with the files it imports, and puts the result into the Worker. See "Widget, page and skill files" in `deploy-to-cloudflare`.
- A plain `tsc` build copies nothing — add a copy step. A missing widget logs an `ENOENT` error naming the path it looked for, and the `src/` file when one matches; hosts then show the tool's result as JSON.

## `@frontmcp/ui` prerequisite (#443)

`.tsx` / `.jsx` FileSource widgets require `@frontmcp/ui` in the consuming project — the bundler injects an auto-generated React mount that imports `McpBridgeProvider` from `@frontmcp/ui/react`:

```bash
npm install @frontmcp/ui
# or: yarn add @frontmcp/ui  /  pnpm add @frontmcp/ui
```

Match the version to `@frontmcp/sdk`. Without it, server-side bundling fails with a friendly error pointing at this requirement.

## `esbuild` prerequisite (#649)

`@frontmcp/uipack` loads `esbuild` on demand to bundle a `.tsx` / `.jsx` widget **when the server starts** (for a widget rendered for each call, when the tool is called), so it must be installed where the server runs — as a runtime dependency:

```bash
npm install esbuild   # in "dependencies", not "devDependencies"
```

A Cloudflare Worker doesn't need it: there the build compiles the widgets. Projects created with `frontmcp create` already have it through the `frontmcp` package. `@frontmcp/uipack` declares it as an optional peer dependency (`>=0.27.0 <1`). Without it, startup logs an error naming the widget. Bundling works the same in CommonJS and ES-module (`"type": "module"`) projects.

## Widget bridge — `window.FrontMcpBridge`

When the widget needs to read tool data or invoke other tools, the bridge IIFE is injected automatically; no option is needed (an older ChatGPT lets a widget call tools only with `widgetAccessible: true`):

```typescript
ui: {
  template: (ctx) => ctx.helpers.html`
    <button id="refresh">Refresh</button>
    <script>
      document.getElementById('refresh').onclick = async () => {
        const result = await window.FrontMcpBridge.callTool('get_weather', { city: 'NYC' });
        console.log(result);
      };
    </script>
  `,
}
```

| Bridge method                                                   | Purpose                                                                                     |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `callTool(name, args)`                                          | Invoke another tool (the host may still refuse)                                             |
| `sendMessage(text)`                                             | Post a message to the chat as the person                                                    |
| `updateModelContext(data, merge?)`                              | Tell the model what the person did, no chat message                                         |
| `getToolInput()` / `getToolOutput()` / `getStructuredContent()` | Read the tool data                                                                          |
| `onToolResult(cb)`                                              | Get the tool's result when the host sends it                                                |
| `getWidgetState()` / `setWidgetState(state)`                    | Persisted per-widget state                                                                  |
| `getHostContext()` / `getTheme()` / `getDisplayMode()`          | Host context, by the names of MCP Apps: `safeAreaInsets`, `timeZone`, `containerDimensions` |
| `onContextChange(cb)`                                           | Subscribe to host context changes (handshake included)                                      |
| `hasCapability(cap)`                                            | Probe adapter capabilities                                                                  |
| `onToolResponseMetadata(cb)`                                    | Get the `_meta` of the result                                                               |

The bridge speaks the [MCP Apps](https://modelcontextprotocol.io/docs/extensions/apps) standard, which ChatGPT, Claude and other hosts support. Where ChatGPT has both, the standard comes first; `window.openai`, which OpenAI calls its legacy API, is used only when the host doesn't answer the standard's handshake within a second or doesn't know it, and for tool calls when the handshake offers none. **Call `window.openai.*` yourself only for what the standard has no method for** (its file library, checkout), and check that it is there: no other host has it.

### Telling the chat and the model

```tsx
import { useCallTool, useSendMessage, useUpdateModelContext } from '@frontmcp/ui/react';

const [hold] = useCallTool('hold_seats');
const [say] = useSendMessage();
const [tellModel, { error }] = useUpdateModelContext();

await tellModel({ pickedSeats: ['A1', 'A2'] }); // the model knows it in the next turn, the chat stays as it is
await say('Hold these two seats for me'); // a message in the chat, which the model answers
```

- `updateModelContext()` merges an object into the last one, and `merge: false` replaces it. The host keeps the latest only. MCP Apps hosts get `ui/update-model-context`; in an older ChatGPT it is the `modelContent` of the widget state.
- A host that can't take a message or context rejects the call; the hooks give it as `error` and don't throw.
- A host may ask the person to allow a tool call, a message or a link, so those wait up to 5 minutes for its answer. Every other request waits 10 seconds.

### Theme

The page follows the host theme. When an MCP Apps host sends `theme: 'light' | 'dark'` — in the `ui/initialize` result or a later `ui/notifications/host-context-changed` — the bridge sets `<meta name="color-scheme" content="…">` and `<html data-theme="…">`:

- The frame's canvas and form controls match the host (a dark host no longer gets an opaque white frame).
- Style dark mode with `[data-theme='dark'] …` selectors.
- `getTheme()` returns the same value; `onContextChange` listeners fire for the handshake context too.
- Nothing is written when the host sends no theme (the OS fallback `getTheme()` starts with is never applied).
- A widget styled for light only keeps it with `:root { color-scheme: light }` — author CSS wins over the meta tag.

## Host considerations

| Host                 | Notes                                                                                                                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ChatGPT**          | Supports MCP Apps, and the widget uses it: `tools/list` names the page in `_meta.ui.resourceUri`, and there is no `openai/outputTemplate` key. ChatGPT blocks a host the page loads from, images and fonts included, unless `ui.csp` declares it. |
| **Claude**           | As ChatGPT. Claude reads the policy from the resource only; the framework puts `ui.csp` there (#455).                                                                                                                                             |
| **MCP Inspector**    | Useful for local development.                                                                                                                                                                                                                     |
| **Gemini / unknown** | `ui` is ignored — JSON output is returned.                                                                                                                                                                                                        |

The host is decided when the client connects: a `transport.platformDetection.mappings` entry matching the client name wins; then a client that declares the MCP Apps extension (`io.modelcontextprotocol/ui`) is `ext-apps` whatever its name (`gemini-cli` included); then the client name. Opt a client out of MCP Apps with a mapping: `platformDetection: { mappings: [{ pattern: 'gemini-cli', platform: 'gemini' }] }`.

## Widget sizing

Set sizing in the `ui` config — no hand-rolled `ui/notifications/size-changed` + `ResizeObserver` needed:

```typescript
ui: {
  template: MediaPlayerWidget,
  preferredHeight: 480,   // number → px; or a CSS string like '50vh'
  minHeight: 200,
  maxHeight: '80vh',
  aspectRatio: '16 / 9',  // optional; '16 / 9' or a number like 1.78
  autoResize: true,       // default, without any other option too; reports the height as it changes
}
```

What FrontMCP does with it:

- **Static sizing CSS** — `preferredHeight` (initial `height`), `minHeight`, `maxHeight`, and `aspectRatio` are injected as a `<style>` block on `html` / `body` / `#root`, so the widget opens at the right size before any JS runs.
- **`_meta` hints** — the same values ride along on the response/discovery `_meta` as `ui/preferredHeight`, `ui/minHeight`, `ui/maxHeight`, `ui/aspectRatio` (and nested under `_meta.ui` in `tools/list`), so hosts that read sizing from metadata pick it up.
- **Runtime auto-resize** — unless `autoResize` is `false`, and with no sizing option set too, the bridge observes `<html>`, `<body>` and `#root` and reports the page height to the host (debounced via `requestAnimationFrame`), also firing a `widget:resize` event you can listen for. Call `window.FrontMcpBridge.setSize({ height, width, aspectRatio })` to report manually. Give content a height of its own, not a share of the frame (`80vh`): a host that follows the reports makes the frame smaller each time. Set `autoResize: false` where it has to be a share.
- **What is measured** — the whole document: `<html>` at `height: fit-content`, plus any content overflowing a fixed-height `<body>`, clamped by a px `max-height` on `<html>`. Body margins and margins collapsed through the body (an `<h2>` or `<ul>` at the edge) are counted, and the height shrinks when content does. `preferredHeight` / `minHeight` / `maxHeight` act as the floor and ceiling.
- **When it is sent** — auto-resize reports wait for the bridge to initialize. In an ext-apps host the first report is sent after the `ui/initialize` handshake settles. `ui/notifications/size-changed` is a notification, so the host never answers it; it is refused locally (the promise rejects) only when no trusted origin exists, and auto-resize then retries that height on a later observation. A manual `setSize` called before the handshake, with no trusted origin configured, is held and only the latest size is sent right after it. `aspectRatio` stays part of the cross-platform `FrontMcpBridge.setSize` API; the ext-apps adapter leaves it out of the notification payload.

Per-host behavior:

- **ChatGPT, Claude and other MCP Apps hosts** — the measured size is reported with the standard `ui/notifications/size-changed` notification (`{ width, height }` in px). A page that is as high as its frame plus a margin (`100vh`) is reported once, so it doesn't grow for ever.
- **An older ChatGPT** — the height goes to `window.openai.notifyIntrinsicHeight()`.
- **Gemini / generic / unknown** — `setSize` is a no-op; only the static CSS applies.

`displayMode: 'fullscreen'` is separate: the page asks the host for that mode once the bridge connects, and the host may refuse. On an MCP Apps host the bridge declares `inline`, `fullscreen` and `pip` in `ui/initialize` (`appCapabilities.availableDisplayModes`), asks only for a mode the host lists in `hostContext.availableDisplayModes`, and keeps the mode the host answers with.

## Current limitations

- **Don't push large payloads through the widget.** Claude's sandbox CSP blocks external `connect-src`, so an inline widget can't reliably lazy-load multi-MB data, and a single MCP message is a poor carrier for it either. For large or streamed data, return a `resource_link` (see [`output-schema.md`](./output-schema.md)) and let the host fetch the resource — don't embed it in the widget or the tool result.

## Examples

- [`22-tool-with-ui-html-template`](../examples/22-tool-with-ui-html-template.md) — inline function template
- [`23-tool-with-ui-filesource-tsx`](../examples/23-tool-with-ui-filesource-tsx.md) — `.tsx` widget
- [`24-tool-with-ui-csp-and-bridge`](../examples/24-tool-with-ui-csp-and-bridge.md) — CSP + bridge `callTool`

## Related rules

- [`rules/widget-paths-anchor-with-import-meta-url.md`](../rules/widget-paths-anchor-with-import-meta-url.md)
- [`rules/widget-resource-mode-unset.md`](../rules/widget-resource-mode-unset.md)
