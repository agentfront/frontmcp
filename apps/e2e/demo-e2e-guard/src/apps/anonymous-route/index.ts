import { App, HttpRoute, HttpRouteContext } from '@frontmcp/sdk';

/** A bearer route that also serves the anonymous callers public mode admits. */
@HttpRoute({ method: 'GET', path: '/status', auth: 'bearer', allowAnonymous: true })
class StatusRoute extends HttpRouteContext {
  handle() {
    return { ok: true };
  }
}

@App({
  name: 'anonymous-route',
  description: 'Guard E2E bearer route open to anonymous callers',
  routes: [StatusRoute],
})
export class AnonymousRouteApp {}
