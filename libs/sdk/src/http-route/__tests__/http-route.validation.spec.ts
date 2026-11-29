/** `@HttpRoute` metadata and the routes of a server are checked when the class is declared and when the server boots. */
import 'reflect-metadata';

import { App, HttpRoute, LogLevel, type FrontMcpConfigInput, type HttpRouteMetadata } from '../../common';
import { HttpRouteContext } from '../../common/interfaces/http-route.interface';
import {
  AuthConfigurationError,
  InvalidDecoratorMetadataError,
  InvalidHttpRouteError,
  InvalidPeopleAuthOptionsError,
} from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { ReservedRouteCollisionError } from '../../server/custom-routes.helper';

function routeClass(metadata: HttpRouteMetadata) {
  @HttpRoute(metadata)
  class Route extends HttpRouteContext {
    handle() {
      return 'ok';
    }
  }
  return Route;
}

function boot(routes: unknown[], config: Partial<FrontMcpConfigInput> = {}): Promise<FrontMcpInstance> {
  @App({ id: 'web', name: 'web', routes: routes as never })
  class WebApp {}
  return FrontMcpInstance.createForGraph({
    info: { name: 'routes', version: '1.0.0' },
    apps: [WebApp],
    logging: { level: LogLevel.Off },
    ...config,
  });
}

describe('@HttpRoute', () => {
  it.each([
    ['an unknown method', { method: 'TRACE', path: '/x' }, 'method'],
    ['a relative path', { method: 'GET', path: 'x' }, 'path'],
    ['a path with a query', { method: 'GET', path: '/x?y=1' }, 'path'],
    ['a path with a wildcard', { method: 'GET', path: '/files/*path' }, 'path'],
    ['a path with a regular-expression group', { method: 'GET', path: '/board/:id(\\d+)' }, 'path'],
    ['a path with an optional group', { method: 'GET', path: '/board{/:id}' }, 'path'],
    ['an unknown auth', { method: 'GET', path: '/x', auth: 'mcp' }, 'auth'],
    [
      'an SSE route on POST',
      { method: 'POST', path: '/x', sse: { store: { subscribe: () => () => undefined }, topics: ['t'] } },
      'sse',
    ],
    [
      'an SSE route with no topic',
      { method: 'GET', path: '/x', sse: { store: { subscribe: () => () => undefined }, topics: [] } },
      'sse.topics',
    ],
    [
      'an SSE route without a topic store',
      { method: 'GET', path: '/x', sse: { store: {}, topics: ['t'] } },
      'sse.store',
    ],
  ])('refuses %s', (_case, metadata, field) => {
    expect(() => routeClass(metadata as HttpRouteMetadata)).toThrow(
      expect.objectContaining({ constructor: InvalidDecoratorMetadataError, message: expect.stringContaining(field) }),
    );
  });

  it('refuses authorities on a route that is not a bearer route (#1362)', () => {
    expect(() => routeClass({ method: 'GET', path: '/x', authorities: 'admin' })).toThrow(
      expect.objectContaining({
        constructor: InvalidDecoratorMetadataError,
        message: expect.stringContaining("authorities need auth: 'bearer'"),
      }),
    );
  });

  it('refuses allowAnonymous on a route that is not a bearer route', () => {
    expect(() => routeClass({ method: 'GET', path: '/x', auth: 'public', allowAnonymous: true })).toThrow(
      expect.objectContaining({
        constructor: InvalidDecoratorMetadataError,
        message: expect.stringContaining("allowAnonymous needs auth: 'bearer'"),
      }),
    );
  });

  it('takes a bearer route with authorities (#1362)', () => {
    expect(() =>
      routeClass({ method: 'GET', path: '/x', auth: 'bearer', authorities: { roles: { any: ['admin'] } } }),
    ).not.toThrow();
  });

  it('refuses a class without handle()', () => {
    expect(() => HttpRoute({ method: 'GET', path: '/x' })(class NoHandle {} as never)).toThrow(
      InvalidDecoratorMetadataError,
    );
  });

  it('refuses an app route that is not a class', () => {
    expect(() => {
      @App({ name: 'bad', routes: [{ path: '/x' }] as never })
      class BadApp {}
      return BadApp;
    }).toThrow();
  });
});

