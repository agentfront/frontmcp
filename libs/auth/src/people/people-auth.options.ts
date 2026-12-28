import { internalZ as z } from '@frontmcp/lazy-zod';

const MINUTE_MS = 60_000;

/** How people sign in to a server's `@HttpRoute` pages: a token printed at startup, a one-time code, then a cookie. */
export interface LoopbackTokenPeopleAuthOptions {
  mode: 'loopback-token';
  /** How long a one-time sign-in code stays valid, at most 10 minutes. @default 60000 */
  codeTtlMs?: number;
  /** How long a browser stays signed in. @default 43200000 (12 hours) */
  sessionTtlMs?: number;
  /** Bad tokens or codes a client may send before it is locked out. @default 5 */
  maxFailedAttempts?: number;
  /** How long a locked-out client waits, and how long a bad attempt is remembered. @default 60000 */
  lockoutMs?: number;
  /** The `Path` of the session cookie. @default '/' */
  cookiePath?: string;
  /**
   * `true` marks the session cookie `Secure` on every sign-in. Otherwise it is `Secure` when the sign-in reaches the
   * server over https, or is posted from an https page, as behind a proxy that ends TLS. @default false
   */
  cookieSecure?: boolean;
  /**
   * `false` keeps sessions in memory, so a restart signs everyone out, although the server has a store. Otherwise
   * sessions are kept in the server's `redis`, else its `sqlite`, else a Redis or SQLite `auth.tokenStorage`; with
   * persistent questions in Cloudflare D1 or a Durable Object, codes and sessions are kept there.
   */
  store?: false;
  /**
   * Where the sign-in token goes at startup: `'terminal'` prints it on stderr only while stderr is a terminal, since a
   * log or the pipe of an MCP client would hand it to its reader; `'stderr'` prints it anyway; `'off'` never prints it,
   * and sign-in codes come from `createCode()` only, or from `await issueCode()` with persistent questions in Cloudflare
   * D1 or a Durable Object. An edge runtime, whose stderr is a log, never prints it.
   * @default 'terminal'
   */
  startupToken?: PeopleStartupToken;
}

/** `http.auth.people.startupToken`. */
export type PeopleStartupToken = 'terminal' | 'stderr' | 'off';

/** `http.auth.people`: `'loopback-token'`, or the same mode with its settings. */
export type PeopleAuthOption = 'loopback-token' | LoopbackTokenPeopleAuthOptions;

export type PeopleAuthOptions = Required<
  Omit<LoopbackTokenPeopleAuthOptions, 'store' | 'startupToken' | 'cookieSecure'>
> &
  Pick<LoopbackTokenPeopleAuthOptions, 'store' | 'startupToken' | 'cookieSecure'>;

function milliseconds(field: string) {
  return z
    .number({ message: `${field} must be a number of milliseconds` })
    .int(`${field} must be a whole number of milliseconds`)
    .positive(`${field} must be greater than 0`);
}

function createPeopleAuthOptionsSchema() {
  const loopbackToken = z
    .object({
      mode: z.literal('loopback-token'),
      codeTtlMs: milliseconds('codeTtlMs')
        .max(10 * MINUTE_MS, 'codeTtlMs must be at most 600000 (10 minutes): a sign-in code is for one hand-off')
        .optional(),
      sessionTtlMs: milliseconds('sessionTtlMs').optional(),
      maxFailedAttempts: z
        .number({ message: 'maxFailedAttempts must be a number' })
        .int('maxFailedAttempts must be a whole number')
        .positive('maxFailedAttempts must be greater than 0')
        .optional(),
      lockoutMs: milliseconds('lockoutMs').optional(),
      cookiePath: z.string().startsWith('/', 'cookiePath must start with "/"').optional(),
      cookieSecure: z.boolean({ message: 'cookieSecure must be true or false' }).optional(),
      store: z.literal(false, { message: 'store must be false, or left out to use the server store' }).optional(),
      startupToken: z
        .enum(['terminal', 'stderr', 'off'], { message: "startupToken must be 'terminal', 'stderr' or 'off'" })
        .optional(),
    })
    .strict();

  return z
    .union([z.literal('loopback-token'), loopbackToken], {
      message: "http.auth.people must be 'loopback-token' or { mode: 'loopback-token', ... }",
    })
    .transform((value): PeopleAuthOptions => {
      const settings: Partial<LoopbackTokenPeopleAuthOptions> = typeof value === 'string' ? {} : value;
      return {
        mode: 'loopback-token',
        codeTtlMs: settings.codeTtlMs ?? MINUTE_MS,
        sessionTtlMs: settings.sessionTtlMs ?? 12 * 60 * MINUTE_MS,
        maxFailedAttempts: settings.maxFailedAttempts ?? 5,
        lockoutMs: settings.lockoutMs ?? MINUTE_MS,
        cookiePath: settings.cookiePath ?? '/',
        ...(settings.cookieSecure === true ? { cookieSecure: true } : {}),
        ...(settings.store === false ? { store: false as const } : {}),
        startupToken: settings.startupToken ?? 'terminal',
      };
    });
}

let schema: ReturnType<typeof createPeopleAuthOptionsSchema> | undefined;

/** The schema of `http.auth.people`, built on first use so a server without people auth never builds it. */
export function peopleAuthOptionsSchema(): ReturnType<typeof createPeopleAuthOptionsSchema> {
  schema ??= createPeopleAuthOptionsSchema();
  return schema;
}
