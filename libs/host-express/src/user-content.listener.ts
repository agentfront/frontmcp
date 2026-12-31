// The `http.userContent` listener: static files beside the MCP listener, served through Express.
import { realpath, stat } from 'node:fs/promises';
import * as http from 'node:http';
import * as path from 'node:path';

import express from 'express';

import { hostKit, type UserContentOptions } from '@frontmcp/sdk';

const {
  buildCspHeaderValue,
  createHostValidationMiddleware,
  deriveAllowedHosts,
  getCspHeaderName,
  HttpListener,
  SERVER_DRAIN_MS,
  shouldEnforceDerivedHosts,
  UserContentConfigurationError,
} = hostKit();

type OnListenerBound = Parameters<InstanceType<typeof HttpListener>['listen']>[2];

/** The policy sent unless one of the developer's is enforced: each file gets an opaque origin, and its scripts run. */
const DEFAULT_USER_CONTENT_CSP = 'sandbox allow-scripts';

/** Whether `candidate` is `root` or under it; both are absolute and normalized. */
function isUnder(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * Whether the request path `pathname` (decoded) names a file outside `root`: by `..` as written, or, for the file at
 * it or the `index.html` of the directory at it, through a symlink that resolves outside `realRoot`. `send` follows
 * symlinks, and its `..` and dotfile checks read the path as written. The path is confined to `root` here, where the
 * file system reads it.
 */
export async function resolvesOutside(pathname: string, root: string, realRoot: string): Promise<boolean> {
  const target = path.resolve(root, `.${pathname}`);
  const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (target !== root && !target.startsWith(rootPrefix)) return true;
  const real = await realpath(target).catch(() => undefined);
  // Nothing there: `send` answers 404.
  if (real === undefined) return false;
  if (!isUnder(real, realRoot)) return true;
  const isDirectory = await stat(real).then(
    (stats) => stats.isDirectory(),
    () => false,
  );
  if (!isDirectory) return false;
  const index = await realpath(path.join(real, 'index.html')).catch(() => undefined);
  return index !== undefined && !isUnder(index, realRoot);
}

type HostValidation = ReturnType<typeof createHostValidationMiddleware>;

/** The `http.userContent` listener: static files under `root`, and a 404 for everything else, MCP and API routes included. */
export class UserContentListener {
  private listener?: InstanceType<typeof HttpListener>;
  private httpServer?: http.Server;
  private hostValidation?: HostValidation;

  constructor(
    private readonly options: UserContentOptions,
    /** Answers a client `throttle.ipFilter` refuses and resolves true, or resolves false to serve it. */
    private readonly refuseClient?: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>,
  ) {
    // A Unix socket checks no Host, as documented: `allowedHosts` applies to a port only.
    if (options.allowedHosts?.length && !options.socketPath) {
      this.hostValidation = createHostValidationMiddleware({ enabled: true, allowedHosts: options.allowedHosts });
    }
  }

  /** Listen beside the MCP listener (`mainListener`: its port or socket path), on the same bind address. */
  async start(mainListener: number | string, bindAddress = '127.0.0.1'): Promise<void> {
    const { socketPath } = this.options;
    const port = this.options.port ?? 0;
    if (socketPath ? socketPath === mainListener : port !== 0 && port === mainListener) {
      throw new UserContentConfigurationError(
        `it needs a port or socketPath of its own, not the MCP listener's (${mainListener})`,
      );
    }
    const root = path.resolve(this.options.root);
    const isDirectory = await stat(root).then(
      (stats) => stats.isDirectory(),
      () => false,
    );
    if (!isDirectory) throw new UserContentConfigurationError(`root ${root} is not a directory`);
    const realRoot = await realpath(root);

    const app = this.createApp(root, realRoot, this.responseHeaders());
    const listener = new HttpListener(() => {
      const server = http.createServer(app);
      server.keepAliveTimeout = 75_000;
      this.httpServer ??= server;
      return server;
    }, 'user content');
    this.listener = listener;
    const onBound: OnListenerBound = (portOrSocketPath, address, loopbackNames) => {
      if (typeof portOrSocketPath === 'string' || this.options.allowedHosts?.length) return;
      const derivation = { bindAddress: address, port: portOrSocketPath, loopbackNames };
      if (!shouldEnforceDerivedHosts(derivation)) return;
      const allowedHosts = deriveAllowedHosts(derivation);
      this.hostValidation = createHostValidationMiddleware({ enabled: true, allowedHosts });
    };
    const announce = () => {
      const bound = this.address();
      const place = typeof bound === 'object' && bound ? `${bindAddress}:${bound.port}` : `unix://${socketPath}`;
      console.log(`User content on ${place} (files from ${root})`);
    };
    const isListening = await listener.listen(socketPath ?? port, bindAddress, onBound, announce);
    // A routable bind cannot know the names it is reached by
    if (isListening && !socketPath && !this.hostValidation) {
      console.warn(
        `[frontmcp] http.userContent is not checking the Host header: it binds a routable address (${bindAddress}) ` +
          'and no allowed hosts are configured. Set http.userContent.allowedHosts to the content origin hostname(s).',
      );
    }
  }

  /** The address the listener is bound to, once started. */
  address(): ReturnType<http.Server['address']> | undefined {
    return this.httpServer?.address();
  }

  /** Stop accepting connections and give requests in flight `drainMs` to finish, as the MCP listener does. */
  async stop(drainMs = SERVER_DRAIN_MS): Promise<void> {
    const { listener } = this;
    this.listener = undefined;
    this.httpServer = undefined;
    await listener?.close(drainMs);
  }

  private createApp(root: string, realRoot: string, headers: Record<string, string>): express.Application {
    const app = express();
    app.disable('x-powered-by');
    app.use((_req, res, next) => {
      for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
      next();
    });
    app.use(((req, res, next) => {
      const validate = this.hostValidation;
      if (!validate) return next();
      return validate(req as never, res as never, next);
    }) as express.RequestHandler);
    app.use(((req, res, next) => {
      const refuse = this.refuseClient;
      if (!refuse) return next();
      refuse(req, res).then((refused) => (refused ? undefined : next()), next);
    }) as express.RequestHandler);
    app.use(this.confinedToRoot(root, realRoot));
    // `send` refuses `..` and dotfiles, never lists a directory, and sets Content-Type from the file's extension.
    app.use(express.static(root, { dotfiles: 'ignore', fallthrough: true }));
    app.use((_req: express.Request, res: express.Response) => {
      res.status(404).type('text/plain').send('Not Found');
    });
    app.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).type('text/plain').send('Internal Server Error');
    });
    return app;
  }

  /**
   * A 404 for a path that leaves `root` by `..`, and for a file, or a directory's `index.html`, that a symlink under
   * `root` points outside it; a symlink that stays under `root` is served. The path is checked when the request comes
   * in: a process that can replace entries under `root` while the file is being served can still race it.
   */
  private confinedToRoot(root: string, realRoot: string): express.RequestHandler {
    return (req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      let pathname: string;
      try {
        pathname = decodeURIComponent(req.path);
      } catch {
        // `send` answers a malformed path itself.
        return next();
      }
      // A null byte: `send` refuses it as written.
      if (pathname.includes('\0')) return next();
      resolvesOutside(pathname, root, realRoot).then(
        (outside) => (outside ? res.status(404).type('text/plain').send('Not Found') : next()),
        next,
      );
    };
  }

  private responseHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'X-Content-Type-Options': 'nosniff', ...this.options.headers };
    const csp = this.options.csp;
    if (csp) {
      const directives = Object.fromEntries(
        Object.entries(csp.directives).map(([name, value]) => [name, Array.isArray(value) ? value.join(' ') : value]),
      );
      const reportOnly = csp.reportOnly ?? false;
      const value = buildCspHeaderValue({ enabled: true, directives, reportUri: csp.reportUri, reportOnly });
      if (value) headers[getCspHeaderName(reportOnly)] = value;
    }
    const enforcesOwnPolicy = Object.keys(headers).some((name) => name.toLowerCase() === 'content-security-policy');
    if (csp !== false && !enforcesOwnPolicy) headers['Content-Security-Policy'] = DEFAULT_USER_CONTENT_CSP;
    for (const [name, value] of Object.entries(headers)) {
      try {
        http.validateHeaderName(name);
        http.validateHeaderValue(name, value);
      } catch (error) {
        throw new UserContentConfigurationError(`header "${name}" cannot be sent: ${(error as Error).message}`);
      }
    }
    return headers;
  }
}
