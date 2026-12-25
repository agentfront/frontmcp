import { listWebMcpTools } from '@frontmcp/plugin-webmcp';

import { createShopServer } from './server';

// Prints the tools the page offers to an agent, without a browser. Run it from the repository's root:
// NODE_ENV=development yarn tsx --tsconfig tsconfig.base.json plugins/plugin-webmcp/examples/basic/list-tools.ts
listWebMcpTools((modelContext) => createShopServer({ modelContext })).then(
  (tools) => console.log(JSON.stringify(tools, null, 2)),
  (error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  },
);
