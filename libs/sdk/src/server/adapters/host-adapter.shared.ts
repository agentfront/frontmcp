// What the Express host and the node:http host share (#948): their options, the body types they parse, the
// DNS-rebinding allow-list they derive, how they answer a request that failed, and how they listen and stop. Neither
// Express nor node:http objects are needed to load this module.
import type * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { getRuntimeContext } from '@frontmcp/utils';

import { getPinnedPublicUrl, type CorsOptions, type ServerResponse } from '../../common';
import type { SecurityHeadersOptions, SecurityOptions } from '../../common/types/options/http/interfaces';
import { MCP_ERROR_CODES, PayloadTooLargeError } from '../../errors/mcp.error';
import { flowErrorToHttpOutput } from '../../transport/flow-error-output';
import { createHostValidationMiddleware } from '../middleware/host-validation.middleware';
import {
  allowedHostsFromEnv,
  corsAllowedOrigins,
  deriveAllowedHosts,
  deriveAllowedOrigins,
  isLoopbackAddress,
  LOOPBACK_NAMES,
  loopbackNamesOf,
  loopbackPartnerOf,
  shouldEnforceDerivedHosts,
  type DeriveAllowedHostsInput,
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

export const SERVER_DRAIN_MS = 5_000;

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

  /** Connections the listener `start()` opens holds at once; one more is closed. No limit by default. */
  maxConnections?: number;

  /**
   * JSON and form requests whose body is still arriving at once; one more answers the one that waits
   * longest with 503. No limit by default.
   */
  maxPendingBodies?: number;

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
export const isUrlencoded = (req: http.IncomingMessage): boolean =>
  headerContains(req, 'application/x-www-form-urlencoded');
export const isJson = (req: http.IncomingMessage): boolean =>
  headerContains(req, 'application/json') && !isUrlencoded(req);

// The `application/json` bodies body-parser's `json()` reads as UTF-8: no charset, or `charset=utf-8`.
const UTF8_JSON_TYPE = /^application\/json(?:; ?charset=utf-8)?$/i;
export const isUtf8Json = (req: http.IncomingMessage): boolean =>
  UTF8_JSON_TYPE.test(req.headers['content-type'] ?? '');

export type HostValidation = ReturnType<typeof createHostValidationMiddleware>;

/** Builds the derived allow-list for the listener a host opened, under the loopback names it holds. */
export type DeriveHostValidation = (
  portOrSocketPath: number | string,
  bindAddress?: string,
  loopbackNames?: readonly string[],
) => HostValidation | undefined;

/** The address the server a request came through listens on; undefined where a platform calls the listener itself. */
function listeningAddressOf(request: { socket?: unknown }): AddressInfo | undefined {
  const { server } = (request.socket ?? {}) as { server?: Pick<http.Server, 'address'> };
  const address = server?.address?.();
  return typeof address === 'object' && address !== null ? address : undefined;
}

/** The port a `Host` header names. A URL would leave out the default port of its scheme. */
function portOfHost(host: string | undefined): number | undefined {
  return Number(/:(\d{1,5})$/.exec(host ?? '')?.[1]) || undefined;
}

/** The options of the hosts whose embedded listener was named in the warning below. */
const warnedOfEmbedded = new WeakSet<object>();

function warnOfUncheckedHosts(options: ExpressHostAdapterOptions | undefined, address: string): void {
  if (!options || warnedOfEmbedded.has(options)) return;
  warnedOfEmbedded.add(options);
  console.warn(
    `[frontmcp] The application's own server hands requests to FrontMCP on ${address}, and their Host is not checked. ` +
      'Set http.security.dnsRebindingProtection.embedded to true to answer the loopback names of that server and the ' +
      'host of FRONTMCP_PUBLIC_URL only, or allowedHosts to the names it is served under. 2.0 checks by default.',
  );
}

/**
 * DNS-rebinding protection (GHSA-mc9g-v2cp-vfff), ON by default since v1.7.2 (BC-035): the rules a host enforces
 * before `start()` (`initial`), how it derives the rest once it knows its listener (`derive`), and the rules of a
 * request that another server of the process hands to the host's listener (`embedded`).
 *
 * `allowedHosts` falls back to the names this process actually answers to — the loopback aliases with and without
 * the bound port, the bound NIC address, and the configured issuer host — whether or not `allowedOrigins` is set. On
 * a loopback bind `allowedOrigins` falls back to its own origins and the CORS list.
 *
 * Escape hatches, in precedence order: explicit `security.dnsRebindingProtection.allowedHosts`, the
 * `FRONTMCP_ALLOWED_HOSTS` env var, or `enabled: false` to turn it off.
 */
export function planHostValidation(options?: ExpressHostAdapterOptions):
  | {
      initial?: HostValidation;
      derive?: DeriveHostValidation;
      embedded?: HostValidation;
    }
  | undefined {
  const protection = options?.security?.dnsRebindingProtection;
  if (protection?.enabled === false) return undefined;

  const allowedOrigins = protection?.allowedOrigins;
  const explicitHosts = protection?.allowedHosts ?? allowedHostsFromEnv();

  // An EXPLICIT allow-list applies to every deployment shape — this process
  // did not have to guess it.
  if (explicitHosts?.length) {
    return {
      initial: createHostValidationMiddleware({
        enabled: true,
        allowedHosts: explicitHosts,
        allowedOrigins,
      }),
    };
  }

  // Configured origins apply before `start()`, which a serverless handler never calls; the derived hosts join them.
  const initial =
    allowedOrigins !== undefined ? createHostValidationMiddleware({ enabled: true, allowedOrigins }) : undefined;
  const validationOf = (derivation: DeriveAllowedHostsInput): HostValidation | undefined => {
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
            loopbackNames: derivation.loopbackNames,
          })
        : undefined;

    return createHostValidationMiddleware({
      enabled: true,
      allowedHosts,
      allowedOrigins: allowedOrigins ?? derivedOrigins,
    });
  };

  // Otherwise the allow-list can only be DERIVED, and that is sound only
  // when this process owns the listener and therefore knows the address and
  // port clients reach it on. `start()` says so; a serverless handler
  // (`getHandler()`) never calls it, and its public hostname is unknowable
  // here — deriving one there would 403 every real request.
  const derive: DeriveHostValidation = (portOrSocketPath, bindAddress, loopbackNames) => {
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

    return validationOf(derivation);
  };

  // A serverless platform may serve a public name through a loopback server of its own.
  const embedded: HostValidation = (req, res, next) => {
    const address = getRuntimeContext().deployment === 'serverless' ? undefined : listeningAddressOf(req);
    let validate = initial;
    if (address && isLoopbackAddress(address.address)) {
      if (protection?.embedded) {
        validate = validationOf({
          bindAddress: address.address,
          port: portOfHost(req.headers?.['host'] as string | undefined),
          issuer: options?.listen?.issuer ?? getPinnedPublicUrl(),
          loopbackNames: [...LOOPBACK_NAMES, address.family === 'IPv6' ? `[${address.address}]` : address.address],
        });
      } else {
        warnOfUncheckedHosts(options, address.address);
      }
    }
    return validate ? validate(req, res, next) : next();
  };
  return { initial, derive, embedded };
}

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

