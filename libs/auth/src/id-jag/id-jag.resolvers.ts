// The host's answer to whose user an ID-JAG names (`assertionGrants.resolvePerson`): asked, and checked field by field.
import type {
  AssertedPerson,
  AssertionGrantsOptions,
  IdJagGrantEntry,
  ResolvedPerson,
} from '../assertion-grants/assertion-grants.types';
import { isUnverifiedEmail } from '../utils/sign-in-claims';
import type { IdJagClaims } from './id-jag';
import type { AssertedClaims } from './id-jag.claims';
import { ID_JAG_RESOLVER_TIMEOUT_MS } from './id-jag.constants';

/** Thrown when `resolvePerson` failed, took too long, or answered what names nobody. */
export class PersonResolverError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PersonResolverError';
  }
}

export interface PersonQuestion {
  entry: IdJagGrantEntry;
  claims: IdJagClaims;
  asserted: Pick<AssertedClaims, 'audSub' | 'samlSubject'>;
  /** The tenant the entry or the ID-JAG names. */
  tenant?: string;
  clientId: string;
  /** The scopes the token would have. */
  scopes: readonly string[];
}

/** What an answer may name. */
export interface PersonLimits {
  /** The tenants it may name; undefined for any. */
  tenants?: readonly string[];
  /** The issuer as a provider that users of this server sign in through names them with it; undefined for none. */
  signInIssuer: (issuer: string) => string | undefined;
}

/** The verified facts the host is given: never the ID-JAG, and the email with whether the provider verified it. */
export function assertedPersonOf({
  entry,
  claims,
  asserted: { audSub, samlSubject },
  tenant,
  clientId,
  scopes,
}: PersonQuestion): Readonly<AssertedPerson> {
  const { email, name, aud_tenant: audTenant } = claims;
  return Object.freeze({
    issuer: entry.issuer,
    ...(entry.id !== undefined && { entryId: entry.id }),
    ...(entry.organization !== undefined && { organization: entry.organization }),
    subject: claims.sub,
    ...(typeof email === 'string' && email !== '' && { email }),
    emailVerified: typeof email === 'string' && email !== '' && !isUnverifiedEmail(claims, entry),
    ...(typeof name === 'string' && { name }),
    ...(tenant !== undefined && { tenant }),
    ...(typeof audTenant === 'string' && { audTenant }),
    ...(audSub !== undefined && { audSub }),
    ...(samlSubject !== undefined && { samlSubject }),
    clientId,
    scopes: Object.freeze([...scopes]),
  });
}

/**
 * Ask the host whose user the person of a verified ID-JAG is: a user of this server, no account, or undefined when they
 * stay a user of their provider. Any other answer is an error, so a mistake of the host never reads as one of these.
 * @throws PersonResolverError when the host failed, took too long, or answered something else
 */
export async function askForPerson(
  resolver: NonNullable<AssertionGrantsOptions['resolvePerson']>,
  question: PersonQuestion,
  limits: PersonLimits,
): Promise<ResolvedPerson | 'no account' | undefined> {
  let answer: unknown;
  try {
    answer = await settledWithin(ID_JAG_RESOLVER_TIMEOUT_MS, async () => resolver(assertedPersonOf(question)));
  } catch (error) {
    throw new PersonResolverError('auth.assertionGrants.resolvePerson failed', { cause: error });
  }
  if (answer === undefined) return undefined;
  if (answer === false) return 'no account';
  const problem = answerProblem(answer, limits);
  if (problem !== undefined) throw new PersonResolverError(`auth.assertionGrants.resolvePerson answered ${problem}`);
  const { sub, issuer, tenant, scopes, email, name, keepSignIn } = answer as ResolvedPerson;
  return {
    sub,
    ...(issuer !== undefined && { issuer: limits.signInIssuer(issuer) }),
    ...(tenant !== undefined && { tenant }),
    ...(scopes !== undefined && { scopes: [...scopes] }),
    ...(email !== undefined && { email }),
    ...(name !== undefined && { name }),
    ...(keepSignIn !== undefined && { keepSignIn }),
  };
}

function answerProblem(answer: unknown, { tenants, signInIssuer }: PersonLimits): string | undefined {
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
    return 'no { sub }, no false and no undefined';
  }
  const { sub, issuer, tenant, scopes, email, name, keepSignIn } = answer as Record<string, unknown>;
  if (!isText(sub)) return 'a user without a sub';
  if (issuer !== undefined && !(isText(issuer) && signInIssuer(issuer) !== undefined)) {
    return 'an issuer that no provider people sign in through here names them with';
  }
  if (tenant !== undefined && !isText(tenant)) return 'a tenant that is no text';
  if (tenant !== undefined && tenants !== undefined && !tenants.includes(tenant)) {
    return 'another tenant than the entry or the ID-JAG names';
  }
  if (scopes !== undefined && !(Array.isArray(scopes) && scopes.every(isText)))
    return 'scopes that are no list of text';
  if ((email !== undefined && !isText(email)) || (name !== undefined && !isText(name))) {
    return 'an email or a name that is no text';
  }
  if (keepSignIn !== undefined && typeof keepSignIn !== 'boolean') return 'a keepSignIn that is no boolean';
  return undefined;
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** What `work` settles with, or an error once `ms` passed: a host callback that hangs does not hold a request for ever. */
export async function settledWithin<T>(ms: number, work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work(), late]);
  } finally {
    clearTimeout(timer);
  }
}
