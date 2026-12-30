// server/adapters/node-http.host.adapter.ts
//
// The HTTP host of a server whose routes are all FrontMCP's own (#948): an Express app's request pipeline on
// node:http, without loading Express. A server that adds a route or middleware of its own, a request only Express
// parses the same way (a form body, a JSON body in another charset or compressed, a query string under Express 4),
// and the serverless handler all get the Express app as before, built the first time one needs it, and say so once.
// Without Express installed, or with `future.builtInHost`, the host is `native`: it serves everything itself (#1539).
import * as http from 'node:http';
import * as querystring from 'node:querystring';

import { type HttpMethod, type ServerRequestHandler } from '../../common';
import { HttpHostFeatureError } from '../../errors/transport.errors';
import { applyMachineIdHeader } from '../../ha/ha-headers';
import { resolveSecurityHeaders } from '../middleware/csp.middleware';
import { isSdkHttpHandler } from '../sdk-http-handler';
import { HostServerAdapter } from './base.host.adapter';
import type { ExpressHostAdapter } from './express.host.adapter';
import {
  answerRequestError,
  corsOriginInTime,
  DEFAULT_EXPRESS_BODY_LIMIT,
  HttpListener,
  isJson,
  isUrlencoded,
  isUtf8Json,
  planHostValidation,
  requestTimeouts,
  SERVER_DRAIN_MS,
  withRequestTimeouts,
  type DeriveHostValidation,
  type ExpressHostAdapterOptions,
  type HostValidation,
} from './host-adapter.shared';
import { ENTRIES_IN_2, EXPRESS_ROUTES_IN_2, HostNotices } from './host-notices';
import {
  bodyParserLimit,
  finalHandler,
  isRequestFinished,
  json,
  onRequestFinished,
  redirect,
  send,
  sendOptions,
  status,
  type ExpressFlavor,
} from './node-http/express-compat';
import { joinSmallPieces } from './node-http/joined-pieces';
import { bodyStream, clientError, readBody, type BodyError } from './node-http/read-body';
import { parseRequestUrl } from './node-http/request-url';
import {
  compileExpress4Path,
  compileExpress5Path,
  isSupportedPath,
  Router,
  type ErrorHandler,
  type NativeRequest,
  type NativeResponse,
  type NextFunction,
  type RequestHandler,
} from './node-http/router';
import { optionalPackage } from './optional-package';
import { pendingBodiesOf, type PendingBodies } from './pending-bodies';
import { keepBodyBytes, utf8JsonParserWith, type BodyReader } from './utf8-json.body';

export type { ExpressFlavor } from './node-http/express-compat';

type Registration =
  | { kind: 'route'; method: HttpMethod; path: string; handler: ServerRequestHandler }
  | { kind: 'middleware'; path: string; handler: ServerRequestHandler };

/** Whether this host answers a registration itself: FrontMCP's own handler, on a path its router matches as Express does. */
function servesNatively(registration: Registration): boolean {
  return isSdkHttpHandler(registration.handler) && isSupportedPath(registration.path);
}

/** type-is's `hasBody`: a request with a Transfer-Encoding or a numeric Content-Length. */
function hasBody(req: http.IncomingMessage): boolean {
  return req.headers['transfer-encoding'] !== undefined || !isNaN(req.headers['content-length'] as unknown as number);
}

/** http-errors' `createError(400, error)` on a read error: its own status (else 400), and `expose` below 500. */
function asReadError(error: BodyError): Error {
  let code: unknown = error.status || error.statusCode || 400;
  if (typeof code !== 'number' || (!http.STATUS_CODES[code] && (code < 400 || code >= 600))) code = 500;
  const statusCode = code as number;
  if (error.status !== statusCode || error.statusCode !== statusCode) {
    error.expose = statusCode < 500;
    error.status = error.statusCode = statusCode;
  }
  return error;
}

/** The charset parameter of a request's Content-Type, lower-cased; `utf-8` without one. */
function charsetOf(req: http.IncomingMessage): string {
  const match = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(req.headers['content-type'] ?? '');
  return match ? match[1].toLowerCase() : 'utf-8';
}

