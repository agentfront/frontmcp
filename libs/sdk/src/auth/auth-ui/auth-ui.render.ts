/**
 * Auth-UI page assembly (#469 — esm.sh import-map + server-side transform,
 * routed through `@frontmcp/uipack`'s pluggable `renderComponent`).
 *
 * Given an {@link AuthFlowState} and a registered {@link AuthUiRegistry}, this
 * resolves the slot's `.tsx` FileSource and hands it to uipack's GENERIC
 * `renderComponent` with:
 *  - `transformOnly: true` — single-file esbuild transform (deps stay external,
 *    NO bundling, NO server-side React);
 *  - a {@link ShellMountDescriptor} (`mount`) whose tail imports `mountAuthPage`
 *    from `@frontmcp/ui/auth` and renders into an empty `#frontmcp-auth-root`;
 *  - a {@link ShellDataInjectionDescriptor} (`dataInjection`) that seeds
 *    `window.__FRONTMCP_AUTH__` with the (XSS-escaped) flow state.
 *
 * uipack itself contains ZERO auth-specific code — the auth specifics (the
 * injected global key, the `@frontmcp/ui/auth` mount specifier + tail, the auth
 * CSP) live HERE in the SDK and are passed in as plain data/strings.
 * `@frontmcp/ui/auth` is a STRING the SDK passes to uipack; neither uipack nor
 * the SDK imports `@frontmcp/ui`.
 *
 * The page contains, in order: the `<script type="importmap">` (react /
 * react-dom / `@frontmcp/ui/auth` → esm.sh, the `@frontmcp/*` ones carrying
 * `?external=react,react-dom` for a single React), the injected
 * `window.__FRONTMCP_AUTH__` state `<script>`, an EMPTY `#frontmcp-auth-root`
 * mount node, and the inline transformed module + the `mountAuthPage` tail. The
 * server OWNS the CSRF token (already in `state.csrfToken`) and the security
 * headers (CSP + anti-clickjacking) returned alongside the HTML. No PII is
 * embedded — `state` carries only OAuth client identifiers + control fields.
 *
 * ## Local-dev / offline caveat
 *
 * `@frontmcp/ui/auth` is NOT on esm.sh inside this monorepo, so an in-browser
 * render needs it either published to npm or mapped to a locally-served URL via
 * the registry's resolver overrides. The shell (import-map → esm.sh, injected
 * state, inline transformed module) is produced regardless — which is what the
 * HTTP e2e asserts; only the actual browser DOM render depends on the specifier
 * being reachable.
 *
 * @packageDocumentation
 */
import type { ShellConfig, ShellMountDescriptor } from '@frontmcp/uipack';

import { createResolverWithOverrides, renderComponent } from '#uipack-render';

import { AUTH_FLOW_GLOBAL_KEY, AUTH_MOUNT_ID, type AuthFlowState, type AuthSlot } from './auth-ui.contract';
import { type AuthUiRegistry } from './auth-ui.registry';

/**
 * The mount id the client renders into. Re-exported from the server-owned
 * contract so the shell and (via the wire contract) the `@frontmcp/ui/auth`
 * client mount agree on a single value.
 */
export { AUTH_MOUNT_ID };

/** Path the auth extra submissions POST to (action discriminates the extra). */
export function authUiExtraPath(fullPath: string): string {
  // Trim any trailing slash(es) so a `fullPath` of "/mcp/" doesn't yield a
  // double-slash ("/mcp//oauth/ui/extra") that breaks strict route matching.
  // eslint-disable-next-line regexp/no-super-linear-move -- the mount path comes from the server's own config
  return `${fullPath.replace(/\/+$/, '')}/oauth/ui/extra`;
}

/** Schemes a page's form is never allowed to reach, whatever a redirect_uri names. */
const UNSAFE_FORM_TARGET_SCHEMES = new Set(['javascript:', 'data:', 'blob:', 'filesystem:', 'about:', 'file:']);

/** A host a CSP source expression can name: no IPv6 literal, quote, `;` or other character that would end it. */
const CSP_SOURCE_HOST = /^[a-z0-9.-]+$/;

/**
 * The CSP source expression that lets a form submission end at `target`, or
 * `undefined` when none can name it exactly:
 * - an `http(s)` URL: its origin (`https://app.example.com:8443`);
 * - a native app's private-use scheme (RFC 8252 §7.1, `com.example.app:/cb`),
 *   which has no origin: that scheme;
 * - anything else (unparseable, a host a CSP source can't express, such as
 *   an IPv6 literal, a script or local scheme): nothing, so the redirect stays
 *   blocked.
 */
export function formActionSource(target: string): string | undefined {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return undefined;
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    return CSP_SOURCE_HOST.test(url.hostname) ? url.origin : undefined;
  }
  if (!/^[a-z][a-z0-9+.-]*:$/.test(url.protocol) || UNSAFE_FORM_TARGET_SCHEMES.has(url.protocol)) return undefined;
  return url.protocol;
}

/** The distinct {@link formActionSource} of each of `targets`, leaving out those none can name. */
export function formActionSources(targets: readonly string[]): string[] {
  const sources = targets.map(formActionSource).filter((source): source is string => source !== undefined);
  return [...new Set(sources)];
}

/**
 * The Content-Security-Policy for an auth-UI page.
 *
 * Allows `https://esm.sh` for module scripts + connections + styles (the
 * import-map resolves every dependency there) and `'unsafe-inline'` for scripts
 * (only the server-controlled, JSON-escaped state `<script>` is inline; never
 * user input). It does NOT include `'unsafe-eval'` — the TSX→JS transform is
 * done server-side, so the browser never evals source. Framing is denied to
 * prevent clickjacking of the login / consent form.
 *
 * `form-action` allows this server plus the origin of each of `formTargets`:
 * the URLs the server may redirect a submission of the page's form to (the
 * client's validated `redirect_uri`, an upstream provider's authorization
 * endpoint). Browsers apply `form-action` to those redirects, so with `'self'`
 * alone the sign-in would stop at the callback.
 *
 * @param formTargets - Where a submission of the page's form may be redirected
 */
