import 'reflect-metadata';

import { FrontMcp } from '@frontmcp/sdk';

import { HelpDeskApp } from './app';

// Run it from the repository's root:
// NODE_ENV=development yarn tsx --tsconfig tsconfig.base.json plugins/plugin-approval/examples/basic/server.ts
@FrontMcp({
  info: { name: 'approval-example', version: '1.0.0' },
  apps: [HelpDeskApp],
  auth: { mode: 'public' },
  elicitation: { enabled: true }, // `approve_delete` asks the user
})
export default class Server {}
