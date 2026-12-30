// The e2e config with `skillsConfig.audit` on, its records kept in memory and served on GET /test/audit-records
// (e2e/skill-audit.e2e.spec.ts).
// The store comes from the old name of the package, so this server mixes both names
import { MemoryAuditStore } from '@frontmcp/adapters/skills';
import { FrontMcp, type ServerRequest, type ServerResponse } from '@frontmcp/sdk';
import { Hs256AuditSigner } from '@frontmcp/skill-bundles';

import { serverConfig } from './config';

const port = parseInt(process.env['PORT'] ?? '3107', 10);

// `FrontMcpMetadata` is not exported from the SDK barrel; the decorator's parameter type stands in for it.
type FrontMcpInput = Parameters<typeof FrontMcp>[0];

const store = new MemoryAuditStore();

@FrontMcp({
  ...serverConfig,
  skillsConfig: {
    enabled: true,
    audit: {
      enabled: true,
      signer: new Hs256AuditSigner('skilled-openapi-e2e-audit-signing-secret', 'e2e-audit'),
      store,
      subjectMode: 'plain',
    },
  },
  http: {
    port,
    routes: [
      {
        method: 'GET',
        path: '/test/audit-records',
        handler: async (_req: ServerRequest, res: ServerResponse) => {
          res.status(200).json(await store.read());
        },
      },
    ],
  },
} as unknown as FrontMcpInput)
export default class AuditServer {}
