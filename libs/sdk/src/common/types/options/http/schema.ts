// common/types/options/http/schema.ts
// Zod schema for HTTP configuration. Uses lazy-zod so the schema tree is
// not constructed at module load when nothing parses it.

import type { PeopleAuthOption } from '@frontmcp/auth';
import { internalZ as z } from '@frontmcp/lazy-zod';
import { getEnv } from '@frontmcp/utils';

import type { HttpMethod, ServerRequestHandler } from '../../../interfaces';
import { parseShapes } from '../../../metadata/parse-shapes';
import { HEADER_GLOB_PATTERN, refusedHeadersMatchedBy } from '../../../utils/forward-headers.utils';
import type { RawZodShape } from '../../common.types';
import type { CorsOptions, HttpFetchRouteHandler, HttpOptionsInterface, LandingPageOptions } from './interfaces';

type CorsOriginCallback = Extract<CorsOptions['origin'], Function>;
type LandingPageRender = NonNullable<LandingPageOptions['render']>;

/** HTTP methods accepted by custom routes — mirrors the `HttpMethod` union. */
const HTTP_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'HEAD',
] as const satisfies readonly HttpMethod[];

const httpRouteBaseShape = {
  method: z.enum(HTTP_METHODS),
  path: z.string().min(1),
  auth: z.boolean().optional(),
  allowAnonymous: z.boolean().optional(),
};

/**
 * Custom HTTP route schema (issue #465): a `fetch` route or a `handler` route, never both. Both are functions,
 * which Zod cannot introspect, so we validate them with `z.custom` — the same pattern used for `hostFactory`
 * (`z.any()`) and the CORS origin callback. Their signatures are enforced via the `HttpRouteConfig` TS type.
 */
const httpRouteSchema = z.union([
  z.object({
    ...httpRouteBaseShape,
    fetch: z.custom<HttpFetchRouteHandler>((v) => typeof v === 'function', {
      message: 'route.fetch must be a function (request, context) => Response | Promise<Response>',
    }),
    handler: z.undefined({ message: 'A route has fetch or handler, not both' }).optional(),
  }),
  z.object({
    ...httpRouteBaseShape,
    handler: z.custom<ServerRequestHandler>((v) => typeof v === 'function', {
      message: 'route.handler must be a function (req, res, next) => void | Promise<void>',
    }),
    fetch: z.undefined({ message: 'A route has fetch or handler, not both' }).optional(),
  }),
]);

/**
 * Body-parser-compatible size limit. Accepts:
 *   - a non-negative integer number of bytes, or
 *   - a unit-suffixed string matching what the `bytes` library (used by
 *     body-parser) parses: `b`, `kb`, `mb`, `gb`, `tb`, `pb` (case-insensitive),
 *     with optional whitespace between the number and the unit and an optional
 *     decimal portion (e.g. `'500kb'`, `'1.5gb'`, `'10 MB'`).
 *
 * Tightened on PR #422 — the prior `z.union([z.number(), z.string()])` accepted
 * typos like `'4mbb'` or `'10xyz'` that body-parser then silently treated as
 * unbounded. Validating up-front turns those into clear configuration errors.
 */
const bodyParserLimitSchema = z.union([
  z.number().int().nonnegative(),
  z
    .string()
    .trim()
    .regex(/^\d+(\.\d+)?\s*(b|kb|mb|gb|tb|pb)$/i, {
      message: 'Body limit must be a byte count or unit-suffixed string (e.g. "4mb", "500kb", 1048576).',
    }),
]);

/**
 * CORS options Zod schema.
 * Origin accepts boolean, string, string array, or a callback function.
 */
const corsOptionsSchema = z.object({
  origin: z
    .union([
      z.boolean(),
      z.string(),
      z.array(z.string()),
      z.custom<CorsOriginCallback>((val) => typeof val === 'function'),
    ])
    .optional(),
  credentials: z.boolean().optional(),
  maxAge: z.number().optional(),
});

const securityHeaderValueSchema = z.union([z.string(), z.literal(false)]);

