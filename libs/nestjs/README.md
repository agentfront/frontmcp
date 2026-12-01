# @frontmcp/nestjs

Serve a [FrontMCP](https://frontmcp.dev) server from a NestJS application, next to its controllers, on Nest's Express
or Fastify platform.

```bash
npm i @frontmcp/nestjs @frontmcp/sdk
```

```ts
import { Module } from '@nestjs/common';

import { FrontMcpModule } from '@frontmcp/nestjs';

@Module({
  imports: [
    FrontMcpModule.forRoot({
      server: { info: { name: 'orders', version: '1.0.0' }, apps: [OrdersApp], http: { entryPath: '/mcp' } },
    }),
  ],
})
export class AppModule {}
```

The module mounts the server while `NestFactory.create()` builds the providers, ahead of Nest's body parser, so
FrontMCP reads each request body itself. It hands FrontMCP the requests under `http.entryPath`, `/.well-known`,
`/oauth` and the `http.routes` paths (or the prefixes in `paths`), and every other request to Nest.

`FrontMcpModule.forRootAsync({ imports, inject, useFactory })` builds the options from Nest providers. Hand one to the
tools as `providers: [{ provide: OrdersService, useValue: orders }]`, and read it with `this.get(OrdersService)`.

Apache-2.0
