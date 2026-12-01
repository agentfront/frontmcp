/** SvelteKit: the `+server.ts` handlers are called with a request event, as SvelteKit calls `fallback`. */
import * as resourceMetadata from '../src/sveltekit/src/routes/.well-known/oauth-protected-resource/mcp/+server';
import * as mcpEndpoint from '../src/sveltekit/src/routes/mcp/[...path]/+server';
import { describeRecipe } from './helpers/recipe-checks';

function endpointFor(pathname: string) {
  if (pathname === '/mcp' || pathname.startsWith('/mcp/')) return mcpEndpoint;
  if (pathname === '/.well-known/oauth-protected-resource/mcp') return resourceMetadata;
  return undefined;
}

describeRecipe('SvelteKit', async (request) => {
  const endpoint = endpointFor(new URL(request.url).pathname);
  return endpoint ? endpoint.fallback({ request }) : new Response(null, { status: 404 });
});
