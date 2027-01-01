/**
 * Incremental-authorization ticket signing (GHSA-2c4g-9c8x-6m8g).
 *
 * Progressive authorization lets an ALREADY-authenticated user expand a grant
 * to one more app without repeating login. That only holds if the server can
 * prove the caller is already authenticated — otherwise "skip the login step"
 * is an authentication bypass.
 *
 * The proof is this ticket. It is minted server-side at the ONLY moment the
 * caller's identity is known and verified: when a `tools/call` is refused with
 * `AuthorizationRequiredError` and the incremental `auth_url` is built. The
 * ticket is an HMAC-SHA256 token over `{ sub, appId, toolId?, priorAppIds?,
 * jti, exp }`, signed with the server secret, and `/oauth/authorize` treats a
 * request as incremental ONLY when it verifies. Without a valid ticket the
 * request is an ordinary login and runs the full credential gate.
 *
 * Reuses `@frontmcp/utils` HMAC signing (`signData`/`verifyData`) — no new
 * crypto — and mirrors {@link signCredentialResumeToken}. The payload contains
 * no secret material; it only authorizes *which* `(sub, app)` grant expansion
 * may skip re-authentication, once, before `exp`.
 */

import { randomUUID, signData, verifyData } from '@frontmcp/utils';

import { isAssertionGrantToken } from '../assertion-grants/assertion-grants.tokens';
import { GrantFromAssertionError } from '../errors/auth-internal.errors';
import { qualifiedUser, type UserStoreOwner } from '../utils/user-store-owner';
import { isGrantTimes, type GrantTimes } from './grant-times';
import { openPendingLogin, sealPendingLogin, type PendingLoginState } from './pending-login';

/** The kind every incremental ticket carries, so no other payload signed with the same secret reads as one. */
export const INCREMENTAL_AUTH_TICKET_KIND = 'incremental-auth';

/**
 * The payload signed into an incremental-authorization ticket.
 */
export interface IncrementalAuthTicketPayload {
  kind: typeof INCREMENTAL_AUTH_TICKET_KIND;
  /** The verified subject the expanded grant will be minted for. */
  sub: string;
  /** The issuer that named `sub`, as the caller's token names it (`sub_id`). */
  subjectIssuer?: string;
  /** Who named `sub`, as the caller's token names it (`sub_id`); absent for a token that names neither. */
  subjectOrigin?: 'issuer' | 'server';
  /** The user with their issuer and tenant, as a browser sign-in names them; absent for a bare subject. */
  qualified?: string;
  /** The OAuth client of the session that got the ticket; only that client may present it. */
  clientId?: string;
  /** The authorization id the provider tokens of the caller's grant are kept under; only beside `clientId`. */
  authorizationId?: string;
  /** App id the grant is being expanded to include. */
  appId: string;
  /** Tool whose call triggered the authorization requirement. */
  toolId?: string;
  /** Apps the caller already holds a grant for, carried forward. */
  priorAppIds?: string[];
  /** The subject's email, name and custom sign-in claims, sealed because the ticket travels in URLs and logs. */
  profile?: string;
  /** The times of the grant the ticket expands, as the caller's token says. */
  grantTimes?: GrantTimes;
  /** The server and endpoint the ticket was minted for; the authorize flow takes a ticket only where this names it. */
  aud?: string;
  /** Unique ticket id, used to enforce single use. */
  jti: string;
  /** Absolute expiry, epoch milliseconds. */
  exp: number;
}

/** Default incremental-ticket TTL: 5 minutes (long enough for a browser round-trip). */
export const DEFAULT_INCREMENTAL_TICKET_TTL_MS = 300_000;

