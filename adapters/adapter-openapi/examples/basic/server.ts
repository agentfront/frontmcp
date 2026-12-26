import 'reflect-metadata';

import { FrontMcpInstance } from '@frontmcp/sdk';

import { ordersApp } from './app';
import { startOrdersApi } from './orders-api';

// Run it from the repository's root, with any key, which the example's API then takes:
// NODE_ENV=development ORDERS_API_KEY=... yarn tsx --tsconfig tsconfig.base.json adapters/adapter-openapi/examples/basic/server.ts
async function main() {
  const apiKey = process.env['ORDERS_API_KEY'];
  const api = await startOrdersApi(apiKey ?? '');
  await FrontMcpInstance.bootstrap({
    info: { name: 'openapi-example', version: '1.0.0' },
    apps: [ordersApp(api.url, apiKey)],
    auth: { mode: 'public' },
  });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
