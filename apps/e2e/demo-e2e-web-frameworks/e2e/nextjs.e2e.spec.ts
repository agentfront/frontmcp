/** Next.js: the route handlers are called with a `Request`, as the App Router calls a `route.ts` export. */
import * as resourceMetadata from '../src/nextjs/app/.well-known/oauth-protected-resource/mcp/route';
import * as mcpRoute from '../src/nextjs/app/mcp/[[...path]]/route';
import { describeRecipe } from './helpers/recipe-checks';

type RouteModule = Partial<Record<string, (request: Request) => Promise<Response>>>;

function routeModuleFor(pathname: string): RouteModule | undefined {
  if (pathname === '/mcp' || pathname.startsWith('/mcp/')) return mcpRoute;
  if (pathname === '/.well-known/oauth-protected-resource/mcp') return resourceMetadata;
  return undefined;
}

describeRecipe('Next.js', async (request) => {
  const methodHandler = routeModuleFor(new URL(request.url).pathname)?.[request.method];
  return methodHandler ? methodHandler(request) : new Response(null, { status: 404 });
});