function profileKey(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

function profileBinding(jti: string): string {
  return `incremental-ticket:${jti}`;
}

/**
 * Sign an incremental-authorization ticket (HMAC-SHA256 over the payload).
 *
 * @param input - the verified subject, the target app, and optional context.
 * @param secret - the server signing secret (HMAC key).
 * @returns a compact base64url token string suitable for a URL query param.
 * @throws GrantFromAssertionError when `claims` are those of a token issued for an assertion grant.
 */
export function signIncrementalAuthTicket(
  input: {
    sub: string;
    subjectIssuer?: string;
    subjectOrigin?: 'issuer' | 'server';
    /** The user as a browser sign-in names them, so the browser that signed them in redeems it without a sign-in. */
    owner?: UserStoreOwner;
    /** The OAuth client of the session the ticket is minted for, when its token names one. */
    clientId?: string;
    /** The authorization id of the caller's token; signed only with `clientId`, so its provider tokens stay with that client. */
    authorizationId?: string;
    appId: string;
    toolId?: string;
    priorAppIds?: string[];
    email?: string;
    name?: string;
    /** The custom claims of the subject's sign-in, so the token the grant expansion mints keeps them. */
    claims?: Record<string, unknown>;
    /** The times of the grant the ticket expands, so one expanded without a sign-in ends when it did. */
    grantTimes?: GrantTimes;
    /** The server and endpoint the ticket is for; the authorize flow takes no ticket without it. */
    audience?: string;
    ttlMs?: number;
  },
  secret: string,
): string {
  // What verification refuses is not signed either
  if (isAssertionGrantToken(input.claims ?? {})) throw new GrantFromAssertionError();
  const jti = randomUUID();
  const claims = input.claims && Object.keys(input.claims).length > 0 ? input.claims : undefined;
  const hasProfile = input.email !== undefined || input.name !== undefined || claims !== undefined;
  const payload: IncrementalAuthTicketPayload = {
    kind: INCREMENTAL_AUTH_TICKET_KIND,
    sub: input.sub,
    ...(input.subjectIssuer !== undefined ? { subjectIssuer: input.subjectIssuer } : {}),
    ...(input.subjectOrigin !== undefined ? { subjectOrigin: input.subjectOrigin } : {}),
    ...(typeof input.owner === 'object' ? { qualified: input.owner.qualified } : {}),
    ...(input.clientId !== undefined ? { clientId: input.clientId, authorizationId: input.authorizationId } : {}),
    appId: input.appId,
    ...(input.toolId !== undefined ? { toolId: input.toolId } : {}),
    ...(input.priorAppIds !== undefined ? { priorAppIds: input.priorAppIds } : {}),
    ...(hasProfile
      ? {
          profile: sealPendingLogin(profileKey(secret), profileBinding(jti), {
            sub: input.sub,
            email: input.email,
            name: input.name,
            ...(claims !== undefined ? { claims } : {}),
          }),
        }
      : {}),
    ...(input.grantTimes !== undefined ? { grantTimes: input.grantTimes } : {}),
    ...(input.audience !== undefined ? { aud: input.audience } : {}),
    jti,
    exp: Date.now() + (input.ttlMs ?? DEFAULT_INCREMENTAL_TICKET_TTL_MS),
  };
  // signData yields a JSON `{ data, sig, v }`; base64url-encode it so the whole
  // thing is a single opaque URL-safe token.
  const signedJson = signData(payload, { secret });
  return Buffer.from(signedJson, 'utf8').toString('base64url');
}

/**
 * Verify an incremental-authorization ticket: constant-time signature check
 * (via {@link verifyData}) AND expiry enforcement.
 *
 * Single use is enforced separately, by the caller, against the ticket's `jti`
 * — a signature check alone cannot detect replay.
 *
 * @param token - the base64url token from {@link signIncrementalAuthTicket}.
 * @param secret - the server signing secret (must match the signing secret).
 * @param now - current time (epoch ms), injectable for tests. @default Date.now()
 * @returns the verified payload, or null when the signature is invalid, the
 *   token is malformed, it has expired, or its claims are those of an assertion
 *   grant's token, which no grant is expanded for.
 */
export function verifyIncrementalAuthTicket(
  token: string,
  secret: string,
  now: number = Date.now(),
): IncrementalAuthTicketPayload | null {
  let signedJson: string;
  try {
    signedJson = Buffer.from(token, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const payload = verifyData<IncrementalAuthTicketPayload>(signedJson, { secret });
  if (!payload) return null;
  // Shape + expiry checks (defense in depth — verifyData only proves integrity).
  // `exp` must be finite (reject NaN/Infinity, which `typeof === 'number'` would
  // otherwise admit and make the `now >= exp` comparison meaningless).
  if (payload.kind !== INCREMENTAL_AUTH_TICKET_KIND) return null;
  if (typeof payload.sub !== 'string' || payload.sub.length === 0) return null;
  if (typeof payload.appId !== 'string' || payload.appId.length === 0) return null;
  if (typeof payload.jti !== 'string' || payload.jti.length === 0) return null;
  if (!Number.isFinite(payload.exp)) return null;
  if (payload.grantTimes !== undefined && !isGrantTimes(payload.grantTimes)) return null;
  if (payload.toolId !== undefined && typeof payload.toolId !== 'string') return null;
  if (payload.profile !== undefined && typeof payload.profile !== 'string') return null;
  if (payload.aud !== undefined && typeof payload.aud !== 'string') return null;
  if (payload.qualified !== undefined && (typeof payload.qualified !== 'string' || !payload.qualified)) return null;
  if (payload.clientId !== undefined && (typeof payload.clientId !== 'string' || !payload.clientId)) return null;
  if (payload.authorizationId !== undefined && typeof payload.authorizationId !== 'string') return null;
  if (payload.subjectIssuer !== undefined && (typeof payload.subjectIssuer !== 'string' || !payload.subjectIssuer)) {
    return null;
  }
  if (payload.subjectOrigin !== undefined && payload.subjectOrigin !== 'issuer' && payload.subjectOrigin !== 'server') {
    return null;
  }
  if (
    payload.priorAppIds !== undefined &&
    (!Array.isArray(payload.priorAppIds) || payload.priorAppIds.some((id) => typeof id !== 'string'))
  ) {
    return null;
  }
  if (now >= payload.exp) {
    return null; // expired
  }
  if (isAssertionGrantToken(openIncrementalAuthTicketProfile(payload, secret)?.claims ?? {})) return null;
  return payload;
}

/**
 * The subject, email, name and custom sign-in claims a verified ticket carries, for the token its grant expansion
 * mints. Undefined when the ticket carries no profile, or one that doesn't open for its subject.
 */
export function openIncrementalAuthTicketProfile(
  payload: IncrementalAuthTicketPayload,
  secret: string,
): PendingLoginState | undefined {
  if (!payload.profile) return undefined;
  const login = openPendingLogin(profileKey(secret), profileBinding(payload.jti), payload.profile);
  if (login?.sub !== payload.sub) return undefined;
  return { sub: login.sub, email: login.email, name: login.name, ...(login.claims ? { claims: login.claims } : {}) };
}

/** The user a verified ticket was minted for, as a browser sign-in names them. */
export function incrementalAuthTicketOwner(payload: IncrementalAuthTicketPayload): UserStoreOwner {
  return payload.qualified === undefined ? payload.sub : qualifiedUser(payload.sub, payload.qualified);
}