/** Response security headers (see `SecurityHeadersOptions`). */
const securityHeadersSchema = z.object({
  hsts: securityHeaderValueSchema.optional(),
  contentTypeOptions: securityHeaderValueSchema.optional(),
  frameOptions: securityHeaderValueSchema.optional(),
  custom: z.record(z.string(), z.string()).optional(),
  csp: z
    .object({
      enabled: z.boolean().optional(),
      directives: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
      reportUri: z.string().optional(),
      reportOnly: z.boolean().optional(),
    })
    .optional(),
});

/** A header glob `http.forwardHeaders` keeps, refused when it matches a credential or hop-by-hop header. */
const forwardHeaderGlobSchema = z
  .string()
  .regex(HEADER_GLOB_PATTERN, {
    message: 'http.forwardHeaders takes a header name or a glob of one, such as "x-acme-*"',
  })
  .superRefine((glob, ctx) => {
    const refused = refusedHeadersMatchedBy(glob);
    if (refused.length === 0) return;
    ctx.addIssue({
      code: 'custom',
      message:
        `http.forwardHeaders: "${glob}" matches ${refused.join(', ')}. FrontMCP never forwards ` +
        'authorization, cookie, proxy-*, hop-by-hop, content-length or client-address (host, forwarded, x-forwarded-*, x-real-ip) ' +
        'headers; name the application headers to keep instead.',
    });
  });

/** The user-content listener (see `UserContentOptions`). */
const userContentSchema = z
  .object({
    port: z.number().int().min(0).max(65535).optional(),
    socketPath: z.string().min(1).optional(),
    root: z.string().min(1),
    allowedHosts: z.array(z.string().min(1)).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    csp: z
      .union([
        z
          .object({
            directives: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
            reportUri: z.string().optional(),
            reportOnly: z.boolean().optional(),
          })
          .strict(),
        z.literal(false),
      ])
      .optional(),
  })
  .strict()
  .refine((options) => options.port !== undefined || options.socketPath !== undefined, {
    message: 'http.userContent needs a port or a socketPath of its own',
  });

const landingPageOptionsSchema = z
  .object({
    render: z
      .custom<LandingPageRender>((value) => typeof value === 'function', {
        message: 'http.landingPage.render must be a function (info) => string | Response',
      })
      .optional(),
  })
  .strict();

/** A port an environment variable names: an integer from 1 to 65535, else undefined. */
function portFromEnv(name: string): number | undefined {
  const port = Number(getEnv(name));
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
}

/**
 * The port the HTTP server listens on, in one order (BC2-022), most important first: `PORT` in the process
 * environment (which is where `frontmcp dev --port` puts it, and where ConfigPlugin applies a `.env` `PORT` the
 * environment does not have), `http.port` in `@FrontMcp`, `FRONTMCP_HTTP_PORT` (the frontmcp.config port the CLI
 * passes), then 3000. Platforms like Cloud Run and Railway set `PORT`, so it wins over code.
 */
export function resolveHttpPort(configured?: number): number {
  return portFromEnv('PORT') ?? configured ?? portFromEnv('FRONTMCP_HTTP_PORT') ?? 3000;
}

/** The port the HTTP server listens on when `http.port` is not set: `PORT`, `FRONTMCP_HTTP_PORT`, else 3000. */
export const defaultHttpPort = (): number => resolveHttpPort();

/**
 * HTTP options Zod schema.
 */