export function authUiCsp(formTargets: readonly string[] = []): string {
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://esm.sh",
    "connect-src 'self' https://esm.sh",
    "style-src 'self' 'unsafe-inline' https://esm.sh",
    "img-src 'self' data: https:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    `form-action ${["'self'", ...formActionSources(formTargets)].join(' ')}`,
  ].join('; ');
}

/** The auth-UI CSP for a page whose form can only reach this server (see {@link authUiCsp}). */
export const AUTH_UI_CSP = authUiCsp();

/**
 * Build the auth security headers for an auth-UI page (CSP + anti-clickjacking).
 *
 * `Referrer-Policy: same-origin`, as on the built-in pages: the page's URL
 * stays away from esm.sh, while a POST of its form still carries its `Origin`,
 * which `/oauth/callback` checks (`no-referrer` would send `Origin: null`, and
 * the callback would refuse every sign-in as cross-origin).
 *
 * @param csp - Override the CSP value (defaults to {@link AUTH_UI_CSP}).
 */
export function authUiPageHeaders(csp: string = AUTH_UI_CSP): Record<string, string> {
  return {
    'Content-Security-Policy': csp,
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Cache-Control': 'no-store',
  };
}

/** Convenience wrapper used by the OAuth flows. Same as `authUiPageHeaders()`. */
export function authUiSecurityHeaders(): Record<string, string> {
  return authUiPageHeaders(AUTH_UI_CSP);
}

/**
 * The auth mount tail: imports `mountAuthPage` from `@frontmcp/ui/auth` and
 * renders the developer's default-exported component into `#frontmcp-auth-root`.
 * `@frontmcp/ui/auth` is just a STRING here — the SDK never imports it.
 */
function authMountDescriptor(): ShellMountDescriptor {
  return {
    moduleSpecifier: '@frontmcp/ui/auth',
    generate: (exportName) =>
      `\nimport { mountAuthPage as __mountAuthPage } from '@frontmcp/ui/auth';\n__mountAuthPage(${exportName});`,
    mountNodeId: AUTH_MOUNT_ID,
    mountNodeInnerHtml: '<noscript>This authorization page requires JavaScript.</noscript>',
  };
}

/**
 * Build the complete auth-UI HTML page for a slot.
 *
 * Returns `undefined` when the registry has no file for the slot, or one that
 * doesn't build — the caller then renders the built-in page. The registry finds
 * that out once, without a request's data, and caches the error (so a broken
 * file isn't re-transpiled every request). A page that builds and can't be
 * rendered for this one request throws: a request never picks the page it gets.
 */
export function buildAuthUiPage(options: {
  registry: AuthUiRegistry;
  slot: AuthSlot;
  state: AuthFlowState;
  fullPath: string;
  /** Page <title> (defaults to a slot-appropriate label). */
  title?: string;
  /**
   * Where the server may redirect a submission of the page's form (the
   * validated `redirect_uri`, upstream authorization endpoints); their origins
   * are allowed in the CSP `form-action` (see {@link authUiCsp}).
   */
  formTargets?: readonly string[];
}): { html: string; headers: Record<string, string> } | undefined {
  const { registry, slot, state } = options;
  const source = registry.getSlotSource(slot);
  if (!source) return undefined; // no file registered → fall back to built-in

  const render = (value: Partial<AuthFlowState>): string => {
    const overrides = registry.getResolverOverrides();
    const shellConfig: ShellConfig = {
      // `toolName` is only used by the default widget data-injection, which we
      // override below; a stable label keeps logs/debugging sane.
      toolName: 'auth-ui',
      withShell: true,
      // Auth pages drive the OAuth flow via @frontmcp/ui/auth, NOT the widget
      // bridge IIFE (which references `window.__mcp*`).
      includeBridge: false,
      title: options.title ?? defaultTitle(slot),
      // <meta> CSP permits esm.sh + inline; the AUTHORITATIVE CSP is the HTTP
      // header returned below (AUTH_UI_CSP, no 'unsafe-eval').
      csp: { connectDomains: ['https://esm.sh'], resourceDomains: ['https://esm.sh'] },
      // Pluggable mount tail (mountAuthPage from @frontmcp/ui/auth) + the empty
      // #frontmcp-auth-root mount node.
      mount: authMountDescriptor(),
      // Inject the flow state under window.__FRONTMCP_AUTH__ (XSS-escaped by uipack).
      dataInjection: { globalKey: AUTH_FLOW_GLOBAL_KEY, value },
      // Local-dev / offline: map @frontmcp/ui/auth (not on esm.sh in a monorepo)
      // to a served URL when configured.
      ...(overrides ? { resolver: createResolverWithOverrides(overrides) } : {}),
    };

    // TRANSFORM-ONLY: single-file transpile, deps external, no widget mount.
    return renderComponent({ source: { file: source.file }, transformOnly: true }, shellConfig).html;
  };

  if (!registry.canBuildSlot(slot, () => render({ slot }))) return undefined;
  return { html: render(state), headers: authUiPageHeaders(authUiCsp(options.formTargets)) };
}

function defaultTitle(slot: AuthSlot): string {
  switch (slot) {
    case 'login':
      return 'Sign In';
    case 'consent':
      return 'Authorize Access';
    case 'incremental':
      return 'Authorize Application';
    case 'federated':
      return 'Choose a Provider';
    case 'error':
      return 'Authorization Error';
    default:
      return 'Authorization';
  }
}
