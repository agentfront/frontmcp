import 'reflect-metadata';

import { FrontMcp } from '@frontmcp/sdk';

import { appsFrom, authFrom } from '../../../demo-e2e-enterprise-auth/src/mcp-server/options';

@FrontMcp({
  info: { name: 'cf-enterprise-auth-fixture', version: '1.0.0' },
  apps: appsFrom(process.env),
  http: { entryPath: '/mcp' },
  tasks: { enabled: false },
  auth: authFrom(process.env),
})
class CfEnterpriseAuthServer {}

export default CfEnterpriseAuthServer;
