// The Express host: Express middleware and routes, and the Express app from `getHandler()` (#1582).
import * as http from 'node:http';

import cors from 'cors';
import express from 'express';

import {
  hostKit,
  HostServerAdapter,
  type HostAdapterOptions,
  type HttpMethod,
  type ServerRequest,
  type ServerRequestHandler,
  type ServerResponse,
} from '@frontmcp/sdk';

import { expressCharsetGate } from './charset.gate';
import { utf8JsonParser } from './utf8-json.parser';

const {
  answerRequestError,
  applyMachineIdHeader,
  corsOriginInTime,
  DEFAULT_EXPRESS_BODY_LIMIT,
  HttpListener,
  isJson,
  isUrlencoded,
  joinSmallPieces,
  keepBodyBytes,
  keepPeerAddress,
  markCorsPreflight,
  pendingBodiesOf,
  planHostValidation,
  requestTimeouts,
  resolveSecurityHeaders,
  SERVER_DRAIN_MS,
  withRequestTimeouts,
} = hostKit();

type HostPlan = NonNullable<ReturnType<typeof planHostValidation>>;
type HostValidation = HostPlan['initial'];
type DeriveHostValidation = HostPlan['derive'];
type RequestTimeouts = ReturnType<typeof requestTimeouts>;

/** The request body limit of the Express host when `http.bodyLimit` is not set. */
export { DEFAULT_EXPRESS_BODY_LIMIT };
export type ExpressHostAdapterOptions = HostAdapterOptions;

export class ExpressHostAdapter extends HostServerAdapter {
  private app = express();
  private router = express.Router();
  private prepared = false;
  private readonly timeouts: RequestTimeouts;
  private readonly listener = new HttpListener(() => this.createHttpServer(), 'Express');
  /** Active host-validation middleware, or undefined while nothing is enforced. */
  private hostValidation?: HostValidation;
  /** The rules of a request another server hands to this app, until this host listens itself. */
  private embeddedHostValidation?: HostValidation;
  /** Builds the derived allow-list, once this process commits to listening. */
  private deriveHostValidation?: DeriveHostValidation;

  constructor(options?: ExpressHostAdapterOptions) {
    super();
    this.timeouts = requestTimeouts(options);

    // Never advertise the framework, and send the security headers on every
    // response — including 4xx/5xx from the middleware below (host validation,
    // 413) — so they are installed first. A distributed instance names itself
    // on every response the same way (`X-FrontMCP-Machine-Id`, #665): health
    // probes, metrics, 404s and every MCP protocol revision included.
    this.app.disable('x-powered-by');
    const securityHeaders = resolveSecurityHeaders(options?.securityHeaders);
    this.app.use((req, res, next) => {
      keepPeerAddress(req);
      for (const [name, value] of Object.entries(securityHeaders)) res.setHeader(name, value);
      applyMachineIdHeader(res);
      next();
    });

    // CORS must run BEFORE the body parsers so the 413-on-too-large response
    // still carries `Access-Control-Allow-Origin` and friends. If CORS runs
    // after the parsers, body-parser's `entity.too.large` short-circuits to
    // our error handler before CORS ever sees the request — and browsers
    // refuse to surface the structured 413 body to JS (CodeRabbit on PR #422).
    // CORS middleware is only enabled when an explicit origin is provided —
    // prevents accidental enabling with `{ credentials: true }` alone.
    const corsOptions = options?.cors && { ...options.cors, origin: corsOriginInTime(options.cors.origin) };
    const corsEnabled = corsOptions?.origin !== undefined && corsOptions.origin !== false;
    if (corsEnabled) {
      const configuredCors = cors({
        origin: corsOptions.origin,
        credentials: corsOptions.credentials ?? false,
        maxAge: corsOptions.maxAge ?? 300,
      });
      const publicCorsPaths = new Set(options?.publicCorsPaths);
      // A preflight is passed on to the `http:request` flow, which answers it (#1842)
      this.app.use((req, res, next) => {
        if (publicCorsPaths.has(req.path)) return next();
        if (req.method !== 'OPTIONS') return configuredCors(req, res, next);
        markCorsPreflight(req, corsOptions);
        next();
      });
    }

    // Host validation (DNS-rebinding protection, GHSA-mc9g-v2cp-vfff).
    //
    // Installed BEFORE the body parsers: a request whose Host this server does
    // not answer to is refused without buffering its body. It is also installed
    // before routing, so the MCP endpoint, the OAuth routes, the SSE transport
    // and any custom route are covered uniformly.
    this.installHostValidation(options);

    const jsonLimit = options?.bodyLimit ?? DEFAULT_EXPRESS_BODY_LIMIT;
    const formLimit = options?.urlencodedLimit ?? jsonLimit;
    const pendingBodies = pendingBodiesOf(options);
    if (pendingBodies) this.app.use(pendingBodies.begin);
    this.app.use(expressCharsetGate);
    this.app.use((req, _res, next) => {
      if (isUrlencoded(req) || isJson(req)) joinSmallPieces(req);
      next();
    });
    this.app.use(express.urlencoded({ extended: true, limit: formLimit, type: isUrlencoded, verify: keepBodyBytes }));
    this.app.use(utf8JsonParser(jsonLimit));
    this.app.use(express.json({ limit: jsonLimit, type: isJson, verify: keepBodyBytes }));
    if (pendingBodies) this.app.use(pendingBodies.end);
    // A body the parsers refuse is answered by `answerRequestError`, which `prepare()` adds after the routes.

    // When creating the HTTP(S) server that hosts /mcp:
    this.app.use((req, res, next) => {
      // Only set CORS-specific headers when CORS is enabled
      if (corsEnabled) {
        res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
      }
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      next();
    });
  }

