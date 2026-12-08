import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { FilesApp } from './apps/files';

const port = parseInt(process.env['PORT'] ?? '3117', 10);
const idpProviderUrl = process.env['IDP_PROVIDER_URL'];
const uploadTtl = process.env['FILES_UPLOAD_TTL'] ? Number(process.env['FILES_UPLOAD_TTL']) : undefined;

@FrontMcp({
  info: { name: 'Demo E2E Files', version: '0.1.0' },
  apps: [FilesApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: idpProviderUrl
    ? {
        mode: 'transparent',
        provider: idpProviderUrl,
        providerConfig: { name: 'mock-idp', dcrEnabled: false },
        expectedAudience: process.env['IDP_EXPECTED_AUDIENCE'] ?? idpProviderUrl,
        requiredScopes: [],
        allowAnonymous: false,
      }
    : { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  files: {
    maxInlineBytes: 64 * 1024,
    maxFileBytes: 2 * 1024 * 1024,
    ...(uploadTtl !== undefined && { uploadTtl }),
  },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
