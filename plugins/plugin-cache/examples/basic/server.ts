import 'reflect-metadata';

import { FrontMcp } from '@frontmcp/sdk';

import { ShopApp } from './app';

// Run it from the repository's root:
// NODE_ENV=development yarn tsx --tsconfig plugins/plugin-cache/tsconfig.json plugins/plugin-cache/examples/basic/server.ts
@FrontMcp({
  info: { name: 'cache-example', version: '1.0.0' },
  apps: [ShopApp],
  auth: { mode: 'public' },
})
export default class Server {}
