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
body limits, timeouts), and `options` on top. The package also exports `ExpressHostAdapter`, and the
`UserContentListener` that serves `http.userContent`: a server that sets `http.userContent` installs this package and
`express` too.

From 2.0 the built-in `node:http` host serves every server that sets no `hostFactory`. Installing this package alone
changes nothing: `hostFactory: expressHost()` is how a server opts in to Express. On it, `getHandler()` returns the
Express app, and `handler` routes get Express's `req` and `res` (`res.sendFile()`, `res.cookie()`, `req.ip`, ...).

Apache-2.0