/**
 * body-parser 2's `raw()` read, for the bodies this host parses (`matches`), with body-parser's limit, errors,
 * draining and decoding of gzip, deflate and br; the others go to Express, or get 415 on a native host.
 */
function readBodyOf(limit: number | string, matches: (req: http.IncomingMessage) => boolean): BodyReader {
  const byteLimit = bodyParserLimit(limit);
  return (req, _res, next) => {
    const request = req as NativeRequest & { length?: unknown };
    if (isRequestFinished(req)) {
      next();
      return;
    }
    if (!('body' in request)) request.body = undefined;
    if (!hasBody(req) || !matches(req)) {
      next();
      return;
    }
    let stream: ReturnType<typeof bodyStream>;
    try {
      stream = bodyStream(req);
    } catch (error) {
      next(error);
      return;
    }
    joinSmallPieces(stream);
    const decoded = stream !== req;
    const length = decoded ? undefined : req.headers['content-length'];
    // body-parser's contentstream() sets the length on the request, and read() clears it again
    if (!decoded) {
      request.length = length;
      request.length = undefined;
    }
    readBody(stream, byteLimit, length, (error, body) => {
      if (error) {
        // Stop decoding at once: a body over the limit is not decoded any further
        if (decoded) {
          req.unpipe();
          stream.destroy();
        }
        const readError = asReadError(error);
        if (isRequestFinished(req)) {
          next(readError);
        } else {
          onRequestFinished(req, () => next(readError));
          req.resume();
        }
        return;
      }
      request.body = body;
      next();
    });
  };
}

/** body-parser's urlencoded parameter limit. */
const FORM_PARAMETER_LIMIT = 1000;

/** The native host's form parser: flat fields (`a[b]=1` stays the key `a[b]`), a repeated field as an array. */
function nativeFormParser(limit: number | string): BodyReader {
  const read = readBodyOf(limit, (req) => isUrlencoded(req));
  return (req, res, next) => {
    const request = req as NativeRequest;
    const unparsed: unknown = request.body;
    read(req, res, (error?: unknown) => {
      if (error || request.body === unparsed || !Buffer.isBuffer(request.body)) return next(error);
      const bytes = request.body;
      keepBodyBytes(req, res, bytes);
      const params = new URLSearchParams(bytes.toString('utf8'));
      if ([...params.keys()].length > FORM_PARAMETER_LIMIT) {
        request.body = unparsed;
        return next(clientError(413, 'too many parameters', { type: 'parameters.too.many' }));
      }
      // Without a prototype, a field such as `constructor` or `__proto__` is a field like any other
      const fields: Record<string, string | string[]> = Object.create(null);
      for (const [name, value] of params) {
        const seen = fields[name];
        fields[name] = seen === undefined ? value : Array.isArray(seen) ? [...seen, value] : [seen, value];
      }
      request.body = fields;
      next();
    });
  };
}

/** The native host's answer to a body in a charset other than UTF-8: 415. */
const nativeBodyGate: RequestHandler = (req, _res, next) => {
  if (isRequestFinished(req) || !hasBody(req) || !(isJson(req) || isUrlencoded(req))) return next();
  const charset = charsetOf(req);
  if (charset !== 'utf-8') {
    return next(
      clientError(415, `unsupported charset "${charset.toUpperCase()}"`, { charset, type: 'charset.unsupported' }),
    );
  }
  next();
};

/** The members an Express request or response has and the built-in host's do not; FrontMCP reads `req.protocol`. */
const EXPRESS_ONLY_REQUEST = [
  'accepts',
  'acceptsCharsets',
  'acceptsEncodings',
  'acceptsLanguages',
  'app',
  'cookies',
  'fresh',
  'get',
  'header',
  'hostname',
  'ip',
  'ips',
  'is',
  'param',
  'range',
  'secure',
  'signedCookies',
  'stale',
  'subdomains',
  'xhr',
];
const EXPRESS_ONLY_RESPONSE = [
  'app',
  'append',
  'attachment',
  'clearCookie',
  'contentType',
  'cookie',
  'download',
  'format',
  'get',
  'header',
  'jsonp',
  'links',
  'location',
  'render',
  'sendFile',
  'sendStatus',
  'set',
  'type',
  'vary',
];

