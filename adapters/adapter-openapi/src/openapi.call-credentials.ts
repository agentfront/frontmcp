import {
  SecurityResolver,
  type ParameterMapper,
  type ResolvedSecurity,
  type SecurityContext,
  type SecurityParameterInfo,
} from 'mcp-from-openapi';

type CredentialEntry = ParameterMapper & { security: SecurityParameterInfo };

/** For an entry on its own, as if the operation took no other alternative. */
export const NO_CHOICE = {
  alternatives: undefined,
  alternativeScopes: undefined,
  clientCertificates: undefined,
  optional: undefined,
};

/** What a call has to choose its credentials from. */
export interface CallerCredentials {
  /** What the functions of `authProviderMapper` returned, by the name of the security scheme. */
  returned: ReadonlyMap<string, string>;
  /** What fills a scheme without one: `staticAuth`, or without any returned one the context of the call. */
  fallback: Partial<SecurityContext>;
  /** What the tool input has for a security scheme, by its name, as it is placed in the request. */
  fromInput: ReadonlyMap<string, ResolvedSecurity>;
  /** Whether `additionalHeaders` have the credential of an entry; `false` only if they replace it with none. */
  isInHeaders: (entry: ParameterMapper) => boolean | undefined;
  /** Whether `additionalHeaders` replace the header an entry goes in, with a credential or not. */
  isReplaced: (entry: ParameterMapper) => boolean;
  /** The cookie names of the API key schemes in the document, none of which is sent beside a returned credential. */
  documentCookies: ReadonlySet<string>;
}

/** Credentials for a request, which is sent only with every entry of one of the groups it needs. */
export interface PlacedCredentials {
  credentials: ResolvedSecurity;
  needed: CredentialEntry[][];
  /** Whether there is a credential for every entry, with what `additionalHeaders` have. */
  isComplete: boolean;
  /** Of an incomplete alternative, the entries with a returned credential. */
  returned?: CredentialEntry[];
}

/**
 * The credentials of a call, in the order they are tried: those of each alternative of the operation that is complete, so
 * that another one is there where a `headersMapper` takes a credential of the first one out. Only the first of them is
 * tried where a function returned a credential.
 *
 * 1. One that the returned credentials fill alone.
 * 2. One with a returned credential, where the fallback, `additionalHeaders` and the tool input have the others.
 * 3. One that these fill without a returned one, if possible without the tool input: the model chooses that.
 *
 * Where none is complete, a `headersMapper` can still add what is missing: each alternative that something is there for is
 * tried. One without its client certificate is only there for the error to name it. The last item has no credentials, for
 * a request that gets them all from headers, or needs none. So what is placed for one alternative counts for no other.
 * After a returned credential it is left out where `additionalHeaders` fill an alternative, or a part of what is
 * needed.
 *
 * A returned credential is sent for its own scheme only. Where one can't be sent, as for digest, the fallback fills only
 * an alternative with another returned one. The tool input is used for a scheme that nothing else has a value for.
 */
