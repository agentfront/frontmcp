import {
  createSecurityContext,
  SecurityResolver,
  type ParameterMapper,
  type ResolvedSecurity,
  type SecurityContext,
  type SecurityParameterInfo,
} from 'mcp-from-openapi';

export type CredentialEntry = ParameterMapper & { security: SecurityParameterInfo };
type CustomResolver = NonNullable<SecurityContext['customResolver']>;

/** For an entry on its own, as if the operation took no other alternative. */
const NO_CHOICE = {
  alternatives: undefined,
  alternativeScopes: undefined,
  clientCertificates: undefined,
  optional: undefined,
};

/** What a call has to choose its credentials from, where a function of `authProviderMapper` returned one. */
export interface CallerCredentials {
  /** What the functions returned, by the name of the security scheme. */
  returned: ReadonlyMap<string, string>;
  staticAuth: Partial<SecurityContext>;
  /** What the tool input has for a security scheme, by its name, as it is placed in the request. */
  fromInput: ReadonlyMap<string, ResolvedSecurity>;
  /** Whether `additionalHeaders` have the credential of an entry; `false` only if they replace it with none. */
  isInHeaders: (entry: ParameterMapper) => boolean | undefined;
  /** Whether a `headersMapper` can still add what is missing. */
  canBeCompleted: boolean;
  /** The cookie names of every API key scheme in the document. */
  documentCookies: ReadonlySet<string>;
}

/**
 * The credentials of a call, by the first of these that applies:
 *
 * 1. The returned ones alone, where they are all that one alternative of the operation needs.
 * 2. An alternative with a returned one, where `staticAuth`, `additionalHeaders` and the tool input have the others.
 * 3. An alternative that these fill without a returned one.
 * 4. What there is of the credentials that are all needed.
 *
 * A returned credential is sent for its own scheme only. Where one can't be sent, as for digest, the result is
 * `undefined`, and the call is to be refused. The tool input is used for a scheme that nothing else has a credential for.
 */
