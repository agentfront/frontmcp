// server/adapters/express.host.adapter.ts
import * as http from 'node:http';

import cors from 'cors';
import express from 'express';

import {
  type CorsOptions,
  type HttpMethod,
  type ServerRequest,
  type ServerRequestHandler,
  type ServerResponse,
} from '../../common';
import type { SecurityHeadersOptions, SecurityOptions } from '../../common/types/options/http/interfaces';
import { MCP_ERROR_CODES, PayloadTooLargeError } from '../../errors/mcp.error';
import { applyMachineIdHeader } from '../../ha/ha-headers';
import { flowErrorToHttpOutput } from '../../transport/flow-error-output';
import { resolveSecurityHeaders } from '../middleware/csp.middleware';
import { createHostValidationMiddleware } from '../middleware/host-validation.middleware';
import {
  allowedHostsFromEnv,
  corsAllowedOrigins,
  deriveAllowedHosts,
  deriveAllowedOrigins,
  isLoopbackAddress,
  loopbackNamesOf,
  loopbackPartnerOf,
  shouldEnforceDerivedHosts,
  type LoopbackPartner,
} from '../security/resolve-allowed-hosts';
import {
  assertSafeSocketDirectory,
  clearStaleSocket,
  enforceOwnerOnly,
  hasSocketFileMode,
  listenOwnerOnly,
} from '../security/unix-socket-guard';
import { writeHttpResponse } from '../server.validation';
import { HostServerAdapter } from './base.host.adapter';
import { keepBodyBytes, utf8JsonParser } from './utf8-json.parser';

const SERVER_DRAIN_MS = 5_000;

/**
 * Default request body size for the Express host. Lifts body-parser's silent
 * 100KB default, which routinely rejected base64-encoded PDFs, DOCXes, and
 * large HTML inputs before they reached MCP tool handlers (issue #410).
 */
export const DEFAULT_EXPRESS_BODY_LIMIT = '4mb';

/** How long the listener waits for a request's headers by default, as Node does. */
export const DEFAULT_HEADERS_TIMEOUT_MS = 60_000;

/** How long the listener waits for a whole request (headers and body) by default, as Node does. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;

/** What body-parser and http-errors raise for a request the client got wrong: a 4xx it may be told about. */
interface ClientRequestError {
  expose?: unknown;
  status?: unknown;
  type?: unknown;
  message?: unknown;
  limit?: number;
  length?: number;
}

function isClientRequestError(error: unknown): error is ClientRequestError & { status: number } {
  const { expose, status } = (error ?? {}) as ClientRequestError;
  return expose === true && typeof status === 'number' && status >= 400 && status < 500;
}

function clientRequestJsonRpcError(error: ClientRequestError): { code: number; message: string } {
  if (error.type === 'entity.too.large') return new PayloadTooLargeError(error.limit, error.length).toJsonRpcError();
  if (error.type === 'entity.parse.failed') return { code: MCP_ERROR_CODES.PARSE_ERROR, message: 'Parse error' };
  return { code: MCP_ERROR_CODES.INVALID_REQUEST, message: String(error.message) };
}

const INTERNAL_SERVER_ERROR = { kind: 'text', status: 500, body: 'Internal Server Error' } as const;

/** Answer an error no handler answered, as JSON-RPC for a body the parsers refused, never with its stack. */
function answerRequestError(error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) {
  if (res.headersSent) return next(error);
  if (isClientRequestError(error)) {
    res.status(error.status).json({ jsonrpc: '2.0', id: null, error: clientRequestJsonRpcError(error) });
    return;
  }
  const output = flowErrorToHttpOutput(error) ?? INTERNAL_SERVER_ERROR;
  if ((output as { status: number }).status >= 500) console.error('[frontmcp] HTTP request failed:', error);
  writeHttpResponse(res as unknown as ServerResponse, output).catch(() => res.destroy());
}

/**
 * Options for ExpressHostAdapter.
 */
export interface ExpressHostAdapterOptions {
  /**
   * CORS configuration.
   * The middleware is installed only when `origin` is set to something other than `false`, so
   * omitting `cors` — or passing `{}` / `{ origin: false }` — sends no CORS headers at all.
   */
  cors?: CorsOptions;

  /** Paths `cors` leaves alone because their flows send public CORS, preflight included (the server card). */
  publicCorsPaths?: string[];

  /**
   * Security options for transport hardening.
   * Includes bind address and DNS rebinding protection.
   */
  security?: SecurityOptions;

  /**
   * Response security headers. `nosniff` and `X-Frame-Options: DENY` are sent by
   * default; `FRONTMCP_*` env vars fill the rest. See {@link SecurityHeadersOptions}.
   */
  securityHeaders?: SecurityHeadersOptions;