/** The response an error handler answers on: an Express response, or the node:http host's. */
interface ErrorResponse {
  headersSent: boolean;
  status(code: number): { json(body: unknown): unknown };
  destroy(): unknown;
}

/** Answer an error no handler answered, as JSON-RPC for a body the parsers refused, never with its stack. */
export function answerRequestError(error: unknown, _req: unknown, res: ErrorResponse, next: (err?: unknown) => void) {
  if (res.headersSent) return next(error);
  if (isClientRequestError(error)) {
    res.status(error.status).json({ jsonrpc: '2.0', id: null, error: clientRequestJsonRpcError(error) });
    return;
  }
  const output = flowErrorToHttpOutput(error) ?? INTERNAL_SERVER_ERROR;
  if ((output as { status: number }).status >= 500) console.error('[frontmcp] HTTP request failed:', error);
  writeHttpResponse(res as unknown as ServerResponse, output).catch(() => res.destroy());
}

/** The limits a host's listener applies: its options, or Node's defaults. */
export interface RequestTimeouts {
  headersTimeout: number;
  requestTimeout: number;
  maxConnections?: number;
}

export function requestTimeouts(options?: ExpressHostAdapterOptions): RequestTimeouts {
  const requestTimeout = options?.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT_MS;
  // Node swaps a headers timeout above the request timeout, which would stretch the request timeout.
  const headersTimeout = options?.headersTimeout ?? DEFAULT_HEADERS_TIMEOUT_MS;
  return {
    requestTimeout,
    headersTimeout: requestTimeout > 0 ? Math.min(headersTimeout, requestTimeout) : headersTimeout,
    maxConnections: options?.maxConnections,
  };
}