/** Make each Express-only member of `prototype` throw, naming it and the package that brings Express. */
function refuseExpressMembers(prototype: object, owner: 'req' | 'res', names: string[]): void {
  for (const name of names) {
    Object.defineProperty(prototype, name, {
      configurable: true,
      get() {
        throw new HttpHostFeatureError(
          `${owner}.${name}`,
          'it is an Express member; install @frontmcp/host-express (npm i @frontmcp/host-express express cors)',
        );
      },
    });
  }
}

/** What the server tells the host: whether it is native, and where its one-time notices go. */
export interface NodeHttpHostSettings {
  /** Serve every request without Express: no Express installed, or `future.builtInHost`. */
  native?: boolean;
  notices?: HostNotices;
}

/** Why a request goes to Express on a host that is not native: the notice key and what it says. */
const EXPRESS_REQUESTS = {
  query:
    'A query string is parsed by Express 4 (qs). In 2.0 the built-in host parses it as flat fields (a[b]=1 stays the key "a[b]").',
  form: 'A form body (application/x-www-form-urlencoded) is parsed by Express (qs). In 2.0 the built-in host parses it as flat fields (a[b]=1 stays the key "a[b]").',
  charset:
    'A JSON body in a charset other than UTF-8 is decoded by Express. In 2.0 the built-in host answers it 415 Unsupported Media Type.',
} as const;

/** Why a request goes to Express; `quiet` for one 2.0 serves the same way (a compressed body is decoded then, #1584). */
type ExpressRequestReason = keyof typeof EXPRESS_REQUESTS | 'routes' | 'quiet';

/** body-parser 2's `read()` for a request one of its parsers does not parse: `req.body` exists from then on. */
const markBodyUnparsed: RequestHandler = (req, _res, next) => {
  if (!isRequestFinished(req) && !('body' in req)) req.body = undefined;
  next();
};

/**
 * The node:http host. Construct it as `ExpressHostAdapter`; the installed Express decides what an Express app
 * would do (`flavor`).
 */
export class NodeHttpHostAdapter extends HostServerAdapter {
  private readonly registrations: Registration[] = [];
  private readonly app: Router;
  private readonly router: Router;
  private readonly requestClass: typeof http.IncomingMessage;
  private readonly responseClass: typeof http.ServerResponse;
  /** The app's environment, as Express reads it when the app is created. */
  private readonly env = process.env['NODE_ENV'] || 'development';
  private prepared = false;
  private serveAll = true;
  private express?: ExpressHostAdapter;
  private readonly native: boolean;
  private readonly pendingBodies?: PendingBodies;
  private readonly notices: HostNotices;
  private readonly listener: HttpListener;
  private listening = false;
  /** Active host-validation middleware, or undefined while nothing is enforced. */
  private hostValidation?: HostValidation;
  /** The rules of a request another server hands to `getRequestListener()`, until this host listens itself. */
  private embeddedHostValidation?: HostValidation;
  /** Builds the derived allow-list, once this process commits to listening. */
  private deriveHostValidation?: DeriveHostValidation;