describe('the routes of a server', () => {
  it('refuse a class that is not an @HttpRoute', async () => {
    await expect(boot([class Plain {}])).rejects.toThrow(InvalidHttpRouteError);
  });

  it.each(['people', 'subject'] as const)('refuse a %s route when http.auth.people is not set', async (auth) => {
    await expect(boot([routeClass({ method: 'GET', path: '/x', auth })])).rejects.toThrow(InvalidHttpRouteError);
  });

  describe("with auth: 'bearer' (#1362)", () => {
    const transparent = {
      auth: { mode: 'transparent', provider: 'https://idp.example.com', expectedAudience: 'https://mcp.example.com' },
    } as Partial<FrontMcpConfigInput>;
    const authorities = { claimsMapping: { roles: 'roles' }, profiles: { admin: { roles: { any: ['admin'] } } } };

    it('need no http.auth.people', async () => {
      const instance = await boot([routeClass({ method: 'GET', path: '/x', auth: 'bearer' })], transparent);

      expect(instance.getScopes()[0].httpRouteTable?.routes.map((route) => route.auth)).toEqual(['bearer']);
    });

    it('refuse authorities when no authorities engine enforces them', async () => {
      const route = routeClass({ method: 'GET', path: '/x', auth: 'bearer', authorities: 'admin' });

      await expect(boot([route], transparent)).rejects.toThrow(AuthConfigurationError);
    });

    it('refuse authorities that name a profile the server does not have', async () => {
      const route = routeClass({ method: 'GET', path: '/x', auth: 'bearer', authorities: 'owner' });

      await expect(boot([route], { ...transparent, authorities })).rejects.toThrow(
        expect.objectContaining({
          constructor: AuthConfigurationError,
          message: expect.stringContaining('HTTP route "GET /x": authorities'),
        }),
      );
    });

    it('keep the authorities a server enforces', async () => {
      const route = routeClass({ method: 'GET', path: '/x', auth: 'bearer', authorities: 'admin' });
      const instance = await boot([route], { ...transparent, authorities });

      expect(instance.getScopes()[0].httpRouteTable?.routes[0].authorities).toBe('admin');
    });

    it("warn that the server's public mode leaves a caller without a token it issued anonymous, with 401", async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await boot([routeClass({ method: 'GET', path: '/x', auth: 'bearer' })], { logging: { level: LogLevel.Warn } });

        expect(warn.mock.calls.flat().join('\n')).toContain(
          "HTTP route GET /x has auth: 'bearer', but the server's auth is in public mode",
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('warn that a route with allowAnonymous serves the anonymous callers the server admits', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await boot([routeClass({ method: 'GET', path: '/x', auth: 'bearer', allowAnonymous: true })], {
          auth: { ...transparent.auth, allowAnonymous: true },
          logging: { level: LogLevel.Warn },
        } as Partial<FrontMcpConfigInput>);

        expect(warn.mock.calls.flat().join('\n')).toContain('HTTP route GET /x has allowAnonymous: true');
      } finally {
        warn.mockRestore();
      }
    });

    it('keep allowAnonymous on the route', async () => {
      const route = routeClass({ method: 'GET', path: '/x', auth: 'bearer', allowAnonymous: true });
      const instance = await boot([route], transparent);

      expect(instance.getScopes()[0].httpRouteTable?.routes[0].allowAnonymous).toBe(true);
    });

    it('do not warn when the server verifies tokens', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await boot([routeClass({ method: 'GET', path: '/x', auth: 'bearer' })], {
          ...transparent,
          logging: { level: LogLevel.Warn },
        });

        expect(warn.mock.calls.flat().join('\n')).not.toContain("has auth: 'bearer'");
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('refuse an http.auth.people the server cannot use', async () => {
    await expect(
      boot([], { http: { auth: { people: { mode: 'loopback-token', codeTtlMs: 3_600_000 } } } }),
    ).rejects.toThrow(InvalidPeopleAuthOptionsError);
  });

  it('are public by default when http.auth.people is not set', async () => {
    const instance = await boot([routeClass({ method: 'GET', path: '/x' })]);

    expect(instance.getScopes()[0].httpRouteTable?.routes.map((route) => route.auth)).toEqual(['public']);
  });

  it('need a signed-in person by default when http.auth.people is set', async () => {
    const instance = await boot([routeClass({ method: 'GET', path: '/x' })], {
      http: { auth: { people: 'loopback-token' } },
    });
    const routes = instance.getScopes()[0].httpRouteTable?.routes ?? [];

    expect(routes.find((route) => route.path === '/x')?.auth).toBe('people');
  });

  it('refuse two routes on one method and path', async () => {
    await expect(
      boot([routeClass({ method: 'GET', path: '/x' }), routeClass({ method: 'GET', path: '/x/' })]),
    ).rejects.toThrow(InvalidHttpRouteError);
  });

  it('take a path function when the server starts, and check what it returns', async () => {
    const instance = await boot([routeClass({ method: 'GET', path: () => '/from-options' })]);

    expect(instance.getScopes()[0].httpRouteTable?.routes[0].path).toBe('/from-options');
    await expect(boot([routeClass({ method: 'GET', path: () => 'relative' })])).rejects.toThrow(InvalidHttpRouteError);
  });

  it.each([
    ['the legacy SSE path', { method: 'GET', path: '/sse' }],
    ['a discovery path', { method: 'GET', path: '/.well-known/thing' }],
    ['a POST on the MCP path', { method: 'POST', path: '/' }],
    ['a health probe', { method: 'GET', path: '/healthz' }],
  ] as const)('refuse %s', async (_case, metadata) => {
    await expect(boot([routeClass(metadata)])).rejects.toThrow(ReservedRouteCollisionError);
  });

  it('refuse an SSE route on the MCP path, where an EventSource reaches the MCP event stream', async () => {
    const sse = { store: { subscribe: () => () => undefined }, topics: ['t'] };

    await expect(boot([routeClass({ method: 'GET', path: '/', sse })])).rejects.toThrow(InvalidHttpRouteError);
  });

  it('build no route table when nothing declares a route', async () => {
    const instance = await boot([]);

    expect(instance.getScopes()[0].httpRouteTable).toBeUndefined();
  });
});
