import 'reflect-metadata';

import { FrontMcp } from '@frontmcp/sdk';

import { HelpDeskApp } from './app';

// Run it from the repository's root:
// NODE_ENV=development yarn tsx --tsconfig tsconfig.base.json plugins/plugin-feature-flags/examples/basic/server.ts
@FrontMcp({
  info: { name: 'feature-flags-example', version: '1.0.0' },
  apps: [HelpDeskApp],
  auth: { mode: 'public' },
})
export default class Server {}
