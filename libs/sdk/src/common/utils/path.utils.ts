// auth/path.utils.ts

import { getEnv, joinPath, trimSlashes } from '@frontmcp/utils';

import type { ServerRequest } from '../interfaces';

// Re-export for backwards compatibility
export { trimSlashes, joinPath } from '@frontmcp/utils';

/** Normalize entryPath (gateway prefix) to "" or "/mcp" */
export function normalizeEntryPrefix(entryPath?: string): string {
  const t = trimSlashes(entryPath ?? '');
  return t ? `/${t}` : '';
}

/**
 * Resolve the configured MCP entry path, falling back to
 * `FRONTMCP_HTTP_ENTRY_PATH`.
 *
 * `httpOptionsSchema.entryPath` already defaults from that env var (#446, how
 * `frontmcp dev` propagates `transport.http.path`), but the schema only runs
 * when the decorator actually declares an `http` block — `http` is
 * `.optional()` on the metadata, so `@FrontMcp({ info, apps })` leaves
 * `metadata.http` undefined and the default never fires. Reading the env here
 * closes that gap for both hosts, which is what makes a Cloudflare worker
 * serve `transport.http.path` (#539).
 *
 * @param entryPath - `metadata.http?.entryPath`, when the block exists.
 */
export function resolveEntryPath(entryPath?: string): string {
  if (entryPath !== undefined) return entryPath;
  // `getEnv`, not `process.env`: a browser bundle has no `process` (#681)
  return getEnv('FRONTMCP_HTTP_ENTRY_PATH') ?? '';
}

/** Normalize a scope base (per-app or per-auth) to "" or "/app1" */
export function normalizeScopeBase(scopeBase?: string): string {
  const t = trimSlashes(scopeBase ?? '');
  return t ? `/${t}` : '';
}

/**
 * Read the operator-pinned canonical public origin, if configured.
 *
 * Set `FRONTMCP_PUBLIC_URL` (e.g. `https://mcp.example.com`) to derive the
 * issuer / resource / OAuth-discovery URLs from a fixed origin instead of the
 * incoming request headers. `process.env` is read behind a guard so this is a
 * no-op on V8-isolate runtimes (Cloudflare Worker) where `process` is absent.
 */
function readPublicUrlPin(): string | undefined {
  try {
    if (typeof process !== 'undefined' && process.env) {
      const v = process.env['FRONTMCP_PUBLIC_URL'];
      if (typeof v === 'string' && v.trim()) {
        // eslint-disable-next-line regexp/no-super-linear-move -- FRONTMCP_PUBLIC_URL is set by the operator
        return v.trim().replace(/\/+$/, '');
      }
    }
  } catch {
    // No process env (e.g. Worker isolate) — fall through to request-derived host.
  }
  return undefined;
}

/** True when the operator has pinned a canonical public origin. */
export function isPublicUrlPinned(): boolean {
  return readPublicUrlPin() !== undefined;
}

/** The operator-pinned canonical public origin (`FRONTMCP_PUBLIC_URL`, no trailing slash), if any. */
export function getPinnedPublicUrl(): string | undefined {
  return readPublicUrlPin();
}

/**
 * The address Vercel says a production deployment has: its shortest custom domain, else the project's `vercel.app` one.
 * Known when nothing configures an address, but not pinned: a project may have more domains than this one.
 */
export function getVercelProductionUrl(): string | undefined {
  const env = typeof process === 'undefined' ? undefined : process.env;
  const host = env?.['VERCEL_ENV'] === 'production' ? env['VERCEL_PROJECT_PRODUCTION_URL']?.trim() : undefined;
  return host ? `https://${host}` : undefined;
}

/**
 * Whether `X-Forwarded-Host` / `X-Forwarded-Proto` may be trusted.
 *
 * SECURITY: these headers are attacker-controllable on any request that reaches
 * the app directly. Deriving the issuer / resource / OAuth-discovery URLs — or,
 * worse, the EXPECTED audience used to authorize a token — from them lets an
 * attacker poison discovery and (in transparent mode) satisfy the audience gate
 * with a token minted for another service. We therefore ignore forwarded
 * headers by default and use the direct `Host`. Set `FRONTMCP_TRUST_PROXY`
 * (1/true/yes/on) ONLY when a trusted reverse proxy strips client-supplied
 * forwarded headers and sets its own. Prefer pinning `FRONTMCP_PUBLIC_URL`,
 * which takes precedence over everything and is the safest option.
 */
export function isProxyTrusted(): boolean {
  try {
    if (typeof process !== 'undefined' && process.env) {
      const v = process.env['FRONTMCP_TRUST_PROXY'];
      return typeof v === 'string' && /^(1|true|yes|on)$/i.test(v.trim());
    }
  } catch {
    // No process env — treat as untrusted.
  }
  return false;
}

/**
 * Build the public base URL for issuer / resource / discovery URLs.
 *
 * SECURITY (SECURITY-REVIEW A4): `X-Forwarded-Host` / `X-Forwarded-Proto` are
 * ATTACKER-CONTROLLABLE request headers. Deriving the OAuth issuer, AS-metadata
 * endpoints, PRM `resource`, and the `WWW-Authenticate` URL from them lets an
 * attacker poison discovery and steer a victim client's OAuth flow to a
 * malicious authorization server.
 *
 * When `FRONTMCP_PUBLIC_URL` is set, those URLs are pinned to that fixed origin
 * and the request headers are IGNORED — this fully closes the poisoning vector.
 * Production deployments (especially behind a proxy/CDN that forwards client
 * headers) SHOULD set it. When unset we fall back to the request-derived host
 * for backward compatibility.
 */
