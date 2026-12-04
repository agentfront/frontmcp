/**
 * The separator between a namespace or an owner and a name, in every namespaced name a client sees: the tools,
 * prompts and resources of an `App.esm()` or `App.remote()` app (`status-tools.get_status`), and an owner-prefixed
 * name (`billing.refund`). The MCP spec allows only `A-Z a-z 0-9 _ - .` in a tool name. Change it here alone.
 */
export const NAMESPACED_NAME_SEPARATOR = '.';

/** The longest tool name the MCP spec allows. */
export const MAX_TOOL_NAME_LENGTH = 128;

/** `name` under `namespace`, joined by {@link NAMESPACED_NAME_SEPARATOR}: `namespacedName('esm', 'echo')` gives `esm.echo`. */
export function namespacedName(namespace: string, name: string): string {
  return `${namespace}${NAMESPACED_NAME_SEPARATOR}${name}`;
}
