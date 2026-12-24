---
name: run-inside-nestjs
description: Serve a FrontMCP server from a NestJS application with @frontmcp/nestjs, on Express or Fastify, and move a server from @rekog/mcp-nest or @nestjs/mcp
---

# Run FrontMCP Inside NestJS

`@frontmcp/nestjs` serves a FrontMCP server from the HTTP server of a Nest application, next to its controllers, on
Nest's Express and Fastify platforms. The MCP endpoint (Streamable HTTP, sessions and HTTP+SSE for older clients, the
stateless `2026-07-28` revision), FrontMCP's OAuth and discovery routes, its `http.routes` and its auth are all served.
Nest's dependency injection and FrontMCP's stay separate; a Nest provider is handed to FrontMCP as a value.

## When to Use This Skill

### Must Use

- Adding an MCP server to an existing Nest application without a second process or port
- Moving a server from `@rekog/mcp-nest` or `@nestjs/mcp` to FrontMCP

### Recommended

- A tool needs a service the Nest application already builds (a repository, a client, a config)
- The Nest application already runs behind the load balancer, TLS and deployment the MCP server should share

### Skip When

- The MCP server is a service of its own: deploy it alone (see `deploy-to-node`)
- The server is called in process only (see `build-for-sdk`)

## Mount the server

```bash
npm i @frontmcp/nestjs @frontmcp/sdk
```

```typescript
import { Module } from '@nestjs/common';

import { FrontMcpModule } from '@frontmcp/nestjs';

import { OrdersApp } from './mcp/orders.app';

@Module({
  imports: [
    FrontMcpModule.forRoot({
      server: {
        info: { name: 'orders', version: '1.0.0' },
        apps: [OrdersApp],
        http: { entryPath: '/mcp' },
      },
    }),
  ],
})
export class AppModule {}
```

`main.ts` stays as it is (`NestFactory.create(AppModule)`, or with `new FastifyAdapter()`, then `app.listen(3000)`). The
MCP endpoint is `http://localhost:3000/mcp`.

| Option   | Description                                                                                                                                                                                                        |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `server` | The FrontMCP config, as `@FrontMcp()` takes it. Pass the object, not a `@FrontMcp` class: the decorator starts a server of its own.                                                                                |
| `paths`  | The path prefixes Nest hands to FrontMCP. Default: `http.entryPath`, `/.well-known`, `/oauth`, and each `http.routes` path up to its first parameter (`/files/:id` gives `/files`). Every other path stays Nest's. |

- `http.entryPath` is required (or `paths`): a FrontMCP path of `/` would take every request of the application, and
  the module refuses it at startup. So is an `http.routes` path that starts with a parameter (`/:slug`).
- FrontMCP's `/health` and `/metrics` stay Nest's unless `paths` lists them, so an application keeps its own health check.
- The module mounts while `NestFactory.create()` builds the providers: before Nest's body parser, before middleware
  that `main.ts` adds with `app.use()`, and before Nest's routing. Nest's body parser would otherwise read the request
  body first: FrontMCP would get an empty body, and any MCP request over Nest's 100kb JSON limit would be refused.
- Nest's guards, interceptors, pipes, exception filters, `app.use()` middleware, `app.enableCors()` and
  `app.setGlobalPrefix()` don't apply to FrontMCP's paths. Configure FrontMCP's own: `http.cors`,
  `http.securityHeaders`, `throttle`, `auth`, and `http.entryPath` for the prefix.
- With `app.listen(3000, '127.0.0.1')` FrontMCP's paths answer `localhost`, `127.0.0.1` and `[::1]` only (since 2.0).
  Behind a proxy on the same machine that passes the public name on, set `FRONTMCP_PUBLIC_URL` or `allowedHosts` (see
  "DNS Rebinding Protection" in `configure-http`).
- On Express, Nest's app adds `X-Powered-By: Express` before FrontMCP answers; turn it off with
  `app.getHttpAdapter().getInstance().disable('x-powered-by')`.
- `app.close()` shuts the FrontMCP server down in `beforeApplicationShutdown`, before Nest closes the HTTP server: its
  providers' `onShutdown()` hooks run. Call `app.enableShutdownHooks()` for Nest to close on SIGTERM. Outside Nest,
  the listener `FrontMcpInstance.createRequestListener()` returns has `close()`, which does the same.
