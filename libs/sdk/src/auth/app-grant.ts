// auth/app-grant.ts
import {
  credentialUserOwner,
  grantTimesOfToken,
  incrementalAuthRequiresSignIn,
  isAnonymousSubject,
  isAssertionGrantToken,
  isIssuedWithoutGrantStart,
  signInClaimsOf,
  signIncrementalAuthTicket,
  subjectIdIssuerOf,
  subjectIdOriginOf,
} from '@frontmcp/auth';
import type { AuthInfo } from '@frontmcp/protocol';

import type { EntryLineage, EntryOwnerRef, ScopeEntry } from '../common';
import { AuthorizationRequiredError } from '../errors/authorization-required.error';
import type ProviderRegistry from '../provider/provider.registry';
import { appOwnerIdOf } from '../utils/lineage.utils';
import { appGrantOf, getAuthorizedAppIds, incrementalTicketAudience, mayReachApp } from './authorized-apps.utils';
import { principalOfAuthInfo } from './credential-principal.utils';

/** The parts of a scope that say which apps a caller was granted. */
export type AppGrantScope = Pick<ScopeEntry, 'apps' | 'auth'>;

/**
 * The app an entry belongs to; undefined outside every app. `lineage` is what its registry's `lineageOf` answers, which
 * names the app of a plugin's or an adapter's entry. An entry whose owners name no app (a job, an event, a resource an
 * agent exports) belongs to the app whose providers it is built on.
 */
export function appIdOfEntry(
  scope: Pick<ScopeEntry, 'apps' | 'providers'>,
  entry: { owner: EntryOwnerRef; providers?: ProviderRegistry },
  lineage: EntryLineage = [],
): string | undefined {
  const ownerId = appOwnerIdOf(lineage, entry.owner);
  if (ownerId !== undefined) return ownerId;
  // The app's own registry, also for one below it (an ESM app's loaded version, an agent's private scope)
  const appProviders = entry.providers?.subtreeBelow(scope.providers as ProviderRegistry);
  return appProviders && scope.apps.getApps().find((app) => app.providers === appProviders)?.id;
}

/** Whether the caller's token was granted the app; an entry outside every app (`undefined`) needs no grant. */
export function isAppGranted(scope: AppGrantScope, appId: string | undefined, authInfo: unknown): boolean {
  const options = scope.auth?.options;
  const caller = (authInfo ?? {}) as Partial<AuthInfo>;
  if (appId === undefined || !appGrantOf(options, caller)) return true;
  const app = scope.apps.getApps().find((candidate) => candidate.id === appId) ?? { id: appId, metadata: {} };
  return mayReachApp(options, caller, app);
}

/**
 * The registration the caller gets of an entry that several apps register: the one the registry `found`, or when their
 * token was not granted its app, the first of an app it was granted.
 */
export function grantedRegistration<Entry extends { owner: EntryOwnerRef; providers?: ProviderRegistry }>(
  scope: AppGrantScope & Pick<ScopeEntry, 'providers'>,
  registry: {
    lineageOf(entry: Entry): EntryLineage | undefined;
    registrationsOf(entry: Entry): readonly Entry[];
  },
  found: Entry,
  authInfo: unknown,
): Entry {
  if (!appGrantOf(scope.auth?.options, authInfo as Partial<AuthInfo> | undefined)) return found;
  const isGranted = (entry: Entry) =>
    isAppGranted(scope, appIdOfEntry(scope, entry, registry.lineageOf(entry)), authInfo);
  return isGranted(found) ? found : (registry.registrationsOf(found).find(isGranted) ?? found);
}

/** Refuse a caller whose token was not granted the entry's app, with the page to authorize it, as a tool call does. */
export function assertAppGranted(
  scope: AppGrantScope & Pick<ScopeEntry, 'fullPath'>,
  appId: string | undefined,
  entryName: string,
  authInfo: Partial<AuthInfo> | undefined,
): void {
  if (appId === undefined || isAppGranted(scope, appId, authInfo)) return;
  throw appNotGrantedError(scope, { appId, entryName }, authInfo);
}

/** What a caller asked for whose token was not granted its app. */
interface AppRefusal {
  appId: string;
  entryName: string;
  /** The name to tell the caller. @default entryName */
  toolId?: string;
  /** The scopes the tool asks of its auth providers. */
  requiredScopes?: string[];
}

/**
 * The refusal of a caller whose token was not granted an app: with the page to authorize it, or for the token of an
 * assertion grant (an ID-JAG or a WAG) without one. Its entry's `apps` say what it reaches, and no page adds to them.
 */
export function appNotGrantedError(
  scope: Pick<ScopeEntry, 'auth' | 'fullPath'>,
  { appId, entryName, toolId = entryName, requiredScopes }: AppRefusal,
  authInfo: Partial<AuthInfo> | undefined,
): AuthorizationRequiredError {
  if (holdsAssertionGrantToken(scope, authInfo)) {
    const message =
      `${toolId} can't be used: the app ${appId} is not granted to this account. ` +
      "Your organization's administrator decides which apps it can use.";
    return new AuthorizationRequiredError({ appId, toolId, message });
  }
  const authUrl = progressiveAuthUrl(scope, appId, entryName, authInfo);
  return new AuthorizationRequiredError({ appId, toolId, authUrl, requiredScopes });
}

