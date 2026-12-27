# @frontmcp/protocol

FrontMCP's single point of contact with the official MCP TypeScript SDK v2 ([`@modelcontextprotocol/core`](https://www.npmjs.com/package/@modelcontextprotocol/core), [`server`](https://www.npmjs.com/package/@modelcontextprotocol/server) and [`client`](https://www.npmjs.com/package/@modelcontextprotocol/client)): it re-exports the MCP protocol types, server, client and transports that the other `@frontmcp/*` packages use. The client and its transports come from the `@frontmcp/protocol/client` subpath, so a server, or a browser or Worker bundle of one, doesn't load them. `@modelcontextprotocol/client` is an optional peer: install it where a client connects (`connect()`, remote apps, `@frontmcp/testing`), and in an app that a bundler builds for a browser or a Worker, where the subpath is resolved at build time. Without it, the client fails where it is first used, with the package to install. This is an internal package, published only so those packages can depend on it. Don't import it from application code: import MCP types from [`@frontmcp/sdk`](https://www.npmjs.com/package/@frontmcp/sdk), and use `McpClient` from [`@frontmcp/testing`](https://www.npmjs.com/package/@frontmcp/testing) when a test needs a raw client.

[![npm](https://img.shields.io/npm/v/@frontmcp/protocol.svg)](https://www.npmjs.com/package/@frontmcp/protocol) [![License](https://img.shields.io/npm/l/@frontmcp/protocol.svg)](https://github.com/agentfront/frontmcp/blob/main/LICENSE)

## Install

You don't install it yourself: `@frontmcp/sdk` depends on it. It needs Node.js 24 or later.

## What it exports

| Area                                 | Contents                                                                                                          |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Protocol types                       | The schemas of `@modelcontextprotocol/core`, the types of `@modelcontextprotocol/server`, `McpError`, `ErrorCode` |
| Protocol 2026-07-28                  | `MCP_20260728_META`, `MCP_20260728_ERROR_CODES`, `CacheableResult`, `DiscoverResult`, `InputRequiredResult`, …    |
| Server                               | `McpServer`, `StreamableHTTPServerTransport`, `WebStandardStreamableHTTPServerTransport`, `StdioServerTransport`  |
| Client (`@frontmcp/protocol/client`) | `Client`, `StreamableHTTPClientTransport`, `SSEClientTransport`, `StdioClientTransport`                           |
| Other                                | `InMemoryTransport`, `Transport`, `RequestHandlerExtra`, `AuthInfo`                                               |

The browser build swaps in browser versions of the server and Streamable HTTP modules through the package's `imports` map. A Worker build takes the browser version of the server, whose JSON Schema validator (`@cfworker/json-schema`) makes no code from a schema, as Ajv does. The stdio transports need Node.js: in a browser or worker build they throw when constructed.

Under `require()` on Node.js, the MCP SDK runs from bundles of its CommonJS builds in `dist/mcp` (`core`, `server`, `client`, `server-ajv`, and FrontMCP's own `node` and `web`), chosen through the `#mcp-sdk/*` imports; browser, Worker and ESM builds import the SDK packages themselves. The bundles are ASCII, so V8 keeps their source at one byte per character, and their shims load Ajv (`server-ajv`) only for a server or client built without a `jsonSchemaValidator`; FrontMCP always passes one, and builds Ajv with the first JSON Schema it checks. Its zod is the one `@frontmcp/lazy-zod` bundles (`@frontmcp/lazy-zod/zod`), so a server loads one copy, and the core bundle builds each protocol schema with `internalZ` the first time it is used, since a server parses a few of the ~200; the SDK's other dependencies (`eventsource`, `cross-spawn`, …) still resolve from its packages. The Node.js Streamable HTTP transport (`node`) is FrontMCP's own: the SDK's web-standard transport, answered with plain responses (`web`) written straight to the socket, so a Node server loads neither `@hono/node-server` nor Node's fetch implementation (undici). The ESM build serves the same transport, so no install needs `@modelcontextprotocol/node` or `hono`. Outside a request that transport handles, for example under a fetch handler, the SDK builds the global `Response` and `Headers` as before. The SDK's license is in `dist/mcp/LICENSE`.

## Protocol 2026-07-28

The MCP SDK v1 supported protocol revisions up to `2025-11-25`, so the types of revision `2026-07-28` are defined here; FrontMCP's own 2026-07-28 dispatcher and client use them. They only add to the earlier types, because a FrontMCP server serves both revisions on the same endpoint. See [Protocol versions](https://frontmcp.dev/reference/server/protocol-versions) for what the revision changed and how FrontMCP picks one per request.

## On the MCP SDK v2

Since 2.0 this package is built on the MCP SDK v2. The rest of FrontMCP still uses the v1 API shape, which `src/compat-*.ts` keeps on top of v2:

- `McpServer` and `Client` take v1's `setRequestHandler(zodSchema, handler)` and pass handlers v1's `RequestHandlerExtra`, built from v2's context. FrontMCP answers `initialize` itself, so the server records the negotiated version and the client's capabilities from that answer.
- `tools/call` keeps v1's checks, so a task-augmented call returns its `CreateTaskResult`; `CallToolResult.structuredContent` stays an object, and `ToolSchema` requires object property schemas.
- `McpError` keeps v1's `MCP error <code>: ` message and matches any v2 `ProtocolError`. A server request that times out or loses its connection fails with `McpError(-32001/-32000)`, and a refused Streamable HTTP request carries its HTTP status as `http.status`.
- A missing resource answers `-32002` on 2025-era sessions (v2 sends `-32602`, the 2026-07-28 code), and the client keeps the server's code.
- `StdioServerTransport` stays open when stdin ends, so a request still in flight is answered. Browser builds validate with v2's `@cfworker/json-schema` validator instead of its Ajv build.

## Contributing

Source: [`libs/protocol`](https://github.com/agentfront/frontmcp/tree/main/libs/protocol). Issues and pull requests are welcome; see [CONTRIBUTING.md](https://github.com/agentfront/frontmcp/blob/main/CONTRIBUTING.md).

Inside the monorepo, this is the only package that imports the MCP SDK packages (`@modelcontextprotocol/*`). Import MCP types from `@frontmcp/protocol` instead of the upstream package, and when a type you need is missing, re-export it from [`src/types.ts`](https://github.com/agentfront/frontmcp/blob/main/libs/protocol/src/types.ts) (or [`src/types-20260728.ts`](https://github.com/agentfront/frontmcp/blob/main/libs/protocol/src/types-20260728.ts) for the newer revision). That way, upgrading or replacing the upstream package touches only this package.

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/frontmcp/blob/main/LICENSE). The bundled MCP SDK is Apache-2.0 too (`dist/mcp/LICENSE`).