  /**
   * Maximum body size for `express.json()`. Accepts a number of bytes or a
   * body-parser-compatible string ('4mb', '500kb', etc.). Defaults to '4mb'.
   */
  bodyLimit?: number | string;

  /**
   * Maximum body size for `express.urlencoded()`. Falls back to `bodyLimit`
   * when omitted.
   */
  urlencodedLimit?: number | string;

  /**
   * Milliseconds the listener `start()` opens waits for a request's headers before it answers 408
   * and closes the connection; `0` waits for ever. Defaults to 60 seconds, and never exceeds a
   * nonzero `requestTimeout`.
   */
  headersTimeout?: number;

  /**
   * Milliseconds the listener `start()` opens waits for a whole request, headers and body, before
   * it answers 408 and closes the connection; `0` waits for ever. A response that streams (SSE,
   * Streamable HTTP) is not cut by it. Defaults to 300 seconds.
   */
  requestTimeout?: number;

  /**
   * Supplemental listener metadata for the default DNS-rebinding allow-list.
   *
   * The address and port are NOT read from here — they come from the arguments
   * `start()` is actually called with, so the allow-list always describes the
   * listener this process opened. `issuer` names the public host a proxy
   * presents, which `start()` cannot know.
   */
  listen?: {
    issuer?: string;
  };
}

export class ExpressHostAdapter extends HostServerAdapter {
  private app = express();
  private router = express.Router();
  private prepared = false;
  private httpServer?: http.Server;
  private readonly headersTimeout: number;
  private readonly requestTimeout: number;
  /** The listener on the other loopback address of a loopback port, so no other process answers there. */
  private partnerServer?: http.Server;
  private listeningLoopbackNames?: readonly string[];
  /** Active host-validation middleware, or undefined while nothing is enforced. */
  private hostValidation?: ReturnType<typeof createHostValidationMiddleware>;
  /** Builds the derived allow-list, once this process commits to listening. */
  private deriveHostValidation?: (
    portOrSocketPath: number | string,
    bindAddress?: string,
    loopbackNames?: readonly string[],
  ) => ReturnType<typeof createHostValidationMiddleware> | undefined;

