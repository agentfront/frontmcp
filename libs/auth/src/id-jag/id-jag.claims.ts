// The claims of a verified ID-JAG that reach a token or the host: the type and the size each must have. One that has
// another is refused, never left out: a rule that asks for it must not see nothing instead.
import type { SamlSubject } from '../assertion-grants/assertion-grants.types';
import { hasControlCharacter } from '../assertion-grants/wag/wag.claims';
import { WAG_MAX_IDENTIFIER_LENGTH } from '../assertion-grants/wag/wag.constants';
import { normalizeIssuer } from '../jwks/jwks.utils';
import { ID_JAG_CLOCK_TOLERANCE_SECONDS, ID_JAG_MAX_ISSUER_LENGTH, ID_JAG_MAX_SAML_LENGTH } from './id-jag.constants';

type Claims = Readonly<Record<string, unknown>>;

const MAX_EMAIL_LENGTH = 320;
const MAX_TEXT_LENGTH = 256;
const MAX_SCOPE_LENGTH = 4096;
const MAX_METHODS = 16;
const MAX_METHOD_LENGTH = 128;
const MAX_ACTORS = 4;

const SAML_FORMAT = 'saml-nameid';
const SAML_MEMBERS: ReadonlySet<string> = new Set([
  'format',
  'issuer',
  'nameid',
  'nameid_format',
  'name_qualifier',
  'sp_name_qualifier',
  'sp_provided_id',
]);

/** What is wrong with a claim: the text names the claim and never its value, so the server may log it. */
export class IdJagClaimError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdJagClaimError';
  }
}

/** How the provider says that a person signed in, under the claims' own names. */
export interface AssertedSignIn {
  acr?: string;
  amr?: string[];
  auth_time?: number;
}

/** Who acts for a person (RFC 8693 §4.1), and in `act` who acted for them before. */
export interface AssertedActor {
  iss: string;
  sub: string;
  act?: AssertedActor;
}

/** The claims of an ID-JAG besides those that say who the person is there. */
export interface AssertedClaims {
  signIn: AssertedSignIn;
  actor?: AssertedActor;
  audSub?: string;
  samlSubject?: SamlSubject;
}

/** What the claims are read for. */
export interface AssertedClaimsContext {
  /** The entry's `issuer` as our tokens name it: who names an actor that says no issuer. */
  provider: string;
  /** This server's own issuer: no provider names an actor of it. */
  ownIssuer: string;
  /** The entry's `samlIssuer`. */
  samlIssuer?: string;
  nowSeconds: number;
}

/**
 * The claims of a verified ID-JAG, each of its type and size.
 * @throws IdJagClaimError for one that is not, and for `authorization_details`, which this server cannot grant
 */
export function assertedClaimsOf(claims: Claims, context: AssertedClaimsContext): AssertedClaims {
  identifierOf(claims, 'sub');
  textOf(claims, 'email', MAX_EMAIL_LENGTH);
  textOf(claims, 'name', MAX_TEXT_LENGTH);
  textOf(claims, 'scope', MAX_SCOPE_LENGTH);
  refuseAuthorizationDetails(claims['authorization_details']);
  const actor = actorOf(claims['act'], context);
  const audSub = identifierOf(claims, 'aud_sub');
  const { samlIssuer } = context;
  return {
    signIn: signInOf(claims, context.nowSeconds),
    ...(actor !== undefined && { actor }),
    ...(audSub !== undefined && { audSub }),
    ...(samlIssuer !== undefined && { samlSubject: samlSubjectOf(claims['sub_id'], samlIssuer) }),
  };
}

function textOf(claims: Claims, name: string, maxLength: number): string | undefined {
  const value = claims[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new IdJagClaimError(`'${name}' is not a string`);
  if (value.length > maxLength) throw new IdJagClaimError(`'${name}' is longer than ${maxLength} characters`);
  return value;
}

/** A text that names or tells apart something: never empty, and without control characters. */
function identifierOf(claims: Claims, name: string, maxLength = WAG_MAX_IDENTIFIER_LENGTH): string | undefined {
  const value = textOf(claims, name, maxLength);
  if (value === undefined) return undefined;
  if (value === '' || hasControlCharacter(value)) {
    throw new IdJagClaimError(`'${name}' is empty or has control characters`);
  }
  return value;
}

/** `authorization_details` (RFC 9396) narrow what a token may do: one issued without them would allow more. */
function refuseAuthorizationDetails(value: unknown): void {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) return;
  throw new IdJagClaimError("'authorization_details' are not supported");
}

