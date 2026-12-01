# @frontmcp/host-express

The Express HTTP host for [FrontMCP](https://frontmcp.dev) servers: Express middleware and Express-specific code in
`http.routes`, and an Express app from `getHandler()` for a serverless platform.

```bash
npm i @frontmcp/host-express express cors
```

```ts
import { expressHost } from '@frontmcp/host-express';

@FrontMcp({ info, apps, http: { hostFactory: expressHost() } })
export default class Server {}
```

`expressHost(options?)` builds the host with the options FrontMCP resolves for its built-in host (CORS, security,
body limits, timeouts), and `options` on top. The package also exports `ExpressHostAdapter` and `UserContentListener`.

In 1.x a server still falls back to Express by itself where it needs it, and says so once. From 2.0 the built-in
host serves every server, and installing this package is how a server opts in to Express.

Apache-2.0