  constructor(
    private readonly options: ExpressHostAdapterOptions | undefined,
    private readonly flavor: ExpressFlavor,
    settings: NodeHttpHostSettings = {},
  ) {
    super();
    this.native = settings.native ?? false;
    this.notices = settings.notices ?? new HostNotices();
    const hooks = {
      compilePath: flavor.major >= 5 ? compileExpress5Path : compileExpress4Path,
      dotEndsMountPath: flavor.major < 5,
      sendOptions: (res: NativeResponse, methods: string[]) => sendOptions(res.req, res, methods, flavor),
    };
    this.app = new Router(hooks);
    this.router = new Router(hooks);
    ({ requestClass: this.requestClass, responseClass: this.responseClass } = this.messageClasses());
    const timeouts = requestTimeouts(options);
    const createServer = () =>
      withRequestTimeouts(
        http.createServer(
          { IncomingMessage: this.requestClass, ServerResponse: this.responseClass },
          this.handleRequest,
        ),
        timeouts,
      );
    // The same line as the Express host's, which deployments read to know the server is up
    this.listener = new HttpListener(createServer, 'Express');

    if (flavor.major < 5) {
      // Express 4's query middleware: an empty query string parses to {} (a non-empty one goes to Express)
      this.app.use('/', (req, _res, next) => {
        if (!req.query) req.query = {};
        next();
      });
    }
    // expressInit: link the request and response, and give the response its locals
    this.app.use('/', (req, res, next) => {
      req.res = res;
      res.req = req;
      req.next = next;
      res.locals = res.locals || Object.create(null);
      next();
    });

    // What ExpressHostAdapter installs, in the same order and with the same options (see its constructor)
    const securityHeaders = resolveSecurityHeaders(options?.securityHeaders);
    this.app.use('/', (_req, res, next) => {
      for (const [name, value] of Object.entries(securityHeaders)) res.setHeader(name, value);
      applyMachineIdHeader(res);
      next();
    });

    const corsOptions = options?.cors;
    const corsEnabled = corsOptions?.origin !== undefined && corsOptions.origin !== false;
    if (corsEnabled) {
      // A peer of the SDK, loaded only with CORS on
      const cors = optionalPackage(() => require('cors') as typeof import('cors'));
      if (!cors) throw new HttpHostFeatureError('http.cors', 'install the cors package (npm i cors)');
      const configuredCors = cors({
        origin: corsOriginInTime(corsOptions.origin),
        credentials: corsOptions.credentials ?? false,
        maxAge: corsOptions.maxAge ?? 300,
      }) as unknown as RequestHandler;
      const publicCorsPaths = new Set(options?.publicCorsPaths);
      this.app.use('/', (req, res, next) => (publicCorsPaths.has(req.path) ? next() : configuredCors(req, res, next)));
    }

    const plan = planHostValidation(options);
    if (plan) {
      this.hostValidation = plan.initial;
      this.embeddedHostValidation = plan.embedded;
      this.deriveHostValidation = plan.derive;
      this.app.use('/', (req, res, next) => {
        const validate = this.embeddedHostValidation ?? this.hostValidation;
        if (!validate) return next();
        return validate(req as never, res as never, next);
      });
    }

    const jsonLimit = options?.bodyLimit ?? DEFAULT_EXPRESS_BODY_LIMIT;
    this.pendingBodies = pendingBodiesOf(options);
    if (this.pendingBodies) this.app.use('/', this.pendingBodies.begin as unknown as RequestHandler);
    if (this.native) {
      this.app.use('/', nativeBodyGate);
      this.app.use('/', nativeFormParser(options?.urlencodedLimit ?? jsonLimit) as unknown as RequestHandler);
    } else {
      this.app.use('/', markBodyUnparsed);
    }
    const jsonBody = readBodyOf(jsonLimit, this.native ? isJson : isUtf8Json);
    this.app.use('/', utf8JsonParserWith(jsonBody) as unknown as RequestHandler);
    this.app.use('/', markBodyUnparsed);
    if (this.pendingBodies) this.app.use('/', this.pendingBodies.end as unknown as RequestHandler);
    // A body the parsers refuse is answered by `answerRequestError`, which `prepare()` adds after the routes.

    this.app.use('/', (_req, res, next) => {
      if (corsEnabled) {
        res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
      }
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      next();
    });
  }

