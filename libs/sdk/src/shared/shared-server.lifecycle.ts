import { FlowHooksOf, httpRespond } from '../common';
import { onRouteRequestAdmitted, routeHandlerSettled } from '../server/custom-routes.helper';
import { SHARED_EXITING, SHARED_STATE_HEADER } from './shared-endpoint';

const { Will } = FlowHooksOf('http:request');
const RouteHook = FlowHooksOf('http:route');
const HostRouteHook = FlowHooksOf('http:ip-filter');

/**
 * The answer to a request that reaches a shared server once it is exiting: sent again, it reaches the next one. To an
 * identity challenge it carries the server's proof.
 */
export function exitingResponse(proof?: { proof: string; version: string }): ReturnType<typeof httpRespond.json> {
  return httpRespond.json(
    { error: 'the shared server is exiting', ...proof },
    { status: 503, headers: { 'retry-after': '1', connection: 'close', [SHARED_STATE_HEADER]: SHARED_EXITING } },
  );
}

/** The Node response of a request: it tells when the request is over, and can be cut off. */
interface TrackedResponse {
  once?(event: 'close', listener: () => void): unknown;
  destroy?(): unknown;
  readonly closed?: boolean;
}

/** The part of a route's run the lifecycle reads: its Node response, and how to answer. */
interface HttpRouteRun {
  readonly rawInput: { request?: { method?: string }; response?: TrackedResponse };
  respond(output: ReturnType<typeof httpRespond.json>): void;
}

/** The part of an `@HttpRoute`'s run the lifecycle reads besides: the route, and so whether it is public. */
interface HttpPageRun extends HttpRouteRun {
  readonly state: { get(key: 'route'): { auth?: string } | undefined };
}

/** The part of an `http:request` run the lifecycle reads: whether it is authorized, its method and Node response, and how to answer. */
interface HttpRequestRun extends HttpRouteRun {
  readonly state: { get(key: 'verifyResult'): { kind: string } | undefined };
}

/**
 * How long a shared server has gone without a request, and its exit: once asked to exit, it answers every new
 * request 503 with `x-frontmcp-shared-server: exiting`, so its sessions send it to the next server instead. Only a
 * request a credential admitted counts as activity, until its handler settled and its response closed: one that
 * carries the token, or one to a route that is not public once its auth admitted it (the token, or a signed-in
 * person). An identity challenge does not; the request that follows it does. A notification stream a session holds
 * open (its `GET`) keeps the server from being idle, and is cut off, not waited for, when the server exits; every route's request is waited for until its handler settled and
 * its response closed, its event streams included.
 */
export class SharedServerLifecycle {
  /** Every request in flight, which an exiting server waits for. */
  #inFlight = 0;
  /** The requests in flight that count as activity. */
  #active = 0;
  readonly #streams = new Set<TrackedResponse>();
  /** The `@HttpRoute` handlers running, each with what ends its activity. */
  readonly #routeHandlers = new WeakMap<object, () => void>();
  #lastActivity = Date.now();
  #exitReason: string | undefined;
  readonly #settledWaiters = new Set<() => void>();
  #resolveExit: (reason: string) => void = () => undefined;
  /** Resolves with the reason once the server is asked to exit. */
  readonly exiting = new Promise<string>((resolve) => {
    this.#resolveExit = resolve;
  });

  get isExiting(): boolean {
    return this.#exitReason !== undefined;
  }

  /** Ask the server to exit; the first reason wins. */
  exit(reason: string): void {
    if (this.#exitReason !== undefined) return;
    this.#exitReason = reason;
    this.#resolveExit(reason);
    for (const stream of this.#streams) stream.destroy?.();
  }

  /** How long no request that counts as activity has been in flight and no notification stream open, in ms. */
  idleFor(now = Date.now()): number {
    return this.#active > 0 || this.#streams.size > 0 ? 0 : now - this.#lastActivity;
  }

  /** Resolves once no request is in flight, or after `timeoutMs`. */
  settled(timeoutMs: number): Promise<void> {
    if (this.#inFlight === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.#settledWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.#settledWaiters.add(done);
    });
  }

  @Will('router')
  trackRequest(run: HttpRequestRun): void {
    if (run.state.get('verifyResult')?.kind !== 'authorized') return;
    if (this.isExiting) run.respond(exitingResponse());
    const { request, response } = run.rawInput;
    if (request?.method === 'GET' && typeof response?.once === 'function') {
      this.holdStream(response);
      return;
    }
    this.startRequest(response, true);
  }

  /** A request an `@HttpRoute` admitted, people pages included; one to a public route is no activity. */
  @RouteHook.Will('handle')
  trackRouteRequest(run: HttpPageRun): void {
    this.refuseWhenExiting(run);
    const active = run.state.get('route')?.auth !== 'public';
    this.startRequest(run.rawInput.response, active);
    this.#inFlight++;
    this.#routeHandlers.set(run, active ? this.holdActivity() : () => undefined);
  }

  /** The `@HttpRoute`'s handler settled, whatever its outcome. */
  @RouteHook.Finally('handle')
  finishRouteHandler(run: HttpRouteRun): void {
    const endActivity = this.#routeHandlers.get(run);
    if (!endActivity) return;
    this.#routeHandlers.delete(run);
    endActivity();
    this.finishRequest();
  }

  /** A request to a route the host mounts (`http.routes`, channel webhooks): activity once an `auth: true` route admitted it. */
  @HostRouteHook.Will('checkIpFilter')
  trackHostRouteRequest(run: HttpRouteRun): void {
    this.refuseWhenExiting(run);
    const { request, response } = run.rawInput;
    this.startRequest(response, false);
    const handled = request && routeHandlerSettled(request);
    if (!request || !handled) return;
    onRouteRequestAdmitted(request, () => {
      this.startRequest(response, true, false);
      void handled.then(this.holdActivity());
    });
    this.#inFlight++;
    void handled.then(() => this.finishRequest());
  }

  private refuseWhenExiting(run: HttpRouteRun): void {
    if (this.isExiting) run.respond(exitingResponse());
  }

  /** Count a request in flight until its response closed: as activity when `active`, and waited for at exit when `waited`. */
  private startRequest(response: TrackedResponse | undefined, active: boolean, waited = true): void {
    if (waited) this.#inFlight++;
    const endActivity = active ? this.holdActivity() : () => undefined;
    const finish = (): void => {
      endActivity();
      if (waited) this.finishRequest();
    };
    if (typeof response?.once === 'function' && response.closed !== true) response.once('close', finish);
    else finish();
  }

  /** Count activity until the function returned is called, once. */
  private holdActivity(): () => void {
    this.#active++;
    this.#lastActivity = Date.now();
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.#active--;
      this.#lastActivity = Date.now();
    };
  }

  /** Keep a session's notification stream until it closes: it is activity, but no request to wait for at exit. */
  private holdStream(stream: TrackedResponse): void {
    this.#streams.add(stream);
    stream.once?.('close', () => {
      this.#streams.delete(stream);
      this.#lastActivity = Date.now();
    });
  }

  private finishRequest(): void {
    this.#inFlight--;
    if (this.#inFlight > 0) return;
    for (const done of [...this.#settledWaiters]) done();
  }
}
