// server/adapters/node-http.host.adapter.ts
//
// The built-in HTTP host of every Node server (#1582): an Express 5 app's request pipeline on node:http, without
// Express. `hostFactory: expressHost()` from `@frontmcp/host-express` is the opt-in to Express.
import * as http from 'node:http';
import * as querystring from 'node:querystring';

import { type HttpMethod, type ServerRequestHandler } from '../../common';
import { HttpHostFeatureError } from '../../errors/transport.errors';
import { applyMachineIdHeader } from '../../ha/ha-headers';
import { resolveSecurityHeaders } from '../middleware/csp.middleware';
import { HostServerAdapter } from './base.host.adapter';
import { keepPeerAddress } from './connection-peers';
import {
  answerRequestError,
  DEFAULT_EXPRESS_BODY_LIMIT,
  HttpListener,
  isJson,
  isUrlencoded,
  planHostValidation,
  requestTimeouts,
  SERVER_DRAIN_MS,
  withRequestTimeouts,
  type DeriveHostValidation,
  type ExpressHostAdapterOptions,
  type HostValidation,
} from './host-adapter.shared';
import { charsetParameter } from './media-type';
import { corsMiddleware, corsOriginInTime } from './node-http/cors';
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
} from './node-http/express-compat';
import { BUILT_IN_FLAVOR } from './node-http/flavor';
import { bodyStream, clientError, readBody, type BodyError } from './node-http/read-body';
import { parseRequestUrl } from './node-http/request-url';
import {
  compileExpress5Path,
  isSupportedPath,
  Router,
  type ErrorHandler,
  type NativeRequest,
  type NativeResponse,
  type NextFunction,
  type RequestHandler,
} from './node-http/router';
import { pendingBodiesOf } from './pending-bodies';
import { keepBodyBytes, utf8JsonParserWith, type BodyReader } from './utf8-json.body';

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
  return charsetParameter(req.headers['content-type'] ?? '') ?? 'utf-8';
}

/**
 * body-parser 2's `raw()` read, for the bodies this host parses (`matches`), with body-parser's limit, errors,
 * draining and decoding of gzip, deflate and br.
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

/** The form parser: flat fields (`a[b]=1` stays the key `a[b]`), a repeated field as an array. */
function formParser(limit: number | string): BodyReader {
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

/** The answer to a body in a charset other than UTF-8: 415. */
const charsetGate: RequestHandler = (req, _res, next) => {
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
          'it is an Express member; serve on the Express host: npm i @frontmcp/host-express express cors, then http.hostFactory: expressHost()',
        );
      },
    });
  }
}

/** body-parser 2's `read()` for a request one of its parsers does not parse: `req.body` exists from then on. */
const markBodyUnparsed: RequestHandler = (req, _res, next) => {
  if (!isRequestFinished(req) && !('body' in req)) req.body = undefined;
  next();
};

/** The path, when this host's router matches it as Express 5 does; a path only Express's router reads is refused. */
function assertSupportedPath(path: string): string {
  if (!isSupportedPath(path)) {
    throw new HttpHostFeatureError(
      `The path ${path}`,
      "its syntax needs Express's router; use literal and :name segments, or serve on expressHost() of @frontmcp/host-express",
    );
  }
  return path;
}

/** The handler in the three-argument form the Express host wraps each handler in (enhancedHandler). */
function asRequestHandler(handler: ServerRequestHandler): RequestHandler {
  const run = handler as unknown as RequestHandler;
  return (req, res, next) => run(req, res, next);
}

/** The request and response classes: an Express 5 request's `path` and `query`, and `res.status/send/json/redirect`. */
function messageClasses(): { requestClass: typeof http.IncomingMessage; responseClass: typeof http.ServerResponse } {
  const flavor = BUILT_IN_FLAVOR;
  class NodeHttpRequest extends http.IncomingMessage {
    get path(): string {
      return parseRequestUrl(this)?.pathname as string;
    }
    /** Express's `req.protocol` without `trust proxy`: `https` when TLS ends in this process. */
    get protocol(): 'http' | 'https' {
      return (this.socket as { encrypted?: boolean } | null)?.encrypted ? 'https' : 'http';
    }
  }
  Object.defineProperty(NodeHttpRequest.prototype, 'query', {
    configurable: true,
    enumerable: true,
    get(this: NativeRequest) {
      return querystring.parse(parseRequestUrl(this)?.query ?? '');
    },
  });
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
      redirect(this.req as unknown as NativeRequest, this as unknown as NativeResponse, args);
    }
  }
  refuseExpressMembers(NodeHttpRequest.prototype, 'req', EXPRESS_ONLY_REQUEST);
  refuseExpressMembers(NodeHttpResponse.prototype, 'res', EXPRESS_ONLY_RESPONSE);
  return { requestClass: NodeHttpRequest, responseClass: NodeHttpResponse as typeof http.ServerResponse };
}