  /** The request and response classes of the server: an Express request's `path` (and Express 5's `query`), and `res.status/send/json/redirect`. */
  private messageClasses(): { requestClass: typeof http.IncomingMessage; responseClass: typeof http.ServerResponse } {
    const flavor = this.flavor;
    class NodeHttpRequest extends http.IncomingMessage {
      get path(): string {
        return parseRequestUrl(this)?.pathname as string;
      }
    }
    if (flavor.major >= 5) {
      Object.defineProperty(NodeHttpRequest.prototype, 'query', {
        configurable: true,
        enumerable: true,
        get(this: NativeRequest) {
          return querystring.parse(parseRequestUrl(this)?.query ?? '');
        },
      });
    }
    const native = this.native;
    class NodeHttpResponse extends http.ServerResponse<NodeHttpRequest> {
      status(code: number): this {
        status(this, code, flavor);
        return this;
      }
      send(body?: unknown): this {
        send(this.req as unknown as NativeRequest, this as unknown as NativeResponse, body, flavor);
        return this;
      }
      json(body?: unknown): this {
        json(this.req as unknown as NativeRequest, this as unknown as NativeResponse, body, flavor);
        return this;
      }
      redirect(statusOrUrl: number | string, url?: string): void {
        const args = (url === undefined ? [statusOrUrl] : [statusOrUrl, url]) as [number | string, string?];
        redirect(this.req as unknown as NativeRequest, this as unknown as NativeResponse, args, native);
      }
    }
    if (native) {
      refuseExpressMembers(NodeHttpRequest.prototype, 'req', EXPRESS_ONLY_REQUEST);
      refuseExpressMembers(NodeHttpResponse.prototype, 'res', EXPRESS_ONLY_RESPONSE);
    }
    return { requestClass: NodeHttpRequest, responseClass: NodeHttpResponse as typeof http.ServerResponse };
  }

  registerRoute(method: HttpMethod, path: string, handler: ServerRequestHandler) {
    this.record({ kind: 'route', method, path, handler });
  }

  registerMiddleware(entryPath: string, handler: ServerRequestHandler) {
    this.record({ kind: 'middleware', path: entryPath, handler });
  }

  /** Records a registration once Express accepts it: a path Express refuses throws here, as it does on Express. */
  private record(registration: Registration): void {
    if (this.native && !isSupportedPath(registration.path)) {
      throw new HttpHostFeatureError(
        `The path ${registration.path}`,
        "its syntax needs Express's router; use literal and :name segments, or install @frontmcp/host-express",
      );
    }
    const servedHere = this.serveAll && (this.native || servesNatively(registration));
    if (this.express) replay(this.express, registration);
    else if (!servedHere) this.express = this.createExpressHost([...this.registrations, registration]);
    this.registrations.push(registration);
    if (!servedHere) {
      if (this.serveAll) this.noticeExpressServesAll(registration);
      this.serveAll = false;
      return;
    }
    const handler = registration.handler as unknown as RequestHandler;
    // The Express host wraps each handler in a three-argument one (enhancedHandler)
    const enhanced: RequestHandler = (req, res, next) => handler(req, res, next);
    if (registration.kind === 'route') this.router.route(registration.method, registration.path, enhanced);
    else this.router.use(registration.path, enhanced);
  }

  private noticeExpressServesAll(registration: Registration): void {
    const what =
      registration.kind === 'route'
        ? `${registration.method} ${registration.path}`
        : `Middleware on ${registration.path || '/'}`;
    const why = isSupportedPath(registration.path)
      ? "is the server's own"
      : "has a path syntax only Express's router matches";
    this.notices.deprecated(
      'express-routes',
      `${what} ${why}, so Express serves every request. ${EXPRESS_ROUTES_IN_2}`,
      ENTRIES_IN_2.builtInHost,
    );
  }

  /** The Express host serving what this one does not, built on first use with every registration so far. */
  private expressHost(): ExpressHostAdapter {
    this.express ??= this.createExpressHost(this.registrations);
    return this.express;
  }

  private createExpressHost(registrations: readonly Registration[]): ExpressHostAdapter {
    const { ExpressHostAdapter } = require('#express-host') as typeof import('#express-host');
    const host = new ExpressHostAdapter(this.options, this.pendingBodies);
    for (const registration of registrations) replay(host, registration);
    if (this.listening) host.adoptHostValidation(this.hostValidation);
    if (this.prepared) host.prepare();
    return host;
  }

