import 'reflect-metadata';

import { createEdgeMcp } from '@frontmcp/edge';
import { AsyncProvider, ProviderScope, tool } from '@frontmcp/sdk';

/** What the server reads from a slow address before it serves its first request. */
class Catalog {
  constructor(readonly text: string) {}
}

const CatalogProvider = AsyncProvider({
  name: 'catalog',
  provide: Catalog,
  scope: ProviderScope.GLOBAL,
  useFactory: async () => new Catalog(await (await fetch(String(process.env['CATALOG_URL']))).text()),
});

const readCatalog = tool({ name: 'read_catalog', description: 'Read the catalog', inputSchema: {} })((_input, ctx) => ({
  text: ctx.get(Catalog).text,
}));

const mcp = createEdgeMcp({
  info: { name: 'shared-start-fixture', version: '1.0.0' },
  apps: [],
  tools: [readCatalog],
  providers: [CatalogProvider],
  auth: { mode: 'public' },
});

export default mcp;
