import type * as http from 'node:http';

import { getEnv, getNodeEnv, getRuntimeContext, isProduction } from '@frontmcp/utils';

import {
  FrontMcpServer,
  type CorsOptions,
  type HttpMethod,
  type HttpOptions,
  type ServerRequest,
  type ServerRequestHandler,
  type ServerResponse,
} from '../common';
import { type HealthOptionsInterface } from '../common/types/options/health';
import { type MetricsOptionsInterface } from '../common/types/options/metrics';
import { resolveEntryPath } from '../common/utils/path.utils';
import { HttpHostFeatureError } from '../errors/transport.errors';
import {
  keepsLegacyHealthRoute,
  LEGACY_HEALTH_ROUTE_OFF_WARNING,
  registerHealthRoutes,
  warnsOfLegacyHealthRoute,
  type HealthService,
} from '../health';
import { serverCardPath } from '../mcp-registry/mcp-registry.utils';
import { registerMetricsRoutes, type MetricsService } from '../metrics';
import { type HostServerAdapter } from './adapters/base.host.adapter';
import { installedExpressHost } from './adapters/express-host-package';
import { ENTRIES_IN_2, EXPRESS_ROUTES_IN_2, HostNotices, type HostNoticeLog } from './adapters/host-notices';
import { optionalPackage } from './adapters/optional-package';
import { type UserContentListener } from './adapters/user-content.listener';
import { wrapWithIpFilter, type CheckClientIpFn } from './custom-routes.helper';
import { resolveHttpCors } from './middleware/cors-env';
import { isSdkHttpHandler, sdkHttpHandler } from './sdk-http-handler';
import {
  allowedHostsFromEnv,
  deriveAllowedHosts,
  isLoopbackAddress,
  isRoutableBind,
  sharedHostnames,
} from './security/resolve-allowed-hosts';
import { auditSecurityDefaults, logSecurityFindings, resolveBindAddress } from './security/security-audit';
import { writeHttpResponse } from './server.validation';

/**
 * No CORS headers unless the server asks for them — same-origin only.
 *
 * This was `{ origin: true }`, which reflects any request Origin and lets any web page the user
 * visits read a local server's responses. A server that wants browser access from another origin
 * now says so: `cors: { origin: [...] }`, or `cors: { origin: true }` for the old behaviour.
 */
const DEFAULT_CORS: CorsOptions | undefined = undefined;

/** The server's HTTP options; without `bodyLimit`, the host adapter applies its default. */
export type HttpServerOptions = Omit<HttpOptions, 'bodyLimit'> & Partial<Pick<HttpOptions, 'bodyLimit'>>;

export class FrontMcpServerInstance extends FrontMcpServer {
  config: HttpServerOptions;
  host: HostServerAdapter;
  private healthRouteRegistered = false;
  private _healthService?: HealthService;
  private _healthConfig?: HealthOptionsInterface;
  private metricsRouteRegistered = false;
  private _metricsService?: MetricsService;
  private _metricsConfig?: MetricsOptionsInterface;
  private userContent?: UserContentListener;
  private checkClientIp?: CheckClientIpFn;
  /** The one-time notices of the 1.x host behaviours 2.0 changes, written to the SDK's logger once it is set. */
  private readonly notices = new HostNotices(true);
  /** The server chose its host: a `hostFactory`, or `@frontmcp/host-express` under `future.builtInHost`. */
  private chosenHost = false;
  /** Express serves every request because the node:http host cannot stand in for the installed Express. */
  private expressForAll = false;
  private readonly future: boolean;

  constructor(httpConfig: HttpServerOptions, settings: { future?: { builtInHost?: boolean } } = {}) {
    super();
    this.config = httpConfig;
    this.future = settings.future?.builtInHost === true;
    this.setupDefaults();
  }

  /** Write the host's notices to the SDK's logger, those given before it included. */
  setLogger(log: HostNoticeLog): void {
    this.notices.attach(log);
    // A `hostFactory` host may be any FrontMcpServer, without the method
    (this.host as Partial<HostServerAdapter>).setStartupLog?.((message) => log.info(message));
  }

