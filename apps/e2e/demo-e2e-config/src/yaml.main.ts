import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { YamlConfigApp } from './apps/yaml';

const port = parseInt(process.env['PORT'] ?? '3119', 10);

/** A ConfigPlugin with `loadYaml: true`, for how config.yml loads. */
@FrontMcp({
  info: { name: 'Demo E2E Config YAML', version: '0.1.0' },
  apps: [YamlConfigApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