export async function* resolveCallerCredentials(
  mapper: ParameterMapper[],
  caller: CallerCredentials,
): AsyncGenerator<PlacedCredentials> {
  const { returned, fallback } = caller;
  const fromInput = new Map([...caller.fromInput].filter(([scheme]) => !returned.has(scheme)));
  const resolver = new SecurityResolver();
  const entries = mapper.filter((entry): entry is CredentialEntry => entry.security !== undefined);
  const own = contextOf(entries, returned, {});
  const all = contextOf(entries, returned, fallback);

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
  const isEnough = async (needed: CredentialEntry[]) => needed.length > 0 && hasAll(needed, hasTextIn(own));

  const usable = new Set<string>();
  for (const entry of entries) {
    const { scheme } = entry.security;
    if (returned.has(scheme) && (await isFilledIn(own)(entry))) usable.add(scheme);
  }
  const isUsable = ({ security }: CredentialEntry) => usable.has(security.scheme);
  const isUnusable = (entry: CredentialEntry) => returned.has(entry.security.scheme) && !isUsable(entry);
  const contextFor = (needed: CredentialEntry[]) =>
    entries.some(isUnusable) && (needed.some(isUnusable) || !needed.some(isUsable)) ? own : all;
  const isThere =
    (needed: CredentialEntry[], input: CallerCredentials['fromInput'] = fromInput) =>
    async (entry: CredentialEntry) =>
      (caller.isInHeaders(entry) ?? input.has(entry.security.scheme)) || isFilledIn(contextFor(needed))(entry);

  const place = async (chosen: CredentialEntry[]) => {
    const context = contextFor(chosen);
    const filled = await resolve(chosen, context);
    // Of two for one header the first one listed stays, so it is written last
    const first = await resolve([...chosen].reverse(), own);
    const cookieHeaders = Object.entries(first.headers).filter(([name]) => name.toLowerCase() === 'cookie');
    const returnedCookies = cookieHeaders.flatMap(([, text]) =>
      text.split(';').map((pair) => pair.split('=')[0].trim()),
    );
    const documentCookies = new Set([...caller.documentCookies, ...returnedCookies]);
    // Beside a returned credential, no other cookie may pass for a scheme that is the `Cookie` header itself
    const asked = chosen.length > 0 ? chosen : entries;
    const isMistakable = returned.size > 0 && cookieHeaders.length === 0 && asked.some(isCookieHeader);
    const others = isMistakable ? {} : otherCookies(entries, { ...caller, documentCookies });
    const cookies = cookieHeaders.length > 0 ? others : { ...others, ...filled.cookies };
    let placed = mergeSecurity(first, { ...filled, cookies });
    for (const entry of chosen) {
      const input = fromInput.get(entry.security.scheme);
      if (input && !(await isFilledIn(context)(entry))) placed = mergeSecurity(placed, input);
    }
    return placed;
  };

  const documented = alternativesOf(entries, Boolean(fallback.clientCertificate));
  const alternatives = documented.filter((needed) => !needed.some(isMissingCertificate));
  const withReturned = alternatives.filter((needed) => needed.some(isUsable));
  const hasReturned = entries.some(({ security }) => returned.has(security.scheme));
  const tried: CredentialEntry[][] = [];

  const preferences: [CredentialEntry[][], (needed: CredentialEntry[]) => Promise<boolean>][] = [
    [withReturned, (needed) => hasAll(needed, isFilledIn(own))],
    [alternatives, isEnough],
    [withReturned, (needed) => hasAll(needed, isThere(needed))],
    [alternatives, (needed) => hasAll(needed, isThere(needed, new Map()))],
    [alternatives, (needed) => hasAll(needed, isThere(needed))],
  ];
  for (const [candidates, isComplete] of preferences) {
    for (const needed of candidates) {
      if ((hasReturned && tried.length > 0) || tried.includes(needed) || !(await isComplete(needed))) continue;
      tried.push(needed);
      yield { credentials: await place(needed), needed: [needed], isComplete: true };
    }
  }
  if (tried.length === 0) {
    for (const needed of new Set([...withReturned, ...alternatives, ...documented])) {
      const chosen = needed.filter((entry) => !isMissingCertificate(entry));
      if (!(await some(chosen, isThere(chosen)))) continue;
      yield {
        credentials: await place(chosen),
        needed: [needed],
        isComplete: false,
        returned: chosen.filter(isUsable),
      };
    }
  }

  const isNeeded = ({ required, security }: CredentialEntry) => !!(required || security.alternatives);
  const isOptional = entries.some(({ security }) => security.optional) || !entries.some(isNeeded);
  const isSent = (entry: CredentialEntry) => isUsable(entry) && !caller.isReplaced(entry);
  const isBroken = (entry: CredentialEntry) => caller.isReplaced(entry) && !caller.isInHeaders(entry);
  // One that `additionalHeaders` broke, and that sent no returned credential, was not complete
  const wasComplete = !tried.some((needed) => needed.some(isBroken) && !needed.some(isSent));
  const isFilled = alternatives.some((needed) => needed.every(caller.isInHeaders));
  const isPartlyFilled = !isOptional && entries.some(caller.isInHeaders);
  if (usable.size > 0 && (isFilled ? wasComplete : isPartlyFilled)) return;
  yield { credentials: await place([]), needed: isOptional ? [[]] : documented, isComplete: isOptional };
}

/** Whether an entry stands for a client certificate that is not set: no request carries it. */
function isMissingCertificate({ security }: CredentialEntry): boolean {
  return security.type === 'mutualTLS';
}

/** Whether an entry is a scheme that is the `Cookie` header itself. */
export function isCookieHeader({ type, key }: ParameterMapper): boolean {
  return type === 'header' && key.toLowerCase() === 'cookie';
}

async function some<T>(items: T[], fits: (item: T) => Promise<boolean>): Promise<boolean> {
  for (const item of items) if (await fits(item)) return true;
  return false;
}