  private setupDefaults() {
    if (this.config.hostFactory !== undefined) this.chosenHost = true;
    if (typeof this.config.hostFactory === 'function') {
      // Forward `security` to a custom host too — it used to be dropped here, so
      // a hostFactory server silently ran with no host validation at all
      // (GHSA-mc9g-v2cp-vfff). The second argument is what the built-in host would get.
      const { hostFactory, ...config } = this.config;
      this.host = this.config.hostFactory(config, this.hostOptions());
    } else if (this.config.hostFactory !== undefined) {
      this.host = this.config.hostFactory;
    } else {
      const hostOptions = this.hostOptions();
      const expressHost = this.future ? installedExpressHost() : undefined;
      if (expressHost) {
        this.chosenHost = true;
        this.host = new expressHost.ExpressHostAdapter(hostOptions);
        this.notices.info(
          'host-express',
          'Serving HTTP on the Express host of @frontmcp/host-express, which is installed.',
        );
        return;
      }
      // The node:http host serves a server whose routes are all FrontMCP's own without loading Express, and
      // hands everything else to the same Express app as below (#948); it serves everything itself without Express.
      // eslint-disable-next-line @nx/enforce-module-boundaries -- a package import with a browser stub, like #express-host
      const { createNodeHttpHost } = require('#node-http-host') as typeof import('#node-http-host');
      const nodeHttpHost = createNodeHttpHost(hostOptions, { future: this.future, notices: this.notices });
      if (nodeHttpHost) {
        this.host = nodeHttpHost;
      } else {
        // Lazy-`require` (not a top-level import) so express — and its module-eval
        // `require('fs')` — is only loaded when an express host is actually
        // constructed (a Node server). On a V8 isolate `FrontMcpServerInstance` is
        // never built (the edge uses `createWebFetchHandler`), so this never runs
        // and express stays out of the worker's executed code. The `#express-host`
        // conditional still yields the browser stub under a worker-conditioned build.
        const { ExpressHostAdapter } = require('#express-host') as typeof import('#express-host');
        this.host = new ExpressHostAdapter(hostOptions);
        this.expressForAll = true;
        this.notices.deprecated(
          'express-for-all',
          'The installed Express is one the node:http host cannot stand in for (Express 4 with body-parser 1, or ' +
            `raw-body or content-type not installed), so Express serves every request. ${EXPRESS_ROUTES_IN_2}`,
          ENTRIES_IN_2.builtInHost,
        );
      }
    }
  }

  /** The options the built-in host is built with, which a `hostFactory` gets as its second argument. */
  private hostOptions() {
    // `server.http.cors` from frontmcp.config reaches the server as FRONTMCP_CORS_* defaults
    const cors = resolveHttpCors(this.config.cors);
    const corsConfig = cors === false ? undefined : (cors ?? DEFAULT_CORS);
    return {
      ...(corsConfig ? { cors: corsConfig } : {}),
      publicCorsPaths: [serverCardPath({ entryPath: resolveEntryPath(this.config.entryPath), routeBase: '' })],
      ...(this.config.security ? { security: this.config.security } : {}),
      ...(this.config.securityHeaders ? { securityHeaders: this.config.securityHeaders } : {}),
      ...(this.config.bodyLimit !== undefined ? { bodyLimit: this.config.bodyLimit } : {}),
      ...(this.config.urlencodedLimit !== undefined ? { urlencodedLimit: this.config.urlencodedLimit } : {}),
      ...(this.config.headersTimeout !== undefined ? { headersTimeout: this.config.headersTimeout } : {}),
      ...(this.config.requestTimeout !== undefined ? { requestTimeout: this.config.requestTimeout } : {}),
      ...(this.config.maxConnections !== undefined ? { maxConnections: this.config.maxConnections } : {}),
      ...(this.config.maxPendingBodies !== undefined ? { maxPendingBodies: this.config.maxPendingBodies } : {}),
    };
  }

  registerMiddleware(entryPath: string, handler: ServerRequestHandler) {
    return this.host.registerMiddleware(entryPath, handler);
  }

  registerRoute(method: HttpMethod, path: string, handler: ServerRequestHandler) {
    return this.host.registerRoute(method, path, handler);
  }

