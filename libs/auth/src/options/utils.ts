// options/utils.ts
// Helper functions for auth options

import { type LocalAuthOptions, type LocalOrRemoteAuthOptions, type RemoteAuthOptions } from './orchestrated.schema';
import { type PublicAuthOptions } from './public.schema';
import { authOptionsSchema, type AuthOptions, type AuthOptionsInput } from './schema';
import { type StaticAuthOptions } from './static.schema';
import { type TransparentAuthOptions } from './transparent.schema';

// ============================================
// PARSING
// ============================================

/**
 * Parse and validate auth options with defaults
 */
export function parseAuthOptions(input: AuthOptionsInput): AuthOptions {
  return authOptionsSchema.parse(input);
}

// ============================================
// MODE TYPE GUARDS
// ============================================

/**
 * Check if options are public mode
 */
export function isPublicMode(options: AuthOptions | AuthOptionsInput): options is PublicAuthOptions {
  return options.mode === 'public';
}

/**
 * Check if options are static mode — a fixed shared secret, no OAuth (#544)
 */
export function isStaticMode(options: AuthOptions | AuthOptionsInput): options is StaticAuthOptions {
  return options.mode === 'static';
}

/**
 * Check if options are transparent mode
 */
export function isTransparentMode(options: AuthOptions | AuthOptionsInput): options is TransparentAuthOptions {
  return options.mode === 'transparent';
}

/**
 * Check if options are local mode (formerly orchestrated local)
 */
export function isLocalMode(options: AuthOptions | AuthOptionsInput): options is LocalAuthOptions {
  return options.mode === 'local';
}

/**
 * Check if options are remote mode (formerly orchestrated remote)
 */
export function isRemoteMode(options: AuthOptions | AuthOptionsInput): options is RemoteAuthOptions {
  return options.mode === 'remote';
}

/**
 * Check if options are orchestrated mode (local or remote).
 * This replaces the old isOrchestratedMode check.
 */
export function isOrchestratedMode(options: AuthOptions | AuthOptionsInput): options is LocalOrRemoteAuthOptions {
  return options.mode === 'local' || options.mode === 'remote';
}

/**
 * Whether connect links open only in a browser that signed in to the server as their user (#1694): in local and remote
 * mode, the modes whose users sign in in a browser, unless `connect.requireSignedInBrowser` is false.
 */
export function requiresSignedInBrowser(options: AuthOptions | AuthOptionsInput): boolean {
  return isOrchestratedMode(options) && options.connect?.requireSignedInBrowser !== false;
}

/** Whether the `this.credentials` page asks for a confirmation code: where no browser binds its links, unless turned off. */
export function asksForConnectCode(options: AuthOptions | AuthOptionsInput): boolean {
  return (
    isOrchestratedMode(options) && !requiresSignedInBrowser(options) && options.connect?.confirmationCode !== false
  );
}

// ============================================
// LOCAL/REMOTE TYPE GUARDS
// ============================================

/**
 * Check if local-or-remote options are local type
 */
export function isOrchestratedLocal(options: LocalOrRemoteAuthOptions): options is LocalAuthOptions {
  return options.mode === 'local';
}

/**
 * Check if local-or-remote options are remote type
 */
export function isOrchestratedRemote(options: LocalOrRemoteAuthOptions): options is RemoteAuthOptions {
  return options.mode === 'remote';
}

// ============================================
// ACCESS HELPERS
// ============================================

/**
 * Check if options allow public/anonymous access
 */
export function allowsPublicAccess(options: AuthOptions): boolean {
  if (options.mode === 'public') return true;
  if (options.mode === 'transparent') return options.allowAnonymous;
  if (options.mode === 'local' || options.mode === 'remote') return options.allowDefaultPublic;
  return false;
}

/**
 * Whether a public server admits anonymous callers, which `foreignTokens: 'auto'` serves a foreign JWT as
 * (BC2-023): unless `publicAccess` lists no tool, no prompt and no resource for them.
 */
export function admitsAnonymousCallers(options: PublicAuthOptions): boolean {
  const publicAccess = options.publicAccess;
  const none = (allowed: 'all' | string[] | undefined) => Array.isArray(allowed) && allowed.length === 0;
  return !(
    publicAccess &&
    none(publicAccess.tools) &&
    none(publicAccess.prompts) &&
    none(publicAccessResourcesOf(publicAccess))
  );
}

/**
 * The resources `publicAccess` lets an anonymous caller read: its `resources`, else what `tools` implies, `'all'`
 * when `tools` is `'all'` (or unset) and none when `tools` is a list, so a server that lists its public tools does
 * not leave every resource readable.
 */
export function publicAccessResourcesOf(publicAccess: {
  tools?: 'all' | string[];
  resources?: 'all' | string[];
}): 'all' | string[] {
  if (publicAccess.resources !== undefined) return publicAccess.resources;
  return Array.isArray(publicAccess.tools) ? [] : 'all';
}

/**
 * Whether remote mode reads its provider's endpoints from the provider's metadata (BC2-024): with
 * `providerConfig.discoveryEnabled: true`, and by default when the config leaves an endpoint unset. With `false`,
 * an endpoint the config does not set is the provider URL followed by a standard path, as 1.x did by default.
 */
export function discoversRemoteEndpoints(providerConfig: RemoteAuthOptions['providerConfig']): boolean {
  if (providerConfig?.discoveryEnabled !== undefined) return providerConfig.discoveryEnabled;
  return !(
    providerConfig?.authEndpoint &&
    providerConfig.tokenEndpoint &&
    providerConfig.userInfoEndpoint &&
    (providerConfig.jwksUri || providerConfig.jwks)
  );
}
