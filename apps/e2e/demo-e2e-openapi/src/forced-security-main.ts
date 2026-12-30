/** An OpenAPI 3.2 document with no security of its own, given the Bearer scheme by `forceJwtSecurity`. */
import type { OAS32 } from 'openapi-spec';

import { forceJwtSecurity, OpenapiAdapter } from '@frontmcp/adapter-openapi';
import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '3126', 10);
const apiBaseUrl = process.env['OPENAPI_BASE_URL'] ?? 'http://localhost:3000';
const staticJwt = process.env['STATIC_AUTH_JWT'] ?? '';

const ok = { '200': { description: 'OK' } };

const searchSpec: OAS32.OpenAPIObject = {
  openapi: '3.2.0',
  info: { title: 'Search API', version: '1.0.0' },
  paths: {
    '/items': {
      get: { operationId: 'listItems', responses: ok },
      query: { operationId: 'searchItems', responses: ok },
      additionalOperations: { PURGE: { operationId: 'purgeItems', responses: ok } },
    },
  },
};

@App({
  name: 'Forced-Security',
  description: 'OpenAPI 3.2 operations with a forced Bearer scheme',
  adapters: [
    OpenapiAdapter.init({
      name: 'search-api',
      spec: forceJwtSecurity(searchSpec),
      baseUrl: apiBaseUrl,
      staticAuth: { jwt: staticJwt },
    }),
  ],
})
class ForcedSecurityApp {}

@FrontMcp({
  info: { name: 'Demo E2E OpenAPI Forced Security', version: '0.1.0' },
  apps: [ForcedSecurityApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'public',
    sessionTtl: 3600,
    anonymousScopes: ['anonymous'],
  },
  transport: {
    protocol: { json: true, legacy: true, strictSession: false },
  },
})
export default class Server {}
