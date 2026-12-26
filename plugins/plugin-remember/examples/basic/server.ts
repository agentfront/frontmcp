import 'reflect-metadata';

import { FrontMcp } from '@frontmcp/sdk';

import { PreferencesApp } from './app';

// Run it from the repository's root:
// NODE_ENV=development yarn tsx --tsconfig tsconfig.base.json plugins/plugin-remember/examples/basic/server.ts
// Without a sign-in, a caller is told apart by its session. MCP 2026-07-28 has none: there the tools refuse an anonymous
// caller, so set `auth` to sign callers in.
@FrontMcp({
  info: { name: 'remember-example', version: '1.0.0' },
  apps: [PreferencesApp],
  auth: { mode: 'public' },
})
export default class Server {}
