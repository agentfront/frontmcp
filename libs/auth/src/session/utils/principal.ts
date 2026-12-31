/**
 * Who a token speaks for: a person who signed in, or a machine (an OAuth client acting for itself), told apart from
 * the token's claims, and how a server says so itself where its identity provider marks machines another way.
 */
import { WAG_GRANT_PROFILE } from '../../assertion-grants/wag/wag.constants';
import { machineClientOf } from '../../authorization/machine-client';

/**
 * `'person'`: a person signed in. `'machine'`: a client acting for itself. `'anonymous'`: no one signed in, or the
 * server's `principal` resolver could not tell who did.
 */
export type PrincipalKind = 'person' | 'machine' | 'anonymous';

/** The caller a request's token speaks for. */
export interface AuthPrincipal {
  readonly kind: PrincipalKind;
  /** The token's subject: `sub`, else, for a client's own token, `client_id` or `azp`; empty for an anonymous caller. */
  readonly sub: string;
  /** The OAuth client the token was issued to: `client_id`, else `azp`, else `cid`. */
  readonly clientId?: string;
  /** When the person signed in, in epoch seconds: the token's `auth_time`, unless over 60 seconds after its `iat`. */
  readonly authTime?: number;
  /** How the token was obtained, when it says (`client_credentials` from Auth0's `gty`). */
  readonly grantType?: string;
  /**
   * The workload a token this server issued for a Workload Authorization Grant speaks for.
   * @experimental
   */
  readonly workload?: WorkloadPrincipal;
}

/**
 * The workload behind a token this server issued for a Workload Authorization Grant.
 * @experimental
 */
export interface WorkloadPrincipal {
  /** The Workload Identity Provider's issuer. */
  readonly issuer: string;
  /** The grant's `sub`, unique within the entry. */
  readonly subject: string;
  /** The id of the `auth.assertionGrants` entry that trusted the provider. */
  readonly entry: string;
}

/**
 * Where a token came from, as the caller verified it.
 * @experimental
 */
export interface PrincipalDetectionOptions {
  /**
   * The token was issued by this server (its own `iss`, local or remote mode); only then is a WAG `gty` a workload. A
   * machine is then a client whose subject this server wrote (`client:...`), and nobody else.
   */
  issuedHere?: boolean;
}

/**
 * Decides the principal of a verified token, for an identity provider that marks machines another way: it gets the
 * token's claims and the principal FrontMCP detected, and returns the fields to change (`{ kind: 'machine' }`), or
 * `undefined` to keep the detected one. It may be async. One that throws, or answers something that is not a principal
 * (not an object, an unknown `kind`, a non-string `clientId` or `grantType`, a non-finite `authTime`), makes the caller
 * `'anonymous'`, so no rule on the principal admits it.
 */
export type PrincipalResolver = (
  claims: Readonly<Record<string, unknown>>,
  detected: AuthPrincipal,
) => Partial<AuthPrincipal> | undefined | Promise<Partial<AuthPrincipal> | undefined>;

const PRINCIPAL_KINDS: ReadonlySet<string> = new Set(['person', 'machine', 'anonymous']);

/** `gty` values (Auth0) that name the client-credentials grant. */
const CLIENT_CREDENTIALS_GRANTS: ReadonlySet<string> = new Set(['client-credentials', 'client_credentials']);

/**
 * Besides `sub`, the claims {@link detectPrincipal} reads to tell a person from a machine: the grant (`gty`), the
 * token type (`idtyp`), and the client a subject equal to it names (`client_id`, `azp`, `cid`, `appid`).
 */
export const PRINCIPAL_KIND_CLAIMS: ReadonlySet<string> = new Set(['gty', 'idtyp', 'client_id', 'azp', 'cid', 'appid']);

/** Claims a token carries when a person signed in for it: the sign-in session and time, the person's address or name. */
const PERSON_SIGN_IN_CLAIMS = ['sid', 'auth_time', 'email', 'preferred_username'] as const;

/** Seconds a token's `auth_time` may be later than its `iat`, for an identity provider whose clocks disagree. */
const AUTH_TIME_SKEW_SECONDS = 60;