  /**
   * Set the health service and config for route registration.
   * Must be called before prepare() to enable enriched health endpoints.
   */
  setHealthService(healthService: HealthService, healthConfig: HealthOptionsInterface): void {
    this._healthService = healthService;
    this._healthConfig = healthConfig;
  }

  /**
   * Set health config without a service (e.g., when health is explicitly disabled).
   * Allows prepare() to distinguish "not configured" from "disabled".
   */
  setHealthConfig(healthConfig: HealthOptionsInterface): void {
    this._healthConfig = healthConfig;
  }

  /**
   * Set the metrics service and config for route registration (issue #397).
   * Must be called before prepare() to enable the `/metrics` endpoint.
   */
  setMetricsService(metricsService: MetricsService, metricsConfig: MetricsOptionsInterface): void {
    this._metricsService = metricsService;
    this._metricsConfig = metricsConfig;
  }

  /**
   * Set metrics config without a service (e.g., when metrics is explicitly disabled
   * or running on a transport without a listener). Allows prepare() to skip route
   * registration without ambiguity.
   */
  setMetricsConfig(metricsConfig: MetricsOptionsInterface): void {
    this._metricsConfig = metricsConfig;
  }

  /** The `throttle.ipFilter` check the metrics route and the user-content listener run before they answer. */
  setClientIpCheck(checkClientIp: CheckClientIpFn): void {
    this.checkClientIp = checkClientIp;
  }

  prepare() {
    if (!this.healthRouteRegistered) {
      this.healthRouteRegistered = true;
      if (this._healthService && this._healthConfig) {
        // Enriched health/readiness endpoints
        registerHealthRoutes(this, this._healthService, this._healthConfig);
      } else if (this._healthConfig?.enabled === false && !keepsLegacyHealthRoute(this._healthConfig)) {
        // Health explicitly disabled — no routes registered
        if (warnsOfLegacyHealthRoute(this._healthConfig)) {
          this.notices.warn('legacy-health-route', LEGACY_HEALTH_ROUTE_OFF_WARNING);
        }
      } else {
        // Legacy fallback: bare-bones /health endpoint (no health config wired, or `health.keepLegacyRoute`)
        this.registerRoute(
          'GET',
          '/health',
          sdkHttpHandler(async (req, res) => {
            res.status(200).json({ status: 'ok' });
          }),
        );
      }
    }
    if (!this.metricsRouteRegistered) {
      this.metricsRouteRegistered = true;
      if (this._metricsService && this._metricsConfig?.enabled === true) {
        const check = this.checkClientIp;
        const routes: Pick<FrontMcpServerInstance, 'registerRoute'> = check
          ? {
              registerRoute: (method: HttpMethod, path: string, handler: ServerRequestHandler) => {
                const guarded = wrapWithIpFilter(handler, check);
                // The check reads the request through ServerRequest only, so the node:http host still serves it
                this.registerRoute(method, path, isSdkHttpHandler(handler) ? sdkHttpHandler(guarded) : guarded);
              },
            }
          : this;
        registerMetricsRoutes(routes, this._metricsService, this._metricsConfig);
      }
      // Any other state (no service, disabled, or no config) → no route. The
      // endpoint is OFF by default per issue #397.
    }
    this.host.prepare();
  }

  getHandler(): unknown {
    const handler = this.host.getHandler();
    if (!this.chosenHost && (this.expressForAll || handler !== this.host.getRequestListener?.())) {
      this.notices.deprecated(
        'getHandler',
        'getHandler() and FrontMcpInstance.createHandler() return the Express app. In 2.0 they return a Node request ' +
          'listener; getRequestListener() and FrontMcpInstance.createRequestListener() return one now.',
        ENTRIES_IN_2.requestListener,
      );
    }
    return handler;
  }

  override getRequestListener(): http.RequestListener | undefined {
    return this.host.getRequestListener?.();
  }