/** Whether an alternative has everything: each entry fits, or another one whose credential counts for it. */
async function hasAll(needed: CredentialEntry[], fits: (entry: CredentialEntry) => Promise<boolean>): Promise<boolean> {
  for (const entry of needed) {
    const others = needed.filter((other) => countsFor(entry, other));
    if (!(await fits(entry)) && !(await some(others, fits))) return false;
  }
  return true;
}

/** Whether the credential of another entry goes in the header of this one, in its form. An API key can have any. */
function countsFor({ type, key, security }: CredentialEntry, other: CredentialEntry): boolean {
  if (type !== 'header' || other.type !== 'header' || key.toLowerCase() !== other.key.toLowerCase()) return false;
  return security.type === 'apiKey' || sentValueOf(security, '') === sentValueOf(other.security, '');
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
function mergeSecurity(first: ResolvedSecurity, others: ResolvedSecurity): ResolvedSecurity {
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
function alternativesOf(entries: CredentialEntry[], hasCertificate: boolean): CredentialEntry[][] {
  const indexes = entries.flatMap(({ security }) => security.alternatives ?? []);
  if (indexes.length === 0) return [entries];
  const certificates = entries[0].security.clientCertificates ?? [];
  return [...new Set([...indexes, ...certificates.flatMap(({ alternatives }) => alternatives)])]
    .sort((first, second) => first - second)
    .map((index) => {
      const missing = certificates.filter(({ alternatives }) => !hasCertificate && alternatives.includes(index));
      const credentials = entries.flatMap((entry) => {
        const { alternatives, alternativeScopes, scopes } = entry.security;
        const position = alternatives?.indexOf(index) ?? -1;
        const security = {
          ...entry.security,
          ...NO_CHOICE,
          scopes: alternativeScopes?.[position] ?? scopes,
        };
        return position < 0 ? [] : [{ ...entry, security }];
      });
      return [...missing.map(({ scheme }) => missingCertificate(scheme)), ...credentials];
    });
}

function missingCertificate(scheme: string): CredentialEntry {
  return { inputKey: scheme, type: 'body', key: scheme, security: { scheme, type: 'mutualTLS' } };
}

/** What is sent for a returned credential; `undefined` for a scheme that takes more than one text, such as digest. */
function sentValueOf({ type, httpScheme = 'bearer' }: SecurityParameterInfo, credential?: string): string | undefined {
  if (credential === undefined || type === 'apiKey') return credential;
  if (type !== 'http' || httpScheme.toLowerCase() === 'bearer') return `Bearer ${credential}`;
  return httpScheme.toLowerCase() === 'basic' ? `Basic ${credential}` : undefined;
}

/** The context that fills each scheme from its returned credential, and only a scheme without one from the fallback. */
function contextOf(
  entries: CredentialEntry[],
  returned: ReadonlyMap<string, string>,
  fallback: Partial<SecurityContext>,
): SecurityContext {
  const keySchemes = new Set(entries.flatMap(({ security }) => (security.type === 'apiKey' ? [security.scheme] : [])));
  const answers = new Map<string, ReturnType<NonNullable<SecurityContext['customResolver']>> | undefined>();
  const askFallback = (security: SecurityParameterInfo) => {
    const question = JSON.stringify([security.scheme, security.scopes]);
    if (!answers.has(question)) answers.set(question, fallback.customResolver?.(security));
    return answers.get(question);
  };
  const changed: SecurityContext = {
    cookies: undefined,
    apiKey: keySchemes.size === 1 ? fallback.apiKey : undefined,
    customResolver: async (security) => {
      if (returned.has(security.scheme)) return sentValueOf(security, returned.get(security.scheme)) ?? '';
      const cookie = security.apiKeyIn === 'cookie' ? ownValue(fallback.cookies, security.apiKeyName) : undefined;
      return cookie ?? askFallback(security);
    },
  };
  // The other fields are read from the fallback itself, which can be an object of a class
  return new Proxy(changed, {
    get: (_, name: keyof SecurityContext) => (Object.hasOwn(changed, name) ? changed[name] : fallback[name]),
  });
}

/** The cookies of the fallback that are no credential of the operation, nor of another one in the document. */
function otherCookies(
  entries: CredentialEntry[],
  { fallback, documentCookies }: CallerCredentials,
): Record<string, string> {
  const isCredential = (name: string) =>
    documentCookies.has(name) || entries.some(({ type, key }) => type === 'cookie' && key === name);
  return Object.fromEntries(Object.entries(fallback.cookies ?? {}).filter(([name]) => !isCredential(name)));
}

function ownValue(values: Record<string, string> | undefined, name: string | undefined): string | undefined {
  return values && name !== undefined && Object.hasOwn(values, name) ? values[name] : undefined;
}