/** Applies `timeouts` to a listener's server: they bound the request only, so a streamed response is not cut. */
export function withRequestTimeouts(server: http.Server, timeouts: RequestTimeouts): http.Server {
  server.requestTimeout = timeouts.requestTimeout;
  server.headersTimeout = timeouts.headersTimeout;
  server.keepAliveTimeout = 75_000;
  if (timeouts.maxConnections !== undefined) server.maxConnections = timeouts.maxConnections;
  return server;
}

/** How long a function in `http.cors.origin` may take to answer. */
const CORS_ORIGIN_MS = 10_000;

/** `http.cors.origin` for the `cors` package: a function that has not answered in time allows no origin. */
export function corsOriginInTime(origin: CorsOptions['origin']): CorsOptions['origin'] {
  if (typeof origin !== 'function') return origin;
  return (requestOrigin, callback) => {
    let isAnswered = false;
    const answer: typeof callback = (error, isAllowed) => {
      if (isAnswered) return;
      isAnswered = true;
      clearTimeout(timer);
      callback(error, isAllowed);
    };
    const timer = setTimeout(() => {
      console.warn(
        `[frontmcp] The http.cors.origin function did not call back within ${CORS_ORIGIN_MS / 1000} s: the request is ` +
          'served without CORS headers. Have the function call its callback on every path, also when it fails.',
      );
      answer(null, false);
    }, CORS_ORIGIN_MS);
    try {
      origin(requestOrigin, answer);
    } catch (error) {
      isAnswered = true;
      clearTimeout(timer);
      throw error;
    }
  };
}

/** Called once the listener is bound, and on a loopback port again once the other loopback address is settled. */
export type OnListenerBound = (
  portOrSocketPath: number | string,
  bindAddress?: string,
  loopbackNames?: readonly string[],
) => void;

/** A host's listener on a TCP port (`127.0.0.1` by default) or a Unix socket, and on a loopback port its partner. */
export class HttpListener {
  private server?: http.Server;
  /** The listener on the other loopback address of a loopback port, so no other process answers there. */
  private partner?: http.Server;
  private names?: readonly string[];

  constructor(
    private readonly createServer: () => http.Server,
    private readonly label: string,
  ) {}

  /** The loopback names this listener holds, once it listens on a loopback port. */
  get loopbackNames(): readonly string[] | undefined {
    return this.names;
  }

