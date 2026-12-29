/**
 * @file misconfiguration.ts
 * @description Shared classification of "the deployment is misconfigured" errors, so every
 * adapter (Node/Express, Vercel, Lambda, Worker) answers the same structured body.
 */

/**
 * Error codes that mean "the deployment is misconfigured", not "something went
 * wrong handling this request". They name a missing setting and nothing about
 * the request, the user, or any secret's value, so echoing the code is safe and
 * saves the operator a `wrangler tail` against live traffic (#546).
 */
export const MISCONFIGURATION_REMEDIES: Record<string, string> = {
  SESSION_SECRET_REQUIRED:
    'Set MCP_SESSION_SECRET in the deployment environment (e.g. `wrangler secret put MCP_SESSION_SECRET` on Cloudflare, or the platform environment settings on Node, Vercel and Lambda). ' +
    'Session IDs are encrypted with it, and production refuses the development machine-id fallback.',
  JWT_SECRET_INVALID:
    'JWT_SECRET is present but too weak: HS256 requires at least 32 bytes (RFC 7518). ' +
    'Replace it with `openssl rand -hex 32`.',
  JWT_SECRET_REQUIRED:
    'Set JWT_SECRET in the deployment environment (e.g. `wrangler secret put JWT_SECRET`). ' +
    'Tokens are signed with it; production refuses the random per-process fallback because tokens would ' +
    'not survive a restart or verify across instances.',
  VAULT_SECRET_REQUIRED:
    'Set VAULT_SECRET in the deployment environment (e.g. `wrangler secret put VAULT_SECRET`), or ' +
    '`authProvidersVault.keys`. authProvidersVault encrypts the credentials it keeps in a shared store with it, and ' +
    'no longer with JWT_SECRET: set it to the value of JWT_SECRET to keep reading credentials 1.x stored.',
  SIGNING_KEY_INVALID:
    'The configured `signKey` or `jwks` (`auth.local.*` in local and remote mode, `auth.*` in public mode) cannot ' +
    'sign tokens or be published, so the server refuses to start. The server log names the key and the problem.',
  AUTH_MODE_REQUIRED:
    "A production server sets no `auth`, so it refuses to start. Set `auth` in @FrontMcp: `{ mode: 'public' }` " +
    "keeps it open to anyone, `'transparent'`, `'local'`, `'remote'` or `'static'` require a token.",
  IN_MEMORY_STATE:
    "A production server with `storage: { memory: 'error' }` keeps state in memory, so it refuses to start. Set a " +
    'shared store for each one the server log lists, or `storage.memory` to `warn` or `acknowledged`.',
  BACKGROUND_RUNS_UNAVAILABLE:
    'Nothing can run the background tasks this server asks for, so it refuses to start. Set `runs: {}` in the ' +
    'cloudflare entry of `deployments` (or in createEdgeMcp()); the server log says what is missing.',
  NOTIFICATION_HUB_UNAVAILABLE:
    'The Worker has no Durable Object for `notifications`, so the server refuses to start. The server log says how to ' +
    'bind it.',
  CLOCK_STORE_INVALID:
    'The Worker has no store for `clock`, so the server refuses to start. The server log says which binding is missing.',
  // The startup checks: a server whose entries ask for protection nothing gives them does not start.
  UNENFORCED_METADATA:
    'An entry declares a field only a plugin enforces (approval, featureFlag, ...) and no installed plugin that ' +
    'enforces it reaches the entry, so the server refuses to start. Install the plugin or remove the field; ' +
    'the server log names the entries.',
  TRANSPARENT_AUDIENCE_REQUIRED:
    'Transparent auth has no configured token audience and its allowed hosts name more than one host, so the server ' +
    'refuses to start. Set `auth.expectedAudience` to the audience your identity provider puts in tokens for this ' +
    'server, or FRONTMCP_PUBLIC_URL to the URL clients use; the server log names the hosts.',
  AUTH_CONFIGURATION_ERROR:
    'The auth or authorities configuration is invalid (for example, entries declare authorities and the server ' +
    'has no authorities option, or a rule checks nothing), so the server refuses to start. The server log names ' +
    'the entries.',
  ENTRY_SCHEMA_INVALID:
    "An entry's input or output schema is not one FrontMCP takes (a Zod schema or raw shape, a Standard Schema or a " +
    'JSON Schema object), or gives no JSON Schema to list, so the server refuses to start. The server log names the ' +
    'entry and the schema; give a schema with JSON Schema support or set `inputJsonSchema` / `outputJsonSchema`.',
  TOOL_ALIAS_CONFLICT:
    'A tool alias (`@Tool({ aliases })`) is also the name of a tool or the alias of another tool, so the server ' +
    'refuses to start. Give each alias to one tool; the server log names the conflicts.',
  TOOL_NAME_COLLISION:
    "Two tools could not be told apart by name: one is named like the other's full name `owner.name`, or a name two " +
    'apps share makes a full name longer than 128 characters, so the server refuses to start. Rename one of them; ' +
    'the server log names both.',
  DUPLICATE_PLUGIN:
    'A plugin that can be installed once per server is installed twice (in one plugins list, or by the server and ' +
    'an app, or by two apps), so the server refuses to start. Install it once; the server log names the plugin.',
  DUPLICATE_PLUGIN_ENTRY:
    'One plugins list names a plugin twice, so the server refuses to start. List it once with all its options, ' +
    'or install the other configuration on another app; the server log names the plugin, the list and both entries.',
  TOOL_UI_CONFIGURATION:
    "A tool's `ui` sets a rendering option its template cannot take (for example `contentSecurity` on a " +
    '`{ file }` widget), so the server refuses to start. Change the template or remove the option; the server ' +
    'log names the tool and the option.',
  PLUGIN_CONFIGURED_TWICE:
    'A server option (such as `observability`) installs a plugin that the server plugins list names too, so the ' +
    'server refuses to start. Configure the plugin in one place; the server log names the option and the plugin.',
};

