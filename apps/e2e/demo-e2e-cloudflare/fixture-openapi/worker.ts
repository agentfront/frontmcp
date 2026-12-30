import 'reflect-metadata';

import { OpenapiAdapter } from '@frontmcp/adapters';
import { createEdgeMcp } from '@frontmcp/edge';
import { App } from '@frontmcp/sdk';

@App({
  id: 'orders',
  name: 'Orders',
  adapters: [
    OpenapiAdapter.init({
      name: 'orders',
      url: 'https://docs.example.com/openapi.json',
      baseUrl: 'https://api.example.com',
      polling: { enabled: true, intervalMs: 100 },
      loadOptions: { refResolution: { allowedProtocols: ['https'] } },
    }),
  ],
})
class OrdersApp {}

const mcp = createEdgeMcp({
  info: { name: 'openapi-fixture', version: '1.0.0' },
  apps: [OrdersApp],
  auth: { mode: 'public' },
});

export default mcp;
