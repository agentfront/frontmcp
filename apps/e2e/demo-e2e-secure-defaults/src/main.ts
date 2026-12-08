/**
 * A server that writes `auth: { mode: 'public' }`: it starts in production too, with the default server-wide throttle
 * unless `THROTTLE_OFF` turns it off, `STORAGE_MEMORY` sets `storage.memory`, `EGRESS_ALLOW_PRIVATE` lets
 * `this.fetch()` reach private addresses, and `PROVIDER_ORIGIN` adds two auth providers, one listing that origin.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { SecureApp } from './apps/secure';

const port = parseInt(process.env['PORT'] ?? '50700', 10);
const providerOrigin = process.env['PROVIDER_ORIGIN'];

function bearerProvider(name: string, origins?: string[]) {
  return {
    name,
    scope: 'global' as const,
    loading: 'lazy' as const,
    factory: async () => ({ type: 'bearer' as const, token: `${name}-token` }),
    ...(origins && { origins }),
  };
}

@FrontMcp({
  info: { name: 'Demo E2E Secure Defaults', version: '0.1.0' },
  apps: [SecureApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
  ...(process.env['THROTTLE_OFF'] === 'true' && { throttle: { enabled: false } }),
  ...(process.env['EGRESS_ALLOW_PRIVATE'] === 'true' && { fetch: { egress: { allowPrivate: true } } }),
  ...(providerOrigin && {
    authProvidersVault: { providers: [bearerProvider('listed', [providerOrigin]), bearerProvider('unlisted')] },
  }),
  ...(process.env['STORAGE_MEMORY'] && {
    storage: { memory: process.env['STORAGE_MEMORY'] as 'warn' | 'acknowledged' | 'error' },
  }),
})
export default class Server {}