/**
 * Recognize an error that carries one of the codes above, however deeply it is
 * wrapped. The message is never echoed — only the fixed code and remedy are.
 * For an error a request raised: a validation error (`ZodError`) there is the
 * request's failure, not the configuration's.
 */
export function findMisconfiguration(error: unknown): { code: string; remedy: string } | undefined {
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(MISCONFIGURATION_REMEDIES, code)) {
      return { code, remedy: MISCONFIGURATION_REMEDIES[code] };
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * As {@link findMisconfiguration}, for an error that failed the server's start. No request runs
 * there, so a validation error in the cause chain is the configuration's: CONFIG_INVALID.
 */
export function findStartupMisconfiguration(error: unknown): { code: string; remedy: string } | undefined {
  const coded = findMisconfiguration(error);
  if (coded) return coded;
  if (describeConfigIssues(error) === undefined) return undefined;
  return { code: 'CONFIG_INVALID', remedy: CONFIG_INVALID_REMEDY };
}

interface ConfigIssueLike {
  path?: ReadonlyArray<PropertyKey>;
  message?: string;
  /** The branches of a failed union (`invalid_union`), each with its own issues. */
  errors?: ReadonlyArray<ReadonlyArray<ConfigIssueLike>>;
}

/** A union's failure is reported through the branch closest to matching: the one with the fewest issues. */
function flattenConfigIssue(issue: ConfigIssueLike, parentPath: ReadonlyArray<PropertyKey>): ConfigIssueLike[] {
  const path = [...parentPath, ...(issue.path ?? [])];
  const branches = issue.errors?.filter((branch) => branch.length > 0) ?? [];
  if (branches.length === 0) return [{ path, message: issue.message }];
  const closestBranch = branches.reduce((closest, branch) => (branch.length < closest.length ? branch : closest));
  return closestBranch.flatMap((nested) => flattenConfigIssue(nested, path));
}

/**
 * The invalid fields of a configuration that failed validation, as `path: message` pairs (the
 * CONFIG_INVALID remedy points at the log for them), or `undefined` when no validation error is in
 * `error`'s cause chain. Zod messages name the expected shape, not the value.
 */
export function describeConfigIssues(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    if (current.name === 'ZodError') {
      const issues = ((current as { issues?: ConfigIssueLike[] }).issues ?? []).flatMap((issue) =>
        flattenConfigIssue(issue, []),
      );
      return issues
        .map(
          (issue) =>
            `${issue.path?.length ? issue.path.map(String).join('.') : '(root)'}: ${issue.message ?? 'invalid'}`,
        )
        .join('; ');
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

const CONFIG_INVALID_REMEDY =
  'The FrontMCP configuration failed validation, so the server refuses to start. The server log names the ' +
  'invalid fields.';

/** The structured `server_misconfigured` response body for a recognized fault. */
export function misconfigurationBody(m: { code: string; remedy: string }): {
  error: 'server_misconfigured';
  code: string;
  message: string;
} {
  return { error: 'server_misconfigured', code: m.code, message: m.remedy };
}