  constructor(options?: ExpressHostAdapterOptions) {
    super();
    this.requestTimeout = options?.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT_MS;
    // Node swaps a headers timeout above the request timeout, which would stretch the request timeout.
    const headersTimeout = options?.headersTimeout ?? DEFAULT_HEADERS_TIMEOUT_MS;
    this.headersTimeout = this.requestTimeout > 0 ? Math.min(headersTimeout, this.requestTimeout) : headersTimeout;

    // Never advertise the framework, and send the security headers on every
    // response — including 4xx/5xx from the middleware below (host validation,
    // 413) — so they are installed first. A distributed instance names itself
    // on every response the same way (`X-FrontMCP-Machine-Id`, #665): health
    // probes, metrics, 404s and every MCP protocol revision included.
    this.app.disable('x-powered-by');
    const securityHeaders = resolveSecurityHeaders(options?.securityHeaders);
    this.app.use((_req, res, next) => {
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
    const corsOptions = options?.cors;
    const corsEnabled = corsOptions?.origin !== undefined && corsOptions.origin !== false;
    if (corsEnabled) {
      const configuredCors = cors({
        origin: corsOptions.origin,
        credentials: corsOptions.credentials ?? false,
        maxAge: corsOptions.maxAge ?? 300,
      });
      const publicCorsPaths = new Set(options?.publicCorsPaths);
      this.app.use((req, res, next) => (publicCorsPaths.has(req.path) ? next() : configuredCors(req, res, next)));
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
    // Tolerant Content-Type matching (#473). Some OAuth clients (e.g. the MCP
    // Inspector token refresh) send a hybrid header such as
    // `application/json, application/x-www-form-urlencoded`. body-parser's
    // default `type` matcher can't parse a comma-list, so NEITHER stock parser
    // fired and `req.body` arrived empty — surfacing as an opaque
    // "Invalid request body" at /oauth/token. We widen the matchers so:
    //   - a header that CONTAINS `x-www-form-urlencoded` parses as urlencoded
    //     (form wins; an actual form body would fail JSON.parse), and
    //   - a header that CONTAINS `application/json` (and NOT the form type)
    //     parses as JSON.
    // Clean single-type headers keep their existing behavior.
    const headerContains = (req: http.IncomingMessage, needle: string): boolean =>
      (req.headers['content-type'] ?? '').toLowerCase().includes(needle);
    const isUrlencoded = (req: http.IncomingMessage): boolean =>
      headerContains(req, 'application/x-www-form-urlencoded');
    const isJson = (req: http.IncomingMessage): boolean =>
      headerContains(req, 'application/json') && !isUrlencoded(req);
    this.app.use(express.urlencoded({ extended: true, limit: formLimit, type: isUrlencoded, verify: keepBodyBytes }));
    this.app.use(utf8JsonParser(jsonLimit));
    this.app.use(express.json({ limit: jsonLimit, type: isJson, verify: keepBodyBytes }));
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
    const protection = options?.security?.dnsRebindingProtection;
    if (protection?.enabled === false) return;

    const allowedOrigins = protection?.allowedOrigins;
    const explicitHosts = protection?.allowedHosts ?? allowedHostsFromEnv();

    // An EXPLICIT allow-list applies to every deployment shape — this process
    // did not have to guess it.
    if (explicitHosts?.length) {
      this.hostValidation = createHostValidationMiddleware({
        enabled: true,
        allowedHosts: explicitHosts,
        allowedOrigins,
      });
    } else {
      // Configured origins apply before `start()`, which a serverless handler never calls; the derived hosts join them.
      if (allowedOrigins !== undefined) {
        this.hostValidation = createHostValidationMiddleware({ enabled: true, allowedOrigins });
      }
      // Otherwise the allow-list can only be DERIVED, and that is sound only
      // when this process owns the listener and therefore knows the address and
      // port clients reach it on. `start()` says so; a serverless handler
      // (`getHandler()`) never calls it, and its public hostname is unknowable
      // here — deriving one there would 403 every real request.
      this.deriveHostValidation = (portOrSocketPath, bindAddress, loopbackNames) => {
        // A Unix socket has no TCP host at all — the socket's filesystem
        // permissions are the boundary and clients send an arbitrary
        // placeholder Host. There is nothing to check and nothing to warn
        // about: acting on the routable-bind warning below would enforce a TCP
        // allow-list against that placeholder and reject every request.
        if (typeof portOrSocketPath === 'string') return undefined;

        // Describe the listener `start()` actually opened. Reading a predicted
        // address out of the options instead would leave a direct caller —
        // `new ExpressHostAdapter().start(3000, '127.0.0.1')` — with no port to
        // derive from, and therefore no protection on exactly the loopback
        // listener DNS rebinding targets.
        const derivation = {
          // `start()` binds `bindAddress ?? '127.0.0.1'`; mirror that exactly.
          bindAddress: bindAddress ?? '127.0.0.1',
          port: portOrSocketPath,
          issuer: options?.listen?.issuer,
          loopbackNames,
        };
        if (!shouldEnforceDerivedHosts(derivation)) {
          // A routable bind with no public name to add: enforcing the derived
          // list would 403 every request arriving under the deployment's real
          // hostname. Warn instead — a server reachable from the network is not
          // the DNS-rebinding target anyway (that attack exists to reach
          // addresses the attacker otherwise cannot).
          console.warn(
            '[frontmcp] DNS-rebinding protection is not enforcing a Host allow-list: the server binds a routable ' +
              `address (${derivation.bindAddress}) and no allowed hosts are configured. ` +
              'Set security.dnsRebindingProtection.allowedHosts (or FRONTMCP_ALLOWED_HOSTS) to your public hostname(s).',
          );
          return undefined;
        }

        const allowedHosts = deriveAllowedHosts(derivation);
        // Nothing to check against means validating would reject everything, so
        // skip it rather than fail closed on a valid config.
        if (!allowedHosts.length) return undefined;

        // A page on another site reaches a loopback server under a loopback Host; only its Origin differs.
        const corsOrigins = corsAllowedOrigins(options?.cors);
        const derivedOrigins =
          isLoopbackAddress(derivation.bindAddress) && corsOrigins
            ? deriveAllowedOrigins({
                port: derivation.port,
                issuer: derivation.issuer,
                extraOrigins: corsOrigins,
                loopbackNames,
              })
            : undefined;

        return createHostValidationMiddleware({
          enabled: true,
          allowedHosts,
          allowedOrigins: allowedOrigins ?? derivedOrigins,
        });
      };
    }

    // Installed unconditionally so it keeps its place ahead of the body parsers;
    // it is inert until a rule set exists.
    this.app.use(((req, res, next) => {
      const validate = this.hostValidation;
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
    if (!this.deriveHostValidation) return;
    this.hostValidation =
      this.deriveHostValidation(portOrSocketPath, bindAddress, loopbackNames) ?? this.hostValidation;
  }

  override loopbackNames(): readonly string[] | undefined {
    return this.listeningLoopbackNames;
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

  private createHttpServer(): http.Server {
    const server = http.createServer(this.app);
    server.requestTimeout = this.requestTimeout;
    server.headersTimeout = this.headersTimeout;
    server.keepAliveTimeout = 75_000;
    return server;
  }

  async start(portOrSocketPath: number | string, bindAddress?: string) {
    this.prepare();
    const server = this.createHttpServer();
    this.httpServer = server;

    if (typeof portOrSocketPath === 'string') {
      const ownerOnly = hasSocketFileMode();
      if (ownerOnly) {
        await assertSafeSocketDirectory(portOrSocketPath);
        await clearStaleSocket(portOrSocketPath);
      }
      this.enableDerivedHostValidation(portOrSocketPath);
      this.deriveHostValidation = undefined;
      await new Promise<void>((resolve, reject) => {
        server.on('error', reject);
        if (ownerOnly) listenOwnerOnly(server, portOrSocketPath, resolve);
        else server.listen(portOrSocketPath, resolve);
      });
      if (ownerOnly) {
        try {
          await enforceOwnerOnly(portOrSocketPath);
        } catch (error) {
          await this.stop(0);
          throw error;
        }
      }
      console.log(`MCP HTTP (Express) on unix://${portOrSocketPath}`);
    } else {
      const host = bindAddress ?? '127.0.0.1';
      const { boundPort, boundAddress } = await new Promise<{ boundPort: number; boundAddress: string }>(
        (resolve, reject) => {
          server.on('error', reject);
          server.listen(portOrSocketPath, host, () => {
            // Derive AFTER binding: `port: 0` means "let the OS choose", and the
            // allow-list has to name the port clients actually dial. Deriving
            // from the literal 0 yields port-less loopback names and 403s every
            // request. The assignment is synchronous inside the `listening`
            // callback, so it lands before any request is dispatched.
            const bound = server.address();
            const port = typeof bound === 'object' && bound ? bound.port : portOrSocketPath;
            const address = typeof bound === 'object' && bound ? bound.address : host;
            // Until the other loopback address is held too, only the bound one is this server's.
            this.listeningLoopbackNames = loopbackNamesOf(address, 'pending');
            this.enableDerivedHostValidation(port, address, this.listeningLoopbackNames);
            resolve({ boundPort: port, boundAddress: address });
          });
        },
      );
      const partner = await this.holdLoopbackPartner(server, boundAddress, boundPort);
      // A stop() during the partner's bind closed the server: nothing is published for it.
      if (this.httpServer !== server) return;
      this.listeningLoopbackNames = loopbackNamesOf(boundAddress, partner);
      this.enableDerivedHostValidation(boundPort, boundAddress, this.listeningLoopbackNames);
      this.deriveHostValidation = undefined;
      console.log(`MCP HTTP (Express) on ${host}:${boundPort}`);
    }
  }

  /** On a loopback port, listen on the other loopback address too: a browser may try either for `localhost`. */
  private async holdLoopbackPartner(owner: http.Server, boundAddress: string, port: number): Promise<LoopbackPartner> {
    const partnerAddress = loopbackPartnerOf(boundAddress);
    if (!partnerAddress) return 'absent';
    const partner = this.createHttpServer();
    const failure = await new Promise<string | undefined>((resolve) => {
      partner.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'an error'));
      partner.listen(port, partnerAddress, () => resolve(undefined));
    });
    if (failure === undefined) {
      if (this.httpServer === owner) this.partnerServer = partner;
      else await drainAndClose(partner, 0);
      return 'held';
    }
    // Only a machine without the other address gets every loopback name; any other failure leaves this server its own.
    if (NO_SUCH_ADDRESS.has(failure)) return 'absent';
    const [own] = loopbackNamesOf(boundAddress, 'taken');
    const partnerUrl = `${partnerAddress}:${port}`;
    const elsewhere =
      failure === 'EADDRINUSE'
        ? `another process listens on ${partnerUrl}, so a browser that opens http://localhost:${port} may reach it instead`
        : `${partnerUrl} could not be held (${failure}), so a browser that opens http://localhost:${port} may reach another process there`;
    console.warn(`[frontmcp] ${elsewhere}: this server answers http://${own}:${port} only.`);
    return 'taken';
  }

  /**
   * Stop accepting connections, close idle keep-alive connections, and give requests in
   * flight `drainMs` to finish before closing what is left (SSE streams never finish) (#712).
   */
  override async stop(drainMs = SERVER_DRAIN_MS): Promise<void> {
    const servers = [this.httpServer, this.partnerServer].filter((server): server is http.Server => !!server);
    this.httpServer = undefined;
    this.partnerServer = undefined;
    this.listeningLoopbackNames = undefined;
    await Promise.all(servers.map((server) => drainAndClose(server, drainMs)));
  }
}

/** The listen errors of a machine that has no such address, IPv6 loopback switched off for one. */
const NO_SUCH_ADDRESS: ReadonlySet<string> = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT']);

async function drainAndClose(server: http.Server, drainMs: number): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  const forceClose = setTimeout(() => server.closeAllConnections(), drainMs);
  try {
    await closed;
  } finally {
    clearTimeout(forceClose);
  }
}
