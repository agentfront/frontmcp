import { requireOptionalModule } from '@frontmcp/utils';

import type { ExpressHostModule } from './host-kit';
import { optionalPackage } from './optional-package';

/** `@frontmcp/host-express` when it is installed: under `future.builtInHost`, installing it opts in to Express. */
export function installedExpressHost(): Pick<ExpressHostModule, 'ExpressHostAdapter'> | undefined {
  return optionalPackage(
    () => requireOptionalModule('@frontmcp/host-express', () => require('@frontmcp/host-express') as ExpressHostModule),
    '@frontmcp/host-express',
  );
}
