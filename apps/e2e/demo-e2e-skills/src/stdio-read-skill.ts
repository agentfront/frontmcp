import { FrontMcpInstance } from '@frontmcp/sdk';

import { bakeryConfig } from './apps/bakery/bakery.config';

bakeryConfig()
  .then((config) => FrontMcpInstance.runStdio(config))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