  /**
   * Listen; `onBound` runs inside the `listening` callback, so what it sets is in place before any request.
   * Resolves `true` once listening, or `false` when `close()` cancelled this start before it finished.
   * `announce` writes the `MCP HTTP (…) on …` line once listening: the console unless the host is given a logger.
   */
  async listen(
    portOrSocketPath: number | string,
    bindAddress: string | undefined,
    onBound: OnListenerBound,
    announce: (message: string) => void = (message) => console.log(message),
  ): Promise<boolean> {
    const server = withConnections(this.createServer());
    this.server = server;

    if (typeof portOrSocketPath === 'string') {
      const ownerOnly = hasSocketFileMode();
      if (ownerOnly) {
        await assertSafeSocketDirectory(portOrSocketPath);
        await clearStaleSocket(portOrSocketPath);
      }
      if (this.server !== server) return false;
      onBound(portOrSocketPath);
      const listening = await new Promise<boolean>((resolve, reject) => {
        server.on('error', reject);
        server.once('close', () => resolve(false));
        if (ownerOnly) listenOwnerOnly(server, portOrSocketPath, () => resolve(true));
        else server.listen(portOrSocketPath, () => resolve(true));
      });
      if (!listening) return false;
      if (ownerOnly) {
        try {
          await enforceOwnerOnly(portOrSocketPath);
        } catch (error) {
          if (this.server === server) await this.close(0);
          else await drainAndClose(server, 0);
          throw error;
        }
      }
      if (this.server !== server) return false;
      announce(`MCP HTTP (${this.label}) on unix://${portOrSocketPath}`);
      return true;
    }

    const host = bindAddress ?? '127.0.0.1';
    const binding = await new Promise<{ boundPort: number; boundAddress: string } | undefined>((resolve, reject) => {
      server.on('error', reject);
      // A close() before the bind finished emits neither `listening` nor `error`, only `close`.
      server.once('close', () => resolve(undefined));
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
        this.names = loopbackNamesOf(address, 'pending');
        onBound(port, address, this.names);
        resolve({ boundPort: port, boundAddress: address });
      });
    });
    if (!binding) return false;
    const { boundPort, boundAddress } = binding;
    const partner = await this.holdLoopbackPartner(server, boundAddress, boundPort);
    // A close() during the partner's bind closed the server: nothing is published for it.
    if (this.server !== server) return false;
    this.names = loopbackNamesOf(boundAddress, partner);
    onBound(boundPort, boundAddress, this.names);
    announce(`MCP HTTP (${this.label}) on ${host}:${boundPort}`);
    return true;
  }

  /** On a loopback port, listen on the other loopback address too: a browser may try either for `localhost`. */
  private async holdLoopbackPartner(owner: http.Server, boundAddress: string, port: number): Promise<LoopbackPartner> {
    const partnerAddress = loopbackPartnerOf(boundAddress);
    if (!partnerAddress) return 'absent';
    const partner = withConnections(this.createServer());
    const failure = await new Promise<string | undefined>((resolve) => {
      partner.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'an error'));
      partner.listen(port, partnerAddress, () => resolve(undefined));
    });
    if (failure === undefined) {
      if (this.server === owner) this.partner = partner;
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
   * Stop accepting connections, close those with nothing left to answer, and give requests in
   * flight `drainMs` to finish before closing what is left (SSE streams never finish) (#712).
   */
  async close(drainMs: number): Promise<void> {
    const servers = [this.server, this.partner].filter((server): server is http.Server => !!server);
    this.server = undefined;
    this.partner = undefined;
    this.names = undefined;
    await Promise.all(servers.map((server) => drainAndClose(server, drainMs)));
  }
}

/** The listen errors of a machine that has no such address, IPv6 loopback switched off for one. */
const NO_SUCH_ADDRESS: ReadonlySet<string> = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT']);

/** How often a server that stops looks for connections with nothing left to answer. */
const DRAIN_LOOK_MS = 250;

/** The open connections of each server a listener made: Node has no public list of them. */
const openConnections = new WeakMap<http.Server, Set<Socket>>();

/** Keeps a list of the open connections of `server`, for `drainAndClose()`. */
function withConnections(server: http.Server): http.Server {
  if (openConnections.has(server)) return server;
  const open = new Set<Socket>();
  const keep = (socket: Socket): void => {
    open.add(socket);
    socket.once('close', () => open.delete(socket));
  };
  server.on('connection', keep);
  // Over TLS the socket above has read the handshake: this one counts what came after it.
  server.on('secureConnection', keep);
  openConnections.set(server, open);
  return server;
}

/** Stops `server` once nothing is left to answer, at the latest after `drainMs`. */
async function drainAndClose(server: http.Server, drainMs: number): Promise<void> {
  const open = openConnections.get(server) ?? new Set<Socket>();
  const { closeIdleConnections } = server;
  const hadItsOwn = Object.hasOwn(server, 'closeIdleConnections');
  // Node counts a connection as idle from `res.end()` on, also while a slow client still has to get most of the answer.
  // Its `close()` calls this too. A node:http2 server has neither this nor `closeAllConnections()`.
  const closeIdle = (): void => {
    if ([...open].every((socket) => socket.writableLength === 0)) closeIdleConnections?.call(server);
  };
  server.closeIdleConnections = closeIdle;
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  // Two kinds of connection would hold the server up until `drainMs`: one whose request was answered since, and one that
  // never sent any, as `fetch` and browsers keep in reserve (up to Node 25 that one does not count as idle).
  let hasEnded = false;
  const closeUnused = (): void => {
    // Put off below, it may come after the end of the stop, when the server may listen again and have new connections.
    if (hasEnded) return;
    closeIdle();
    for (const socket of open) if (socket.bytesRead === 0) socket.destroy();
  };
  // `setImmediate` runs after the sockets were read: a request that came in while the event loop was busy is answered.
  const look = setInterval(() => setImmediate(closeUnused), DRAIN_LOOK_MS);
  const forceClose = setTimeout(() => {
    if (server.closeAllConnections) server.closeAllConnections();
    else for (const socket of open) socket.destroy();
  }, drainMs);
  try {
    await closed;
  } finally {
    hasEnded = true;
    clearInterval(look);
    clearTimeout(forceClose);
    if (hadItsOwn) server.closeIdleConnections = closeIdleConnections;
    else delete (server as Partial<http.Server>).closeIdleConnections;
  }
}