- Sessions live in memory by default. Behind several instances, keep them in Redis (see `configure-session`).
- Supported: `@nestjs/common` and `@nestjs/core` 11 and 12; the e2e suite runs on 12 with Express and Fastify.

## Hand a Nest provider to a FrontMCP tool

`forRootAsync()` builds the options from Nest providers. Register each one in FrontMCP as a value, under its class:

```typescript
import { Module } from '@nestjs/common';

import { FrontMcpModule } from '@frontmcp/nestjs';

import { OrdersApp } from './mcp/orders.app';
import { OrdersModule } from './orders/orders.module';
import { OrdersService } from './orders/orders.service';

@Module({
  imports: [
    OrdersModule,
    FrontMcpModule.forRootAsync({
      imports: [OrdersModule],
      inject: [OrdersService],
      useFactory: (orders: OrdersService) => ({
        server: {
          info: { name: 'orders', version: '1.0.0' },
          apps: [OrdersApp],
          providers: [{ provide: OrdersService, useValue: orders }],
          http: { entryPath: '/mcp' },
        },
      }),
    }),
  ],
})
export class AppModule {}
```

```typescript
import { z } from 'zod';

import { Tool, ToolContext } from '@frontmcp/sdk';

import { OrdersService } from '../orders/orders.service';

@Tool({
  name: 'find-order',
  description: 'Find an order by its id',
  inputSchema: { orderId: z.string() },
})
export default class FindOrderTool extends ToolContext {
  async execute({ orderId }: { orderId: string }) {
    return this.get(OrdersService).findById(orderId);
  }
}
```

- The instance is Nest's: FrontMCP holds the same object and never builds another. A request-scoped Nest provider
  can't be handed over; use a FrontMCP provider with `ProviderScope.CONTEXT` (see `create-provider`).
- FrontMCP calls a held value's `onBootstrap()`, `onReady()` and `onShutdown()` methods by name. Wrap a Nest service
  that has a method with one of those names in a FrontMCP provider class.
- `FRONTMCP_REQUEST_LISTENER` injects the Node request listener the module mounted.

## From `@rekog/mcp-nest`

`@rekog/mcp-nest` 1.x configures `McpModule.forRoot()` and puts tools on `@Injectable()` providers. 2.x (2.0 and later)
replaces the module with `new McpStrategy({...})`, a microservice strategy, and `@McpController()` classes, and moves
the authorization server to `@rekog/mcp-nest-auth`.