/** The built-in node:http host: the host of every Node server without a `hostFactory`. */
export class NodeHttpHostAdapter extends HostServerAdapter {
  private readonly app: Router;
  private readonly router: Router;
  private readonly requestClass: typeof http.IncomingMessage;
  private readonly responseClass: typeof http.ServerResponse;
  /** The app's environment, as Express reads it when the app is created. */
  private readonly env = process.env['NODE_ENV'] || 'development';
  private prepared = false;
  private readonly listener: HttpListener;
  /** Active host-validation middleware, or undefined while nothing is enforced. */
  private hostValidation?: HostValidation;
  /** The rules of a request another server hands to `getRequestListener()`, until this host listens itself. */
  private embeddedHostValidation?: HostValidation;
  /** Builds the derived allow-list, once this process commits to listening. */
  private deriveHostValidation?: DeriveHostValidation;

  constructor(options?: ExpressHostAdapterOptions) {
    super();
    const hooks = {
      compilePath: compileExpress5Path,
      dotEndsMountPath: false,
      sendOptions: (res: NativeResponse, methods: string[]) => sendOptions(res.req, res, methods, BUILT_IN_FLAVOR),
    };
    this.app = new Router(hooks);
    this.router = new Router(hooks);
    ({ requestClass: this.requestClass, responseClass: this.responseClass } = messageClasses());
    const timeouts = requestTimeouts(options);
    const createServer = () =>
      withRequestTimeouts(
        http.createServer(
          { IncomingMessage: this.requestClass, ServerResponse: this.responseClass },
          this.handleRequest,
        ),
        timeouts,
      );
    this.listener = new HttpListener(createServer, 'node:http');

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
      const cors = { ...corsOptions, origin: corsOriginInTime(corsOptions.origin) };
      this.app.use('/', corsMiddleware(cors, new Set(options?.publicCorsPaths)));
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
    const pendingBodies = pendingBodiesOf(options);
    if (pendingBodies) this.app.use('/', pendingBodies.begin as unknown as RequestHandler);
    this.app.use('/', charsetGate);
    this.app.use('/', formParser(options?.urlencodedLimit ?? jsonLimit) as unknown as RequestHandler);
    this.app.use('/', utf8JsonParserWith(readBodyOf(jsonLimit, isJson)) as unknown as RequestHandler);
    this.app.use('/', markBodyUnparsed);
    if (pendingBodies) this.app.use('/', pendingBodies.end as unknown as RequestHandler);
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

  registerRoute(method: HttpMethod, path: string, handler: ServerRequestHandler) {
    this.router.route(method, assertSupportedPath(path), asRequestHandler(handler));
  }

  registerMiddleware(entryPath: string, handler: ServerRequestHandler) {
    this.router.use(assertSupportedPath(entryPath), asRequestHandler(handler));
  }

  prepare(): void {
    if (this.prepared) return;
    this.prepared = true;
    this.app.use('/', this.router.asHandler);
    this.app.use('/', answerRequestError as ErrorHandler);
  }

  /** This host's Node request listener: what `getRequestListener()` returns. */
  getHandler(): http.RequestListener {
    return this.getRequestListener();
  }

  /** This host's Node request listener, for `http.createServer()` or a serverless platform. */
  override getRequestListener(): http.RequestListener {
    this.prepare();
    return this.handleRequest;
  }

  private readonly handleRequest = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    keepPeerAddress(req);
    // A request from another server (`getRequestListener()`) gets this host's request and response members
    if (!(req instanceof this.requestClass)) Object.setPrototypeOf(req, this.requestClass.prototype);
    if (!(res instanceof this.responseClass)) Object.setPrototypeOf(res, this.responseClass.prototype);
    const request = req as NativeRequest;
    const response = res as NativeResponse;
    try {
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

export type { NextFunction };
