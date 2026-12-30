// An adapter with a spec on disk whose operations need several credentials, one of them a cookie (e2e/openapi-request.e2e.spec.ts).
import { OpenapiAdapter } from '@frontmcp/adapters';
import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';

@App({
  name: 'Requests',
  adapters: [
    OpenapiAdapter.init({
      name: 'requests',
      url: process.env['OPENAPI_SPEC_URL'] ?? './openapi.json',
      baseUrl: process.env['OPENAPI_BASE_URL'] ?? 'http://127.0.0.1:9',
      staticAuth: { apiKeys: { sid: 'made-up==' } },
      requireAllCredentials: true,
      rawCookieCredentials: true,
    }),
  ],
})
class RequestsApp {}

@FrontMcp({
  info: { name: 'Demo E2E OpenAPI Requests', version: '0.1.0' },
  apps: [RequestsApp],
  logging: { level: LogLevel.Warn },
  http: { port: parseInt(process.env['PORT'] ?? '3125', 10) },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