function signInOf(claims: Claims, nowSeconds: number): AssertedSignIn {
  const acr = identifierOf(claims, 'acr', MAX_TEXT_LENGTH);
  const amr = methodsOf(claims['amr']);
  const authTime = signInTimeOf(claims['auth_time'], nowSeconds);
  return {
    ...(acr !== undefined && { acr }),
    ...(amr !== undefined && { amr }),
    ...(authTime !== undefined && { auth_time: authTime }),
  };
}

function methodsOf(amr: unknown): string[] | undefined {
  if (amr === undefined) return undefined;
  const isMethod = (value: unknown): value is string =>
    typeof value === 'string' && value !== '' && value.length <= MAX_METHOD_LENGTH && !hasControlCharacter(value);
  if (Array.isArray(amr) && amr.length <= MAX_METHODS && amr.every(isMethod)) return [...amr];
  throw new IdJagClaimError(`'amr' is not a list of at most ${MAX_METHODS} names of ${MAX_METHOD_LENGTH} characters`);
}

function signInTimeOf(authTime: unknown, nowSeconds: number): number | undefined {
  if (authTime === undefined) return undefined;
  if (typeof authTime !== 'number' || !Number.isFinite(authTime) || authTime < 0) {
    throw new IdJagClaimError("'auth_time' is not a time in seconds");
  }
  if (authTime > nowSeconds + ID_JAG_CLOCK_TOLERANCE_SECONDS) throw new IdJagClaimError("'auth_time' is in the future");
  return authTime;
}

/** The actors of `act`, the current one first. One without `iss` is the provider's; none is this server's. */
function actorOf(value: unknown, context: AssertedClaimsContext, position = 1): AssertedActor | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new IdJagClaimError("'act' is not an object");
  if (position > MAX_ACTORS) throw new IdJagClaimError(`'act' names more than ${MAX_ACTORS} actors`);
  const sub = identifierOf(value, 'sub');
  if (sub === undefined) throw new IdJagClaimError("'act' has no 'sub'");
  const iss = identifierOf(value, 'iss', ID_JAG_MAX_ISSUER_LENGTH) ?? context.provider;
  if (normalizeIssuer(iss) === normalizeIssuer(context.ownIssuer)) {
    throw new IdJagClaimError("'act' names an actor of this server");
  }
  const act = actorOf(value['act'], context, position + 1);
  return { iss, sub, ...(act !== undefined && { act }) };
}

/** The SAML NameID of `sub_id` with all its qualifiers (draft §3.2), which only the issuer of the entry may name. */
function samlSubjectOf(value: unknown, samlIssuer: string): SamlSubject {
  if (!isObject(value)) throw new IdJagClaimError("'sub_id' is not an object");
  if (Object.keys(value).some((name) => !SAML_MEMBERS.has(name))) {
    throw new IdJagClaimError("'sub_id' has a member the SAML NameID format does not define");
  }
  const member = (name: string) => textOf(value, name, ID_JAG_MAX_SAML_LENGTH);
  if (member('format') !== SAML_FORMAT) throw new IdJagClaimError(`'sub_id' is not of the format ${SAML_FORMAT}`);
  if (member('issuer') !== samlIssuer) throw new IdJagClaimError("'sub_id' names another issuer than samlIssuer");
  const nameId = member('nameid');
  if (!nameId) throw new IdJagClaimError("'sub_id' has no 'nameid'");
  const nameIdFormat = member('nameid_format');
  const nameQualifier = member('name_qualifier');
  const spNameQualifier = member('sp_name_qualifier');
  const spProvidedId = member('sp_provided_id');
  return Object.freeze({
    issuer: samlIssuer,
    nameId,
    ...(nameIdFormat !== undefined && { nameIdFormat }),
    ...(nameQualifier !== undefined && { nameQualifier }),
    ...(spNameQualifier !== undefined && { spNameQualifier }),
    ...(spProvidedId !== undefined && { spProvidedId }),
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