export async function resolveCallerCredentials(
  mapper: ParameterMapper[],
  caller: CallerCredentials,
): Promise<ResolvedSecurity | undefined> {
  const { returned, staticAuth, fromInput } = caller;
  const resolver = new SecurityResolver();
  const entries = mapper.filter((entry): entry is CredentialEntry => entry.security !== undefined);
  const own = contextOf(entries, returned, {});
  const all = contextOf(entries, returned, staticAuth);

  const resolve = async (chosen: CredentialEntry[], context: SecurityContext) =>
    withoutBlanks(await resolver.resolve(chosen, context));
  // Asked of the text that is sent. In a query any text can be, so one that a header can't carry is refused later
  const hasTextIn = (context: SecurityContext) => async (entry: CredentialEntry) => {
    const security = { ...entry.security, ...NO_CHOICE };
    const { query } = await resolve([{ ...entry, security, type: 'query' }], context);
    return Object.keys(query).length > 0;
  };
  const isFilledIn = (context: SecurityContext) => async (entry: CredentialEntry) =>
    caller.isInHeaders(entry) !== false && hasTextIn(context)(entry);
  const isEnough = (needed: CredentialEntry[]) => every(needed, hasTextIn(own));
  const isCarried = (entry: CredentialEntry) => caller.isInHeaders(entry) ?? fromInput.has(entry.security.scheme);
  const isComplete = (needed: CredentialEntry[]) =>
    every(needed, async (entry) => isCarried(entry) || (await isFilledIn(all)(entry)));

  const unusable = new Set<string>();
  for (const entry of entries) {
    const { scheme } = entry.security;
    if (returned.has(scheme) && !(await isFilledIn(own)(entry))) unusable.add(scheme);
  }
  const isUnusable = ({ security }: CredentialEntry) => unusable.has(security.scheme);

  const place = async (chosen: CredentialEntry[]) => {
    const isOwnOnly = unusable.size > 0 && (chosen.length === 0 || chosen.some(isUnusable));
    const context = isOwnOnly ? own : all;
    const filled = await resolve(chosen, context);
    // Of two for one header the first one listed stays, so it is written last
    const first = await resolve([...chosen].reverse(), own);
    const cookieHeaders = Object.entries(first.headers).filter(([name]) => name.toLowerCase() === 'cookie');
    const returnedCookies = cookieHeaders.flatMap(([, text]) =>
      text.split(';').map((pair) => pair.split('=')[0].trim()),
    );
    const documentCookies = new Set([...caller.documentCookies, ...returnedCookies]);
    const others = otherCookies(entries, { ...caller, documentCookies });
    const cookies = cookieHeaders.length > 0 ? others : { ...others, ...filled.cookies };
    let placed = mergeSecurity(first, { ...filled, cookies });
    for (const entry of [...chosen, ...entries]) {
      const input = fromInput.get(entry.security.scheme);
      if (!input || returned.has(entry.security.scheme)) continue;
      if (!(await isFilledIn(context)(entry))) placed = mergeSecurity(placed, input);
    }
    return placed;
  };

  const alternatives = alternativesOf(entries, Boolean(staticAuth.clientCertificate));
  const withReturned = alternatives.filter((needed) =>
    needed.some((entry) => returned.has(entry.security.scheme) && !isUnusable(entry)),
  );
  const candidates = unusable.size > 0 ? withReturned : [...withReturned, ...alternatives];
  const complete = (await firstOf(alternatives, isEnough)) ?? (await firstOf(candidates, isComplete));
  const chosen = complete ?? (caller.canBeCompleted ? withReturned[0] : undefined);
  if (chosen) return place(chosen);
  if (unusable.size > 0) {
    const isOptional = entries.some(({ security }) => security.optional);
    const isFilledElsewhere = caller.canBeCompleted || alternatives.some((needed) => needed.every(isCarried));
    return isOptional || isFilledElsewhere ? place([]) : undefined;
  }

  const allNeeded = entries.filter(({ security }) => security.alternatives === undefined);
  const isSent = await firstOf(allNeeded, async (entry) => canGoAlone(entry, entries, returned) && isComplete([entry]));
  return place(isSent ? allNeeded : []);
}

async function firstOf<T>(items: T[], fits: (item: T) => Promise<boolean>): Promise<T | undefined> {
  for (const item of items) if (await fits(item)) return item;
  return undefined;
}

async function every<T>(items: T[], fits: (item: T) => Promise<boolean>): Promise<boolean> {
  for (const item of items) if (!(await fits(item))) return false;
  return true;
}

/** Whether a text is more than blanks and the name of a scheme, as in `Bearer `. */
export function holdsCredential(text: string): boolean {
  return !/^(?:\s|(?:bearer|basic)(?=\s|$))*$/i.test(text);
}

/** What is placed without the blank texts, which would keep a credential of another source out of their place. */
function withoutBlanks(placed: ResolvedSecurity): ResolvedSecurity {
  const credentialsIn = (values: Record<string, string>) =>
    Object.fromEntries(Object.entries(values).filter(([, text]) => holdsCredential(text)));
  return {
    ...placed,
    headers: credentialsIn(placed.headers),
    query: credentialsIn(placed.query),
    cookies: credentialsIn(placed.cookies),
  };
}

/** Both groups of credentials; of two for one place, the one of the first group. Header names have no case. */
export function mergeSecurity(first: ResolvedSecurity, others: ResolvedSecurity): ResolvedSecurity {
  const headers = [...Object.entries(others.headers), ...Object.entries(first.headers)];
  const byName = new Map(headers.map((header) => [header[0].toLowerCase(), header]));
  return {
    ...others,
    ...first,
    headers: Object.fromEntries(byName.values()),
    query: { ...others.query, ...first.query },
    cookies: { ...others.cookies, ...first.cookies },
  };
}