function stringClaim(claims: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = claims[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function numberClaim(claims: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = claims[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A value as a message shows it: a string quoted, anything else as `String()` gives it. */
function shown(value: unknown): string {
  return typeof value === 'string' ? `"${value}"` : String(value);
}

/** The first field that keeps `value` from being a principal, as `field value`; undefined for a principal. */
function invalidPrincipalField(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return `value ${shown(value)}`;
  const { kind, sub, clientId, authTime, grantType } = value as Record<string, unknown>;
  if (typeof kind !== 'string' || !PRINCIPAL_KINDS.has(kind)) return `kind ${shown(kind)}`;
  if (typeof sub !== 'string') return `sub ${shown(sub)}`;
  if (clientId !== undefined && typeof clientId !== 'string') return `clientId ${shown(clientId)}`;
  if (authTime !== undefined && !(typeof authTime === 'number' && Number.isFinite(authTime))) {
    return `authTime ${shown(authTime)}`;
  }
  if (grantType !== undefined && typeof grantType !== 'string') return `grantType ${shown(grantType)}`;
  const { workload } = value as Record<string, unknown>;
  if (workload !== undefined && workloadOf(workload) === undefined) return `workload ${shown(workload)}`;
  return undefined;
}

/** A workload principal with only its three string fields, or undefined when `value` is not one. */
function workloadOf(value: unknown): WorkloadPrincipal | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { issuer, subject, entry } = value as Record<string, unknown>;
  if (typeof issuer !== 'string' || typeof subject !== 'string' || typeof entry !== 'string') return undefined;
  return Object.freeze({ issuer, subject, entry });
}

/** The workload a WAG token's `wag` claim names: `{ iss, sub, entry }`, each a non-empty string. */
function workloadOfClaim(claims: Readonly<Record<string, unknown>>): WorkloadPrincipal | undefined {
  const claim = claims['wag'];
  if (typeof claim !== 'object' || claim === null || Array.isArray(claim)) return undefined;
  const iss = stringClaim(claim as Record<string, unknown>, 'iss');
  const sub = stringClaim(claim as Record<string, unknown>, 'sub');
  const entry = stringClaim(claim as Record<string, unknown>, 'entry');
  if (iss === undefined || sub === undefined || entry === undefined) return undefined;
  return Object.freeze({ issuer: iss, subject: sub, entry });
}

/**
 * Whether `value` is a principal: a known kind, a string subject, and, when present, a string `clientId` and
 * `grantType` and a finite `authTime`.
 */
export function isAuthPrincipal(value: unknown): value is AuthPrincipal {
  return invalidPrincipalField(value) === undefined;
}

/** Whether a token names the client-credentials grant (`gty`) or Microsoft Entra marks it an app token (`idtyp`). */
function namesClientToken(claims: Readonly<Record<string, unknown>>): boolean {
  const gty = stringClaim(claims, 'gty');
  return (gty !== undefined && CLIENT_CREDENTIALS_GRANTS.has(gty)) || claims['idtyp'] === 'app';
}

/**
 * The subject a token names: its `sub`. A token without a string `sub` is named by its client (`client_id`, else
 * `azp`) only when it is the client's own: it names the client-credentials grant, it is an app token, or it carries
 * none of the claims a person's sign-in adds (`sid`, `auth_time`, `email`, `preferred_username`). Empty otherwise.
 */
export function tokenSubject(claims: Readonly<Record<string, unknown>>): string {
  const sub = claims['sub'];
  if (typeof sub === 'string') return sub;
  const client = stringClaim(claims, 'client_id') ?? stringClaim(claims, 'azp');
  const clientOwn = namesClientToken(claims) || PERSON_SIGN_IN_CLAIMS.every((key) => claims[key] === undefined);
  return client !== undefined && clientOwn ? client : '';
}

/** When the person signed in: the token's `auth_time`, unless over 60 seconds after its `iat` (without one, now). */
export function authTimeOf(claims: Readonly<Record<string, unknown>>): number | undefined {
  const authTime = numberClaim(claims, 'auth_time');
  const latest = (numberClaim(claims, 'iat') ?? Date.now() / 1000) + AUTH_TIME_SKEW_SECONDS;
  return authTime !== undefined && authTime <= latest ? authTime : undefined;
}

/** The fields of a principal, without anything else a resolver answered. */
function principalFields(value: Partial<AuthPrincipal>): Partial<AuthPrincipal> {
  const { kind, sub, clientId, authTime, grantType, workload } = value;
  return {
    kind,
    sub,
    ...(clientId !== undefined ? { clientId } : {}),
    ...(authTime !== undefined ? { authTime } : {}),
    ...(grantType !== undefined ? { grantType } : {}),
    ...(workload !== undefined ? { workload } : {}),
  };
}

/**
 * The principal a token's claims name. A machine when the token says it was issued by the client-credentials grant
 * (`gty`), when Microsoft Entra marks an app token (`idtyp: 'app'`), or when its subject is the client it was issued
 * to (`sub` equal to `client_id`, `azp`, `cid` or `appid`, as RFC 9068 §2.2 has it for a client acting for itself,
 * and as it is for a client's own token without `sub`, see {@link tokenSubject}). Anonymous when it names no subject
 * (`sub` missing, empty or `anon:…`, and not a client's own token). A person otherwise.
 */
export function detectPrincipal(
  claims: Readonly<Record<string, unknown>>,
  options: PrincipalDetectionOptions = {},
): AuthPrincipal {
  const workload = stringClaim(claims, 'gty') === WAG_GRANT_PROFILE ? workloadPrincipalOf(claims, options) : undefined;
  if (workload !== undefined) return workload;
  const sub = tokenSubject(claims);
  const clientId = stringClaim(claims, 'client_id') ?? stringClaim(claims, 'azp') ?? stringClaim(claims, 'cid');
  const authTime = authTimeOf(claims);
  const gty = stringClaim(claims, 'gty');
  const grantType = grantTypeOf(gty);
  const details = {
    sub,
    ...(clientId !== undefined ? { clientId } : {}),
    ...(authTime !== undefined ? { authTime } : {}),
    ...(grantType !== undefined ? { grantType } : {}),
  };
  if (sub === '' || sub.startsWith('anon:')) return { kind: 'anonymous', ...details };
  const subjectIsClient = ['client_id', 'azp', 'cid', 'appid'].some((key) => stringClaim(claims, key) === sub);
  // This server names its clients in a namespace no person signs in under, whatever else a provider says of one
  const machine =
    options.issuedHere === true ? machineClientOf(claims) !== undefined : namesClientToken(claims) || subjectIsClient;
  if (machine) return { kind: 'machine', ...details };
  const { grantType: named, ...person } = details;
  const isOwnWord = options.issuedHere !== true || named !== 'client_credentials';
  return { kind: 'person', ...person, ...(named !== undefined && isOwnWord && { grantType: named }) };
}

/** The grant a token's `gty` names; a WAG `gty` names one only on a token this server issued. */
function grantTypeOf(gty: string | undefined): string | undefined {
  if (gty === undefined || gty === WAG_GRANT_PROFILE) return undefined;
  return CLIENT_CREDENTIALS_GRANTS.has(gty) ? 'client_credentials' : gty;
}

/**
 * The machine principal of a WAG token this server issued: its `wag` claim names the workload, and it has no client.
 * Undefined for a token from another issuer, or one without a well-formed `wag` claim.
 */
function workloadPrincipalOf(
  claims: Readonly<Record<string, unknown>>,
  options: PrincipalDetectionOptions,
): AuthPrincipal | undefined {
  if (options.issuedHere !== true) return undefined;
  const workload = workloadOfClaim(claims);
  const sub = stringClaim(claims, 'sub');
  if (workload === undefined || sub === undefined) return undefined;
  return { kind: 'machine', sub, grantType: WAG_GRANT_PROFILE, workload };
}

/** The principal of a caller the server's `mode` admitted: {@link detectPrincipal}'s, but a static key names a machine. */
export function detectPrincipalForMode(claims: Readonly<Record<string, unknown>>, mode: string): AuthPrincipal {
  const detected = detectPrincipal(claims);
  return mode === 'static' ? { ...detected, kind: 'machine' } : detected;
}

/**
 * The principal of a token: the one {@link detectPrincipal} finds, with the fields `resolver` changes. A resolver
 * that throws, or answers what a principal cannot hold, is reported to `onError` and makes the principal
 * `'anonymous'`: the server cannot tell who the caller is, so a rule on the principal admits neither people nor
 * machines.
 */
export async function resolvePrincipal(
  claims: Readonly<Record<string, unknown>>,
  resolver?: PrincipalResolver,
  onError?: (message: string) => void,
  options: PrincipalDetectionOptions = {},
): Promise<AuthPrincipal> {
  const detected = detectPrincipal(claims, options);
  if (!resolver) return detected;
  let problem: string;
  try {
    const changes: unknown = await resolver(claims, detected);
    if (changes === undefined) return detected;
    const isObject = typeof changes === 'object' && changes !== null && !Array.isArray(changes);
    const resolved = isObject ? principalFields({ ...detected, ...changes }) : changes;
    const invalid = invalidPrincipalField(resolved);
    if (invalid === undefined) return resolved as AuthPrincipal;
    problem = `The principal resolver answered a principal FrontMCP cannot use (${invalid})`;
  } catch (error) {
    problem = `The principal resolver failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  onError?.(`${problem}; the caller is treated as anonymous`);
  return { ...detected, kind: 'anonymous' };
}
