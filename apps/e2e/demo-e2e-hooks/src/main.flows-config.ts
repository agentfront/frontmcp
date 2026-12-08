/** A server that registers custom flows in its config: one in `@FrontMcp({ flows })`, one in `@App({ flows })`. */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { DeskApp, DeskDirectory, StatusPageFlow } from './apps/flows-config';

const port = parseInt(process.env['PORT'] ?? '3123', 10);

@FrontMcp({
  info: { name: 'Demo E2E Flows Config', version: '0.1.0' },
  apps: [DeskApp],
  flows: [StatusPageFlow],
  providers: [{ name: 'ServerDeskDirectory', provide: DeskDirectory, useValue: new DeskDirectory('server') }],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
})
export default class Server {}