/** The claims of the caller's token: at `extra.user` on the web/worker transport, at the top level on the Node one. */
function tokenUserOf(authInfo: Partial<AuthInfo> | undefined): AuthInfo['user'] | undefined {
  const extraUser = (authInfo?.extra as { user?: AuthInfo['user'] } | undefined)?.user;
  return extraUser?.sub ? extraUser : authInfo?.user;
}

/** Whether this server issued the caller's token for an assertion grant: only one with a signing secret issues tokens. */
function holdsAssertionGrantToken(scope: Pick<ScopeEntry, 'auth'>, authInfo: Partial<AuthInfo> | undefined): boolean {
  const { signingSecret } = (scope.auth ?? {}) as { signingSecret?: string };
  const user = tokenUserOf(authInfo);
  return !!signingSecret && user !== undefined && isAssertionGrantToken(user as Record<string, unknown>);
}

/**
 * Build the URL for progressive/incremental authorization.
 *
 * It is called where the caller's identity is both known and verified, so the incremental-authorization ticket is
 * minted here (GHSA-2c4g-9c8x-6m8g). The ticket is what later authorizes `/oauth/authorize` to skip the login step;
 * `app`/`tool` are carried purely for display and are re-read from the signed payload server-side.
 *
 * When no verified subject or signing secret is available the URL is emitted WITHOUT a ticket: the user then completes
 * an ordinary login, rather than a credential-free shortcut.
 */
export function progressiveAuthUrl(
  scope: Pick<ScopeEntry, 'auth' | 'fullPath'>,
  appId: string,
  entryName: string,
  authInfo: Partial<AuthInfo> | undefined,
): string {
  const baseUrl = scope.fullPath || '';
  const url = new URL(`${baseUrl}/oauth/authorize`, 'http://placeholder.invalid');
  url.searchParams.set('app', appId);
  url.searchParams.set('tool', entryName);

  const ticket = mintIncrementalTicket(scope, appId, entryName, authInfo);
  if (ticket) url.searchParams.set('ticket', ticket);

  // `baseUrl` may be absolute or path-only; preserve whichever it was.
  return baseUrl.startsWith('http') ? url.toString() : `${url.pathname}${url.search}`;
}

/**
 * Mint a single-use, short-lived incremental-authorization ticket for the verified caller. Returns undefined when the
 * scope has no local signing secret, the request has no verified subject, or their token names no grant to expand.
 */
function mintIncrementalTicket(
  scope: Pick<ScopeEntry, 'auth' | 'fullPath'>,
  appId: string,
  toolId: string,
  authInfo: Partial<AuthInfo> | undefined,
): string | undefined {
  const user = tokenUserOf(authInfo);
  if (!user?.sub) return undefined;
  const sub = user.sub;

  const auth = scope.auth as { signingSecret?: string; userStoreIssuer?: string } | undefined;
  const secret = auth?.signingSecret;
  if (!secret || !namesGrantToExpand(scope, user)) return undefined;
  // Only a server with a signing secret verified this token with its own key, so its `sub_id` is its own claim.
  const subjectIssuer = subjectIdIssuerOf(user as Record<string, unknown>);
  const subjectOrigin = subjectIdOriginOf(user as Record<string, unknown>);
  // The browser that signed this user in redeems the ticket without a sign-in; only the token's client presents it
  const owner = credentialUserOwner(principalOfAuthInfo(sub, authInfo, auth.userStoreIssuer));
  const principal = (authInfo?.extra as { principal?: { clientId?: unknown } } | undefined)?.principal;
  const clientId = typeof principal?.clientId === 'string' && principal.clientId ? principal.clientId : undefined;
  const grantTimes = grantTimesOfToken(user as Record<string, unknown>);
  const priorAppIds = getAuthorizedAppIds(authInfo);

  return signIncrementalAuthTicket(
    {
      sub,
      ...(subjectIssuer !== undefined && { subjectIssuer }),
      ...(subjectOrigin !== undefined && { subjectOrigin }),
      owner,
      ...(clientId !== undefined && { clientId }),
      appId,
      toolId,
      audience: incrementalTicketAudience(scope),
      ...(priorAppIds && priorAppIds.size > 0 ? { priorAppIds: [...priorAppIds] } : {}),
      ...(typeof user.email === 'string' ? { email: user.email } : {}),
      ...(typeof user.name === 'string' ? { name: user.name } : {}),
      claims: signInClaimsOf(user as Record<string, unknown>),
      ...(grantTimes && { grantTimes }),
    },
    secret,
  );
}

/**
 * Whether a caller's link may add an app to what they have. A token of this server without the start of a grant, as an
 * earlier version issued them, has none, so its link is an ordinary sign-in. An anonymous caller never signed in: their
 * link adds the app where `requireSignIn: false` asks nobody to, and is an ordinary sign-in elsewhere.
 */
function namesGrantToExpand(scope: Pick<ScopeEntry, 'auth'>, user: NonNullable<AuthInfo['user']>): boolean {
  if (!isIssuedWithoutGrantStart(user as Record<string, unknown>)) return true;
  return isAnonymousSubject(user.sub) && !incrementalAuthRequiresSignIn(scope.auth?.options);
}