  async start() {
    this.prepare();

    const deploymentMode = getRuntimeContext().deployment;
    const bindAddress = resolveBindAddress(this.config.security, deploymentMode);

    // Run security audit (warns in production/distributed mode)
    const findings = auditSecurityDefaults(
      {
        cors: this.config.cors,
        security: this.config.security,
        resolvedBindAddress: bindAddress,
        socketPath: this.config.socketPath,
        deploymentMode,
        nodeEnv: getNodeEnv(),
        publicUrl: getEnv('FRONTMCP_PUBLIC_URL'),
        publicMetricsPath: this.publicMetricsPath(),
        boundsOpenRequests: this.config.maxConnections !== undefined || this.config.maxPendingBodies !== undefined,
      },
      isProduction(),
    );
    logSecurityFindings(findings, console);

    const mainListener = this.config.socketPath ?? this.config.port;
    await this.host.start(mainListener, bindAddress);
    if (this.config.userContent) {
      const expressHost = optionalPackage(() => require('#express-host') as typeof import('#express-host'), 'express');
      if (!expressHost)
        throw new HttpHostFeatureError(
          'http.userContent',
          'it serves files through Express; install express (npm i express)',
        );
      const { UserContentListener } = expressHost;
      this.userContent = new UserContentListener(this.config.userContent, this.refuseClient());
      await this.userContent.start(mainListener, bindAddress);
      this.warnOfSharedContentHosts(bindAddress);
    }
  }

  /** The path of `/metrics` when it is served to every caller (`metrics.auth` unset or `'public'`). */
  private publicMetricsPath(): string | undefined {
    const config = this._metricsConfig;
    if (!this._metricsService || config?.enabled !== true || (config.auth ?? 'public') !== 'public') return undefined;
    return config.path ?? '/metrics';
  }

  override loopbackNames(): readonly string[] | undefined {
    // A custom host may predate the method.
    return this.host.loopbackNames?.();
  }

  /** Browsers keep cookies per host, not per port, so a content hostname the MCP listener also answers to shares them. */
  private warnOfSharedContentHosts(bindAddress: string): void {
    const contentHosts = this.config.userContent?.allowedHosts;
    if (!contentHosts?.length || this.config.userContent?.socketPath) return;
    const mcpHosts = this.mcpListenerHosts(bindAddress);
    const shared =
      mcpHosts === 'any' ? sharedHostnames(contentHosts, contentHosts) : sharedHostnames(contentHosts, mcpHosts);
    if (shared.length === 0) return;
    const answers =
      mcpHosts === 'any'
        ? 'which the MCP listener answers to as well, since it checks no Host (set http.security.dnsRebindingProtection.allowedHosts)'
        : 'which the MCP listener answers to as well';
    console.warn(
      `[frontmcp] http.userContent.allowedHosts names ${shared.join(', ')}, ${answers}. ` +
        'Browsers share cookies between the ports of a host: serve user content from a registrable domain of its own ' +
        'in production, and keep a sandbox directive in http.userContent.csp.',
    );
  }

  /** Whether the MCP listener `start()` opens is reachable from the network and accepts any Host. */
  acceptsAnyHostFromNetwork(): boolean {
    const bindAddress = resolveBindAddress(this.config.security, getRuntimeContext().deployment);
    return isRoutableBind(bindAddress) && this.mcpListenerHosts(bindAddress) === 'any';
  }

  /** The Host values the MCP listener accepts, as its host check derives them: `any` when it checks no Host. */
  private mcpListenerHosts(bindAddress: string): string[] | 'any' {
    if (this.config.socketPath) return [];
    const protection = this.config.security?.dnsRebindingProtection;
    if (protection?.enabled === false) return 'any';
    const explicit = protection?.allowedHosts ?? allowedHostsFromEnv();
    if (explicit?.length) return explicit;
    return isLoopbackAddress(bindAddress) ? deriveAllowedHosts({ bindAddress, port: this.config.port }) : 'any';
  }

  private refuseClient() {
    const check = this.checkClientIp;
    if (!check) return undefined;
    return async (req: unknown, res: unknown): Promise<boolean> => {
      const rejection = await check(req as ServerRequest, res as ServerResponse);
      if (rejection) await writeHttpResponse(res as ServerResponse, rejection);
      return rejection !== undefined;
    };
  }

  override async stop(): Promise<void> {
    // Each in its own async call, so a custom host's stop() that throws at once still lets the content listener stop.
    const results = await Promise.allSettled([
      (async () => this.host.stop())(),
      (async () => this.userContent?.stop())(),
    ]);
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
}
