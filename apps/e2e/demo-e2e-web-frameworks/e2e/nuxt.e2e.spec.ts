/** Nuxt 3 and 4 (h3 1): the server route files answer through h3's router, on the paths Nitro gives their file names. */
import { createApp, createRouter, toWebHandler } from 'h3-v1';

import resourceMetadata from '../src/nuxt/server/routes/.well-known/oauth-protected-resource/mcp';
import mcpCatchAll from '../src/nuxt/server/routes/mcp/[...]';
import mcpIndex from '../src/nuxt/server/routes/mcp/index';
import { describeRecipe } from './helpers/recipe-checks';

const router = createRouter()
  .use('/mcp', mcpIndex)
  .use('/mcp/**', mcpCatchAll)
  .use('/.well-known/oauth-protected-resource/mcp', resourceMetadata);

describeRecipe('Nuxt', toWebHandler(createApp().use(router)));
