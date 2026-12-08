import { getRuntimeContext, isEntryAvailable } from '@frontmcp/utils';

import type { ToolEntry } from '../common';
import { EntryValidationError } from '../errors';

/**
 * Refuse two plugin tools of one scope under one name from different plugins (2.0, BC2-042). The same plugin installed
 * on two apps contributes the same tool twice: that is one source, listed once (owned by the first app), and both
 * apps' calls reach it. Two different plugins under one name would leave which one a client gets to conflict
 * resolution, so startup fails naming both. A tool `availableWhen` leaves out of this process takes no part.
 */
export function assertPluginToolSources(tools: readonly ToolEntry<any, any>[]): void {
  const ctx = getRuntimeContext();
  const sources = new Map<string, Map<unknown, string>>();
  for (const tool of tools) {
    if (tool.owner?.kind !== 'plugin' || !isEntryAvailable(tool.metadata.availableWhen, ctx)) continue;
    const name = tool.metadata.id ?? tool.metadata.name;
    const provide = tool.record?.provide as { name?: string } | string | symbol | undefined;
    const className = typeof provide === 'function' ? (provide as { name?: string }).name : String(provide);
    const named = sources.get(name) ?? new Map<unknown, string>();
    // The plugin itself (its token), not its name or its tool's class name, which two plugins may share
    if (!named.has(tool.owner.ref ?? tool.owner.id)) {
      named.set(tool.owner.ref ?? tool.owner.id, `plugin "${tool.owner.id}" (${className})`);
    }
    sources.set(name, named);
  }
  const problems = [...sources.entries()]
    .filter(([, named]) => named.size > 1)
    .map(([name, named]) => `tool "${name}" comes from ${[...named.values()].join(' and ')}`);
  if (problems.length > 0) {
    throw new EntryValidationError(
      'Tool',
      `${problems.join('; ')}. Two plugins of one server can't contribute a tool under one name: rename one of them`,
    );
  }
}