const httpOptionsShape = {
  // Read when the options are parsed, through `getEnv`, not when this module loads: a browser
  // bundle has no `process`, and reading it at load stopped the page (#681). `PORT` wins over a
  // `port` set here (BC2-022): see `resolveHttpPort`.
  port: z
    .number()
    .optional()
    .transform((port) => resolveHttpPort(port)),
  // `FRONTMCP_HTTP_ENTRY_PATH` lets `frontmcp dev` propagate the configured
  // `transport.http.path` to the spawned server so the MCP endpoint is mounted
  // where the generated client URL points (#446) — as `port` reads
  // `FRONTMCP_HTTP_PORT` below a `port` set here. The function default reads the env at parse time. An explicit
  // `entryPath` in `@FrontMcp({ http })` still wins (the default applies only
  // when the field is omitted).
  entryPath: z.string().default(() => getEnv('FRONTMCP_HTTP_ENTRY_PATH') ?? ''),
  // Using z.any() because hostFactory accepts FrontMcpServer | ((config) => FrontMcpServer)
  // which Zod cannot validate at runtime - type safety is enforced via TypeScript interface
  hostFactory: z.any().optional(),
  /**
   * Unix socket path for local-only server mode.
   * When set, the server listens on a Unix socket instead of a TCP port.
   * Express natively supports `app.listen('/path/to/file.sock')`.
   */
  socketPath: z.string().optional(),
  /**
   * CORS configuration.
   * - undefined (default): NO CORS headers — same-origin only. A browser will not let another
   *   origin read the response. Set `{ origin: true }` for the old permissive behaviour.
   * - false: CORS disabled (same effect as the default; kept for explicitness)
   * - CorsOptions object: custom CORS config
   */
  cors: z.union([z.literal(false), corsOptionsSchema]).optional(),
  /**
   * Security configuration for transport hardening.
   *
   * The defaults are the SAFE choice: the server binds loopback and sends no CORS headers. Reaching
   * it from another host or another origin is something you opt into — `bindAddress: 'all'`, the
   * `FRONTMCP_BIND_ADDRESS=all` env var (no rebuild; the right fit for a Dockerfile), or a
   * distributed build — and an explicit `cors` config.
   */
  security: z
    .object({
      strict: z.boolean().optional(),
      bindAddress: z.union([z.literal('loopback'), z.literal('all'), z.string()]).optional(),
      dnsRebindingProtection: z
        .object({
          enabled: z.boolean().optional(),
          allowedHosts: z.array(z.string()).optional(),
          allowedOrigins: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
  /**
   * Maximum accepted body size for JSON-RPC POST requests. Number of bytes or
   * a body-parser-compatible string ('4mb', '500kb', etc.). Defaults to '4mb'.
   */
  bodyLimit: bodyParserLimitSchema.default('4mb'),
  /**
   * Maximum accepted body size for application/x-www-form-urlencoded requests.
   * Falls back to `bodyLimit` when omitted (handled at the adapter layer).
   */
  urlencodedLimit: bodyParserLimitSchema.optional(),
  /** Milliseconds to wait for a request's headers; `0` waits for ever. The host adapter defaults it to 60000. */
  headersTimeout: z.number().int().nonnegative().optional(),
  /** Milliseconds to wait for a whole request, not its response; `0` waits for ever. The host adapter defaults it to 300000. */
  requestTimeout: z.number().int().nonnegative().optional(),
  /** Connections the listener holds at once; see `HttpOptionsInterface.maxConnections`. */
  maxConnections: z.number().int().positive().optional(),
  /** Requests whose body still arrives at once; see `HttpOptionsInterface.maxPendingBodies`. */
  maxPendingBodies: z.number().int().positive().optional(),
  /**
   * First-class custom HTTP routes (issue #465). Mounted on the same Express
   * app as the MCP endpoint; public by default, `auth: true` opts into the MCP
   * `session:verify` flow. Reserved-path collisions are rejected at startup.
   */
  routes: z.array(httpRouteSchema).optional(),
  /** People auth for the `@HttpRoute` pages; see `HttpAuthOptions`. Checked when the server builds its routes. */
  auth: z.object({ people: z.custom<PeopleAuthOption>().optional() }).strict().optional(),
  /** Response security headers; see `SecurityHeadersOptions`. */
  securityHeaders: securityHeadersSchema.optional(),
  /** More request headers to keep in `customHeaders`, besides `x-frontmcp-*`; see `HttpOptionsInterface`. */
  forwardHeaders: z.array(forwardHeaderGlobSchema).optional(),
  /** The page a browser gets at the MCP URL; see `HttpOptionsInterface.landingPage`. */
  landingPage: z.union([z.boolean(), landingPageOptionsSchema]).optional(),
  /** A second listener for static user content; see `UserContentOptions`. */
  userContent: userContentSchema.optional(),
} satisfies RawZodShape<HttpOptionsInterface>;

export const httpOptionsSchema = z.object(httpOptionsShape);

parseShapes.http = httpOptionsShape;

/**
 * HTTP configuration type (with defaults applied).
 */
export type HttpOptions = z.infer<typeof httpOptionsSchema>;

/**
 * HTTP configuration input type (for user configuration).
 * Uses explicit interface for better IDE autocomplete.
 */
export type HttpOptionsInput = HttpOptionsInterface;
