import type { HostContext } from '../types';

/** The names MCP Apps has for these fields, and the ones FrontMCP had for them before. */
const ALIASES = [
  ['timeZone', 'timezone'],
  ['safeAreaInsets', 'safeArea'],
  ['containerDimensions', 'viewport'],
] as const;

/** A host context with each field that has two names under both of them; what the host sent under the MCP Apps name wins. */
export function withBothNames<Context extends Partial<HostContext>>(context: Context): Context {
  const named: Record<string, unknown> = { ...context };
  for (const [name, alias] of ALIASES) {
    if (named[name] !== undefined) named[alias] = named[name];
    else if (named[alias] !== undefined) named[name] = named[alias];
  }
  return named as Context;
}
