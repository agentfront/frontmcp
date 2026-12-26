import 'reflect-metadata';

import { FrontMcpInstance } from '@frontmcp/sdk';

import { billingApp } from './app';
import { startBillingApi } from './billing-api';

// Run it from the repository's root, with any token, which the example's API then takes:
// NODE_ENV=development BILLING_API_TOKEN=... yarn tsx --tsconfig tsconfig.base.json plugins/plugin-skilled-openapi/examples/basic/server.ts
async function main() {
  const token = process.env['BILLING_API_TOKEN'];
  const api = await startBillingApi(token ?? '');
  await FrontMcpInstance.bootstrap({
    info: { name: 'skilled-openapi-example', version: '1.0.0' },
    apps: [billingApp(api.url, token)],
    auth: { mode: 'public' },
  });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