export function getRequestBaseUrl(req: ServerRequest, entryPath?: string) {
  const pin = readPublicUrlPin();
  if (pin) {
    return `${pin}${entryPath ?? ''}`;
  }
  // SECURITY: `X-Forwarded-*` are honored ONLY when a trusted proxy is declared
  // (`FRONTMCP_TRUST_PROXY`). Otherwise they are attacker-controlled and must
  // not drive issuer/resource/discovery/audience derivation — fall back to the
  // direct `Host`. Pin `FRONTMCP_PUBLIC_URL` for the strongest guarantee.
  const trustProxy = isProxyTrusted();
  const fwdProto = trustProxy ? forwardedScheme(req.headers['x-forwarded-proto']) : undefined;
  const fwdHost = trustProxy ? forwardedHostName(req.headers['x-forwarded-host']) : undefined;
  const proto = fwdProto || (req as any).protocol || 'http';
  const host = fwdHost || req.headers['host'];
  return `${proto}://${host}${entryPath ?? ''}`;
}

/** A forwarded scheme, only when it is `http` or `https`; anything else could move the URL to another host. */
function forwardedScheme(value: string | string[] | undefined): string | undefined {
  const scheme = (Array.isArray(value) ? value[0] : value)?.trim().toLowerCase();
  return scheme === 'http' || scheme === 'https' ? scheme : undefined;
}

/** A forwarded host, only when it holds no character that ends a URL authority (`/`, `?`, `#`, `@`, `\`, space). */
function forwardedHostName(value: string | string[] | undefined): string | undefined {
  const host = Array.isArray(value) ? value[0] : value;
  return host === undefined || /[/?#@\\\s]/.test(host) ? undefined : host;
}

export function computeIssuer(req: ServerRequest, entryPath: string, scopeBase: string) {
  const entryPrefix = normalizeEntryPrefix(entryPath);
  const scope = normalizeScopeBase(scopeBase);
  return `${getRequestBaseUrl(req)}${entryPrefix}${scope}`;
}

export function computeResource(req: ServerRequest, entryPath: string, scopeBase: string) {
  const entryPrefix = normalizeEntryPrefix(entryPath);
  const scope = normalizeScopeBase(scopeBase);
  return `${getRequestBaseUrl(req)}${entryPrefix}${scope}`;
}

/**
 * Normalize a resource URI for comparison (RFC 8707).
 * Handles: trailing slash, default ports (443/80), case, path dots, fragments, query strings.
 */
export function normalizeResourceUri(uri: string): string {
  try {
    const url = new URL(uri);
    // Lowercase scheme and host (URL constructor does this automatically)
    let normalized = `${url.protocol}//${url.hostname}`;
    // Include port only if non-standard for the scheme
    const isDefaultPort =
      (url.protocol === 'https:' && url.port === '443') || (url.protocol === 'http:' && url.port === '80');
    if (url.port && !isDefaultPort) {
      normalized += `:${url.port}`;
    }
    // Normalize path: resolve dots (URL constructor does this), remove trailing slash (unless root)
    let path = url.pathname;
    if (path.length > 1 && path.endsWith('/')) {
      path = path.slice(0, -1);
    }
    normalized += path;
    // Strip query and fragment
    return normalized;
  } catch {
    return uri; // Return as-is if not a valid URL
  }
}

/**
 * Compare two resource URIs after normalization (RFC 8707).
 */
export function resourceUriMatches(provided: string, canonical: string): boolean {
  return normalizeResourceUri(provided) === normalizeResourceUri(canonical);
}

/** Derive a safe provider id from a URL when no id is provided. */
export function urlToSafeId(url: string): string {
  const u = new URL(url);
  // eslint-disable-next-line regexp/no-super-linear-move -- the provider URL comes from the server's own config
  const raw = (u.host + (u.pathname && u.pathname !== '/' ? u.pathname : '')).replace(/\/+$/, '');
  return trimSlashes(raw).replace(/[^a-zA-Z0-9_-]/g, '-');
}

/**
 * Build all path variants for a given well-known name:
 * - reversed under root: /.well-known/<name><entryPrefix><scopeBase>
 * - in prefix root: <entryPrefix>/.well-known/<name><scopeBase>
 * - in prefix + scope: <entryPrefix><scopeBase>/.well-known/<name>
 */
export function makeWellKnownPaths(name: string, entryPrefix: string, scopeBase = '') {
  const prefix = normalizeEntryPrefix(entryPrefix);
  const scope = normalizeScopeBase(scopeBase);
  const reversed = joinPath('.well-known', name) + `${prefix}${scope}`; // /.well-known/name + /mcp/app1
  const inPrefixRoot = `${prefix}${joinPath('.well-known', name)}${scope}`; // /mcp/.well-known/name + /app1
  const inPrefixScope = `${prefix}${scope}${joinPath('.well-known', name)}`; // /mcp/app1/.well-known/name
  return new Set([reversed, inPrefixRoot, inPrefixScope]);
}