  /**
   * Install DNS-rebinding protection.
   *
   * ON by default since v1.7.2 (BC-035). `allowedHosts` falls back to the names
   * this process actually answers to — the loopback aliases with and without
   * the bound port, the bound NIC address, and the configured issuer host —
   * whether or not `allowedOrigins` is set. On a loopback bind `allowedOrigins`
   * falls back to its own origins and the CORS list.
   *
   * Escape hatches, in precedence order: explicit
   * `security.dnsRebindingProtection.allowedHosts`, the
   * `FRONTMCP_ALLOWED_HOSTS` env var, or `enabled: false` to turn it off.
   */
  private installHostValidation(options?: ExpressHostAdapterOptions): void {
    const plan = planHostValidation(options);
    if (!plan) return;
    this.hostValidation = plan.initial;
    this.embeddedHostValidation = plan.embedded;
    this.deriveHostValidation = plan.derive;

    // Installed unconditionally so it keeps its place ahead of the body parsers;
    // it is inert until a rule set exists.
    this.app.use(((req, res, next) => {
      const validate = this.embeddedHostValidation ?? this.hostValidation;
      if (!validate) return next();
      return validate(req as never, res as never, next);
    }) as express.RequestHandler);
  }

  /**
   * Enable the DERIVED host allow-list. Called from `start()` only — see
   * `installHostValidation`.
   */
  private enableDerivedHostValidation(
    portOrSocketPath: number | string,
    bindAddress?: string,
    loopbackNames?: readonly string[],
  ): void {
    this.embeddedHostValidation = undefined;
    if (!this.deriveHostValidation) return;
    this.hostValidation =
      this.deriveHostValidation(portOrSocketPath, bindAddress, loopbackNames) ?? this.hostValidation;
  }

  /**
   * @internal Enforce the allow-list the node:http host derived for its listener, which serves the requests it
   * hands to this app (`NodeHttpHostAdapter`), instead of deriving (and warning) a second time.
   */
  adoptHostValidation(validate: HostValidation | undefined): void {
    this.hostValidation = validate;
    this.embeddedHostValidation = undefined;
    this.deriveHostValidation = undefined;
  }

  override loopbackNames(): readonly string[] | undefined {
    return this.listener.loopbackNames;
  }

  registerRoute(method: HttpMethod, path: string, handler: ServerRequestHandler) {
    this.router[method.toLowerCase()](path, this.enhancedHandler(handler));
  }

  registerMiddleware(entryPath: string, handler: ServerRequestHandler) {
    this.router.use(entryPath, this.enhancedHandler(handler));
  }

  /** Hands the rejection of a handler's promise to the error handlers, as Express 5 does and Express 4 does not. */
  private enhancedHandler(handler: ServerRequestHandler) {
    return (req: express.Request, res: express.Response, next: express.NextFunction): void => {
      Promise.resolve(handler(req as ServerRequest, res as ServerResponse, next)).catch((error: unknown) =>
        next(error || new Error('Rejected promise')),
      );
    };
  }

  /**
   * Prepares the Express app with routes but does NOT start the HTTP server.
   * Used for serverless deployments (Vercel, AWS Lambda, etc.)
   * This method is idempotent - safe to call multiple times.
   */
  prepare(): void {
    if (this.prepared) return;
    this.prepared = true;
    this.app.use('/', this.router);
    this.app.use(answerRequestError);
  }

  /**
   * Returns the Express app for serverless exports.
   * Automatically calls prepare() to ensure routes are registered.
   */
  getHandler(): express.Application {
    this.prepare();
    return this.app;
  }

  /** The Express app, which is a Node request listener. */
  override getRequestListener(): http.RequestListener {
    return this.getHandler();
  }

  private createHttpServer(): http.Server {
    return withRequestTimeouts(http.createServer(this.app), this.timeouts);
  }

  async start(portOrSocketPath: number | string, bindAddress?: string) {
    this.prepare();
    const listening = await this.listener.listen(
      portOrSocketPath,
      bindAddress,
      (boundPortOrSocketPath, boundAddress, loopbackNames) =>
        this.enableDerivedHostValidation(boundPortOrSocketPath, boundAddress, loopbackNames),
      this.startupLog,
    );
    // A start that stop() cancelled keeps the derivation for the next one.
    if (listening) this.deriveHostValidation = undefined;
  }

  /**
   * Stop accepting connections, close those with nothing left to answer, and give requests in
   * flight `drainMs` to finish before closing what is left (SSE streams never finish) (#712).
   */
  override async stop(drainMs = SERVER_DRAIN_MS): Promise<void> {
    await this.listener.close(drainMs);
  }
}