/** The entries of each alternative the operation takes, as if it took no other; all of them where it has no choice. */
export function alternativesOf(entries: CredentialEntry[], hasCertificate: boolean): CredentialEntry[][] {
  const indexes = new Set(entries.flatMap(({ security }) => security.alternatives ?? []));
  if (indexes.size === 0) return [entries];
  const certificates = entries.flatMap(({ security }) => security.clientCertificates ?? []);
  return [...indexes]
    .filter((index) => hasCertificate || !certificates.some(({ alternatives }) => alternatives.includes(index)))
    .sort((first, second) => first - second)
    .map((index) =>
      entries.flatMap((entry) => {
        const { alternatives, alternativeScopes, scopes } = entry.security;
        const position = alternatives?.indexOf(index) ?? -1;
        const security = {
          ...entry.security,
          ...NO_CHOICE,
          scopes: alternativeScopes?.[position] ?? scopes,
        };
        return position < 0 ? [] : [{ ...entry, security }];
      }),
    );
}

/** What is sent for a returned credential; `undefined` for a scheme that takes more than one text, such as digest. */
function sentValueOf({ type, httpScheme = 'bearer' }: SecurityParameterInfo, credential?: string): string | undefined {
  if (credential === undefined || type === 'apiKey') return credential;
  if (type !== 'http' || httpScheme.toLowerCase() === 'bearer') return `Bearer ${credential}`;
  return httpScheme.toLowerCase() === 'basic' ? `Basic ${credential}` : undefined;
}

/** The `customResolver` of a context, asked once for each scheme and its scopes. */
export function askingOnce(context: Partial<SecurityContext>): CustomResolver {
  const answers = new Map<string, ReturnType<CustomResolver> | undefined>();
  return async (security) => {
    const question = JSON.stringify([security.scheme, security.scopes]);
    if (!answers.has(question)) answers.set(question, context.customResolver?.(security));
    return answers.get(question);
  };
}

/** The context that fills each scheme from its returned credential, and only a scheme without one from `staticAuth`. */
function contextOf(
  entries: CredentialEntry[],
  returned: ReadonlyMap<string, string>,
  staticAuth: Partial<SecurityContext>,
): SecurityContext {
  const keySchemes = new Set(entries.flatMap(({ security }) => (security.type === 'apiKey' ? [security.scheme] : [])));
  const askServer = askingOnce(staticAuth);
  return createSecurityContext({
    ...staticAuth,
    cookies: undefined,
    apiKey: keySchemes.size === 1 ? staticAuth.apiKey : undefined,
    customResolver: async (security) => {
      if (returned.has(security.scheme)) return sentValueOf(security, returned.get(security.scheme)) ?? '';
      const cookie = security.apiKeyIn === 'cookie' ? ownValue(staticAuth.cookies, security.apiKeyName) : undefined;
      return cookie ?? askServer(security);
    },
  });
}

/** The cookies of `staticAuth` that are no credential of the operation, nor of another one in the document. */
function otherCookies(
  entries: CredentialEntry[],
  { staticAuth, documentCookies }: CallerCredentials,
): Record<string, string> {
  const isCredential = (name: string) =>
    documentCookies.has(name) || entries.some(({ type, key }) => type === 'cookie' && key === name);
  return Object.fromEntries(Object.entries(staticAuth.cookies ?? {}).filter(([name]) => !isCredential(name)));
}

/** Whether a request goes out with this credential while another one it needs is missing, as in earlier versions. */
function canGoAlone(
  { security }: CredentialEntry,
  entries: CredentialEntry[],
  returned: ReadonlyMap<string, string>,
): boolean {
  if (!returned.has(security.scheme)) return true;
  if (security.type === 'apiKey') return entries.filter((entry) => entry.security.type === 'apiKey').length === 1;
  const hasBearer = entries.some((entry) => entry.security.httpScheme?.toLowerCase() === 'bearer');
  return security.type !== 'openIdConnect' || hasBearer;
}

export function ownValue(values: Record<string, string> | undefined, name: string | undefined): string | undefined {
  return values && name !== undefined && Object.hasOwn(values, name) ? values[name] : undefined;
}
