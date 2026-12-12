/** Nitro 3 (h3 2): the route files answer through h3's router, on the paths Nitro gives their file names. */
import { H3 } from 'h3';

import resourceMetadata from '../src/nitro/routes/.well-known/oauth-protected-resource/mcp';
import mcpCatchAll from '../src/nitro/routes/mcp/[...]';
import mcpIndex from '../src/nitro/routes/mcp/index';
import { describeRecipe } from './helpers/recipe-checks';

const app = new H3()
  .all('/mcp', mcpIndex)
  .all('/mcp/**', mcpCatchAll)
  .all('/.well-known/oauth-protected-resource/mcp', resourceMetadata);

describeRecipe('Nitro 3', async (request) => app.fetch(request));
