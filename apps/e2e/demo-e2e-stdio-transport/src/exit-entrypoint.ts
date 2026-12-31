/** A server in a process where `process.exit()` never returns control and never ends it, as it can on Node 24. */
import 'reflect-metadata';

import { App, AsyncProvider, FrontMcp, LogLevel, ProviderScope } from '@frontmcp/sdk';

Object.assign(process, { exit: () => undefined });

const Settings = AsyncProvider({
  provide: Symbol('Settings'),
  name: 'settings',
  scope: ProviderScope.GLOBAL,
  useFactory: async () => {
    if (process.env['FAIL_START'] === '1') throw new Error('no settings');
    return {};
  },
});

@App({ id: 'exit', name: 'exit', providers: [Settings] })
class ExitApp {}

@FrontMcp({
  info: { name: 'Exit E2E', version: '0.1.0' },
  apps: [ExitApp],
  http: { port: 0 },
  logging: { level: LogLevel.Info },
})
export default class ExitServer {}
