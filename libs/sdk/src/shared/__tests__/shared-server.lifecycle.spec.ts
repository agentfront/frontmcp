/**
 * How long a shared server counts as idle: a request a credential admitted keeps it busy until its handler settled and
 * its response closed, whichever comes last, on an `@HttpRoute` and on a route the host mounts.
 */
import { EventEmitter } from 'node:events';

import type { ServerRequest, ServerResponse } from '../../common';
import { wrapWithAuth, wrapWithIpFilter } from '../../server/custom-routes.helper';
import { SharedServerLifecycle } from '../shared-server.lifecycle';

/** A Node response that closes when the test says so. */
class FakeResponse extends EventEmitter {
  closed = false;

  close(): void {
    this.closed = true;
    this.emit('close');
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

const logger = { verbose: () => undefined } as never;
const authorized = { kind: 'authorized', authorization: { token: 't', user: { sub: 'ada' } } } as never;

describe('SharedServerLifecycle', () => {
  const later = () => Date.now() + 60_000;

  describe('on an @HttpRoute that is not public', () => {
    const routeRun = (response: FakeResponse) => ({
      rawInput: { request: { method: 'GET' }, response },
      state: { get: () => ({ auth: 'bearer' }) },
      respond: jest.fn(),
    });

    it('stays busy while the handler runs after its client went away, and is idle once it settled', () => {
      const lifecycle = new SharedServerLifecycle();
      const response = new FakeResponse();
      const run = routeRun(response);

      lifecycle.trackRouteRequest(run);
      response.close();
      expect(lifecycle.idleFor(later())).toBe(0);

      lifecycle.finishRouteHandler(run);
      expect(lifecycle.idleFor(later())).toBeGreaterThan(0);
    });

    it('stays busy while the response is open after the handler settled', () => {
      const lifecycle = new SharedServerLifecycle();
      const response = new FakeResponse();
      const run = routeRun(response);

      lifecycle.trackRouteRequest(run);
      lifecycle.finishRouteHandler(run);
      expect(lifecycle.idleFor(later())).toBe(0);

      response.close();
      expect(lifecycle.idleFor(later())).toBeGreaterThan(0);
    });
  });

  describe('on a route the host mounts with auth: true', () => {
    async function admit(lifecycle: SharedServerLifecycle, response: FakeResponse, verified: Promise<unknown>) {
      const handler = deferred();
      const started = deferred();
      const request = { method: 'GET', headers: {} } as unknown as ServerRequest;
      const route = wrapWithIpFilter(
        wrapWithAuth(
          async () => {
            started.resolve();
            await handler.promise;
          },
          () => verified as never,
          logger,
        ),
        async () => undefined,
      );
      const served = route(request, response as unknown as ServerResponse, () => undefined);
      lifecycle.trackHostRouteRequest({ rawInput: { request, response }, respond: jest.fn() });
      return { handler, started, served };
    }

    it('stays busy while the handler runs after its client went away, and is idle once it settled', async () => {
      const lifecycle = new SharedServerLifecycle();
      const response = new FakeResponse();
      const { handler, started, served } = await admit(lifecycle, response, Promise.resolve(authorized));
      await started.promise;

      response.close();
      expect(lifecycle.idleFor(later())).toBe(0);

      handler.resolve();
      await served;
      await Promise.resolve();
      expect(lifecycle.idleFor(later())).toBeGreaterThan(0);
    });

    it('is idle once the handler settled when the client went away before its auth admitted it', async () => {
      const lifecycle = new SharedServerLifecycle();
      const response = new FakeResponse();
      const verification = deferred();
      const verified = verification.promise.then(() => authorized);
      const { handler, started, served } = await admit(lifecycle, response, verified);

      response.close();
      verification.resolve();
      await started.promise;
      handler.resolve();
      await served;
      await Promise.resolve();

      expect(lifecycle.idleFor(later())).toBeGreaterThan(0);
    });
  });
});
