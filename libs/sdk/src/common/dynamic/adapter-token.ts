// The token an adapter's `init()` record is provided under. Not exported from the package.

/** What the token of each `init()` record starts with: `adapter:<Class>:<name>`. */
export const ADAPTER_TOKEN_PREFIX = 'adapter:';

/** The adapter class and name an `init()` record's token stands for, or `undefined` for any other token. */
export function initAdapterIdentity(token: unknown): { className: string; name: string } | undefined {
  const key = typeof token === 'symbol' ? Symbol.keyFor(token) : undefined;
  if (!key?.startsWith(ADAPTER_TOKEN_PREFIX)) return undefined;
  const rest = key.slice(ADAPTER_TOKEN_PREFIX.length);
  const colon = rest.indexOf(':');
  return colon > 0 ? { className: rest.slice(0, colon), name: rest.slice(colon + 1) } : undefined;
}
