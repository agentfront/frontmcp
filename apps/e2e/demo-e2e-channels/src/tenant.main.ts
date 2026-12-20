import { FrontMcp } from '@frontmcp/sdk';

import { serverConfig } from './config.js';

const rawPort = parseInt(process.env['PORT'] ?? '3121', 10);
const port = Number.isFinite(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 3121;

// The channels app on a server that reads each caller's tenant from its token
@FrontMcp({
  ...serverConfig,
  auth: { mode: 'local', tenant: 'org_id' },
  http: { port },
})
export default class TenantServer {}