| `@rekog/mcp-nest`                                                                                    | FrontMCP                                                                                                                             |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `McpModule.forRoot({ name, version })` (1.x); `new McpStrategy({ name, version, transports })` (2.x) | `FrontMcpModule.forRoot({ server: { info: { name, version }, apps } })`                                                              |
| `mcpEndpoint`, `apiPrefix` (1.x); `new StreamableHttpTransport({ endpoint })` (2.x)                  | `http.entryPath`                                                                                                                     |
| `transport: [McpTransportType.SSE, ...]`, `streamableHttp.statelessMode` (1.x); `statefulMode` (2.x) | Sessions, HTTP+SSE and `2026-07-28` on one endpoint by default; `transport.protocol` presets (see `configure-transport`)             |
| `@Tool({ name, description, parameters: z.object({...}) })` on a provider method                     | `@Tool({ name, description, inputSchema: {...} })` on a class that extends `ToolContext`                                             |
| `@Resource({ uri, name, mimeType })`, `@ResourceTemplate({ uriTemplate })`                           | `@Resource({ name, uri, mimeType })`, `@ResourceTemplate({ name, uriTemplate })` (see `create-resource`)                             |
| `@Prompt({ name, description, parameters })`                                                         | `@Prompt({ name, description, arguments: [...] })` (see `create-prompt`)                                                             |
| `context.reportProgress({ progress, total })`, `context.log.info(...)`                               | `this.progress(progress, total, message)`, `this.notify(message, 'info')`                                                            |
| `context.mcpServer.server.elicitInput(...)`                                                          | `this.elicit(message, schema)`, with `elicitation: { enabled: true }`                                                                |
| `McpModule.forFeature([...], 'server')`, several servers                                             | Several `@App` classes, `splitByApp`                                                                                                 |
| `McpAuthModule.forRoot({ provider: GitHubOAuthProvider, ... })` and `guards: [McpAuthJwtGuard]`      | `auth: { mode: 'local' }` (FrontMCP's own authorization server) or `mode: 'remote'` (one upstream IdP) (see `configure-auth-modes`)  |
| An external authorization server                                                                     | `auth: { mode: 'transparent', provider, expectedAudience }`                                                                          |
| `@ToolScopes(['orders:write'])`, `@ToolRoles(['admin'])`                                             | `authorities: { permissions: { all: ['orders:write'] } }`, `authorities: { roles: { any: ['admin'] } }` (see `frontmcp-authorities`) |
| `@PublicTool()` with `allowUnauthenticatedAccess: true`                                              | `auth.allowAnonymous: true`, with `authorities` on the tools that need a signed-in user                                              |
| `request.user` (1.x); `ctx.getUser()` (2.x)                                                          | `this.auth.user`, `this.auth.claims`                                                                                                 |

Before (1.x):

```typescript
@Injectable()
export class GreetingTool {
  @Tool({
    name: 'greeting-tool',
    description: 'Returns a greeting',
    parameters: z.object({ name: z.string().default('World') }),
  })
  async sayHello({ name }, context: Context) {
    await context.reportProgress({ progress: 50, total: 100 });
    return `Hello, ${name}!`;
  }
}
```

Before (2.x):

```typescript
@McpController()
export class GreetingController {
  @Tool({
    name: 'greeting-tool',
    description: 'Returns a greeting',
    parameters: z.object({ name: z.string().default('World') }),
  })
  async sayHello(@Payload() { name }: { name: string }, @Ctx() ctx: McpContext) {
    await ctx.reportProgress({ progress: 50, total: 100 });
    return { content: [{ type: 'text', text: `Hello, ${name}!` }] };
  }
}
```

After:

```typescript
@Tool({
  name: 'greeting-tool',
  description: 'Returns a greeting',
  inputSchema: { name: z.string().default('World') },
})
export default class GreetingTool extends ToolContext {
  async execute({ name }: { name: string }) {
    await this.progress(50, 100);
    return `Hello, ${name}!`;
  }
}

@App({ name: 'greetings', tools: [GreetingTool] })
export class GreetingApp {}
```

`McpModule.forRoot({ name: 'my-mcp-server', version: '1.0.0' })` with `providers: [GreetingTool]` becomes
`FrontMcpModule.forRoot({ server: { info: { name: 'my-mcp-server', version: '1.0.0' }, apps: [GreetingApp], http: { entryPath: '/mcp' } } })`.
In 2.x, drop `mcp.setHttpAdapter()`, `app.connectMicroservice({ strategy: mcp })` and `app.startAllMicroservices()` from
`main.ts`.

## From `@nestjs/mcp`

`@nestjs/mcp` (0.0.x) turns provider methods into tools, resources and prompts, runs each call through Nest's guards,
interceptors, pipes and filters, and serves `/mcp` statelessly. Its docs list what it does not have yet: sessions,
the HTTP+SSE transport, runtime registration, several servers in one application and request-scoped providers; and the
server verifies tokens without issuing them.

| `@nestjs/mcp`                                                                             | FrontMCP                                                                                                                                             |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `McpModule.forRoot({ name, version, instructions })`                                      | `FrontMcpModule.forRoot({ server: { info: { name, version }, instructions, apps } })`                                                                |
| `path` (default `'mcp'`)                                                                  | `http.entryPath: '/mcp'`                                                                                                                             |
| `@Tool({ name, description, inputSchema: z.object({...}), outputSchema, annotations })`   | `@Tool({ name, description, inputSchema: {...}, outputSchema, annotations })` on a `ToolContext` class                                               |
| `@Resource({ uri, ... })`, `@ResourceTemplate({ uriTemplate, ... })`                      | `@Resource({ name, uri })`, `@ResourceTemplate({ name, uriTemplate })`                                                                               |
| `@Prompt({ name, description, argsSchema })`                                              | `@Prompt({ name, description, arguments: [...] })`                                                                                                   |
| The `McpContext` argument: `ctx.reportProgress(progress, total, message)`, `ctx.authInfo` | `this.progress(progress, total, message)`, `this.context.authInfo`; identity in `this.auth`                                                          |
| `McpExecutionContext.create(context)` in a guard or an interceptor                        | A plugin hook, `ToolHook.Will('execute')` / `Did('execute')` (see `create-plugin-hooks`), or `authorities`                                           |
| `auth: { verifier, resource, authorizationServers }` with an `McpTokenVerifier`           | `auth: { mode: 'transparent', provider, expectedAudience }`: FrontMCP checks the JWT against the provider's JWKS, issuer and audience                |
| `scopes: ['orders:write']` on a decorator, `auth.requiredScopes`                          | `authorities: { permissions: { all: ['orders:write'] } }` with `authorities.claimsMapping.permissions: 'scope'`; `auth.requiredScopes` (transparent) |
| `http.legacy: 'stateless'`                                                                | Sessions for older clients and stateless `2026-07-28`, on one endpoint                                                                               |
| `app.get(McpStdioServer).listen()`                                                        | `FrontMcpInstance.runStdio(config)`                                                                                                                  |

What FrontMCP adds there: sessions and HTTP+SSE (`transport`), MCP Apps (`@Tool({ ui })`), an authorization server
(`auth.mode: 'local'` or `'remote'`), several servers (`splitByApp`), request-scoped providers
(`ProviderScope.CONTEXT`), and runtime registration (`server.registerTool()` on a `create()` server, not through this
module).

Before:

```typescript
@Injectable()
export class OrdersTools {
  constructor(private readonly orders: OrdersService) {}

  @Tool({
    name: 'change-address',
    description: 'Change the delivery address of an order',
    inputSchema: z.object({ orderId: z.string(), address: z.string().min(10) }),
    scopes: ['orders:write'],
  })
  async changeAddress({ orderId, address }: { orderId: string; address: string }, ctx: McpContext) {
    return this.orders.changeAddress(orderId, address, ctx.authInfo?.clientId);
  }
}
```

After:

```typescript
@Tool({
  name: 'change-address',
  description: 'Change the delivery address of an order',
  inputSchema: { orderId: z.string(), address: z.string().min(10) },
  authorities: { permissions: { all: ['orders:write'] } },
})
export default class ChangeAddressTool extends ToolContext {
  async execute({ orderId, address }: { orderId: string; address: string }) {
    return this.get(OrdersService).changeAddress(orderId, address, this.context.authInfo?.clientId);
  }
}
```

`OrdersService` reaches the tool through `forRootAsync()` and `useValue`, as above. The two decorators can run side by
side while you move: `McpModule` serves `/mcp`, so give FrontMCP another `http.entryPath` until the last tool moves.

## Not verified

- The `@nestjs/mcp` docs mention no MCP Apps; that it has none is inferred.
- `@rekog/mcp-nest` 1.x `context.log` usage is taken from its `Context` type, not from an example.
- `@rekog/mcp-nest` and `@nestjs/mcp` running side by side with this module was not tested.
- `@nestjs/common` and `@nestjs/core` 11: the module uses what Nest 11 has (`HttpAdapterHost`, `use()` before
  `init()` on both platforms), but the e2e suite runs on 12 only.

## Verification Checklist

- [ ] `http.entryPath` is set, and `paths` lists every FrontMCP path the clients call
- [ ] `initialize` and `tools/call` answer at the entry path; Nest's routes still answer
- [ ] An MCP request over 100kb succeeds (the body reached FrontMCP unread)
- [ ] Each Nest provider a tool needs is in `providers` with `useValue`

## Reference

- [`@frontmcp/nestjs`](https://github.com/agentfront/frontmcp/tree/main/libs/nestjs) and its e2e app, `apps/e2e/demo-e2e-nestjs`
- Related skills: `create-provider`, `configure-auth`, `configure-auth-modes`, `configure-transport`, `frontmcp-authorities`, `deploy-to-node`
