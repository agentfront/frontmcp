import { FrontMcp } from '@frontmcp/sdk';

import { serverConfig } from './config.js';

const rawPort = parseInt(process.env['PORT'] ?? '3118', 10);
const port = Number.isFinite(rawPort) && rawPort > 0 ? rawPort : 3118;

@FrontMcp({
  ...serverConfig,
  http: { port },
  // `register_job` and `register_workflow` are served only when JOBS_ALLOW_DYNAMIC_REGISTRATION=true
  jobs: { ...serverConfig.jobs, allowDynamicRegistration: process.env['JOBS_ALLOW_DYNAMIC_REGISTRATION'] === 'true' },
})
export default class Server {}

export { serverConfig } from './config.js';
