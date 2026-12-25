import 'reflect-metadata';

import { FrontMcp } from '@frontmcp/sdk';

import { OrdersApp } from './app';

// Run it from the repository's root:
// NODE_ENV=development yarn tsx --tsconfig tsconfig.base.json plugins/plugin-result-handles/examples/basic/server.ts
// Without a sign-in, a handle belongs to a session. MCP 2026-07-28 has none: there an anonymous caller gets the whole
// answer, so set `auth` to sign callers in.
@FrontMcp({
  info: { name: 'result-handles-example', version: '1.0.0' },
  apps: [OrdersApp],
  auth: { mode: 'public' },
})
export default class Server {}