  prepare(): void {
    if (this.prepared) return;
    this.prepared = true;
    this.app.use('/', this.router.asHandler);
    this.app.use('/', answerRequestError as ErrorHandler);
    this.express?.prepare();
  }

  /** The Express app for serverless exports, or the request listener on a native host. */
  getHandler(): unknown {
    this.prepare();
    return this.native ? this.handleRequest : this.expressHost().getHandler();
  }

  /** This host's Node request listener, for `http.createServer()` or a serverless platform. */
  override getRequestListener(): http.RequestListener {
    this.prepare();
    return this.handleRequest;
  }

  /** Why a request goes to the Express app: a route of the server's own, or a body or query Express parses. */
  private expressReason(req: http.IncomingMessage): ExpressRequestReason | undefined {
    if (this.native) return undefined;
    if (!this.serveAll) return 'routes';
    if (this.flavor.major < 5) {
      const query = queryOf(req);
      // A target the URL parser can't read goes to this host's router, which answers 404 as Express does
      if (query === undefined) return undefined;
      if (typeof query === 'string' && query.length > 0) return 'query';
    }
    if (!hasBody(req)) return undefined;
    if (isUrlencoded(req)) return 'form';
    if (!isJson(req)) return undefined;
    if ((req.headers['content-encoding'] || 'identity').toLowerCase() !== 'identity') return 'quiet';
    if (!isUtf8Json(req)) return charsetOf(req) === 'utf-8' ? 'quiet' : 'charset';
    return undefined;
  }

  private readonly handleRequest = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    // A request from another server (`getRequestListener()`) gets this host's request and response members
    if (!(req instanceof this.requestClass)) Object.setPrototypeOf(req, this.requestClass.prototype);
    if (!(res instanceof this.responseClass)) Object.setPrototypeOf(res, this.responseClass.prototype);
    const request = req as NativeRequest;
    const response = res as NativeResponse;
    try {
      const reason = this.expressReason(req);
      if (reason) {
        if (reason in EXPRESS_REQUESTS) {
          const key = reason as keyof typeof EXPRESS_REQUESTS;
          this.notices.deprecated(key, EXPRESS_REQUESTS[key], ENTRIES_IN_2.requestBodies);
        }
        (this.expressHost().getHandler() as http.RequestListener)(req, res);
        return;
      }
      this.app.handle(request, response, finalHandler(request, response, this.env));
    } catch (error) {
      answerRequestError(error, request, response, () => response.destroy());
    }
  };

  async start(portOrSocketPath: number | string, bindAddress?: string) {
    this.prepare();
    const listening = await this.listener.listen(
      portOrSocketPath,
      bindAddress,
      (boundPortOrSocketPath, boundAddress, loopbackNames) => {
        this.embeddedHostValidation = undefined;
        if (this.deriveHostValidation) {
          this.hostValidation =
            this.deriveHostValidation(boundPortOrSocketPath, boundAddress, loopbackNames) ?? this.hostValidation;
        }
        this.listening = true;
        this.express?.adoptHostValidation(this.hostValidation);
      },
      this.startupLog,
    );
    // A start that stop() cancelled keeps the derivation for the next one.
    if (listening) this.deriveHostValidation = undefined;
  }

  override loopbackNames(): readonly string[] | undefined {
    return this.listener.loopbackNames;
  }

  override async stop(drainMs = SERVER_DRAIN_MS): Promise<void> {
    await this.listener.close(drainMs);
  }
}

/** The request's query string, null without one, or undefined when the URL parser can't read its target. */
function queryOf(req: http.IncomingMessage): string | null | undefined {
  try {
    return parseRequestUrl(req)?.query ?? null;
  } catch {
    return undefined;
  }
}

function replay(host: ExpressHostAdapter, registration: Registration): void {
  if (registration.kind === 'route') host.registerRoute(registration.method, registration.path, registration.handler);
  else host.registerMiddleware(registration.path, registration.handler);
}

export type { NextFunction };
