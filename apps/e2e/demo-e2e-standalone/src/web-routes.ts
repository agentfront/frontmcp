import { type HttpRouteConfig } from '@frontmcp/sdk';

/** Web-standard routes (#1583), served by `main-web-routes.ts` on Node and by the e2e spec's fetch handler. */
export const webRoutes: HttpRouteConfig[] = [
  { method: 'GET', path: '/web/status', fetch: () => Response.json({ ok: true }) },
  {
    method: 'GET',
    path: '/web/files/:id',
    fetch: (request, { params }) => {
      const url = new URL(request.url);
      return Response.json({ id: params['id'], path: url.pathname, search: url.search });
    },
  },
  {
    method: 'POST',
    path: '/web/echo',
    fetch: (request) =>
      new Response(request.body, { headers: { 'content-type': request.headers.get('content-type') ?? 'text/plain' } }),
  },
  {
    method: 'POST',
    path: '/web/size',
    fetch: async (request) => Response.json({ size: (await request.arrayBuffer()).byteLength }),
  },
];
