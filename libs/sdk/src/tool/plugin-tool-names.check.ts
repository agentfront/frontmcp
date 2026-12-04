import type { ToolEntry } from '../common';
import { EntryValidationError } from '../errors';

/**
 * Refuse two plugin tools of one scope under one name from different sources (2.0, BC2-042). The same plugin installed
 * on two apps contributes the same tool twice: that is one source, listed once (owned by the first app), and both
 * apps' calls reach it. Two different plugins, or two different tool classes, under one name would leave which one a
 * client gets to conflict resolution, so startup fails naming both.
 */
export function assertPluginToolSources(tools: readonly ToolEntry<any, any>[]): void {
  const sources = new Map<string, Map<string, string>>();
  for (const tool of tools) {
    if (tool.owner?.kind !== 'plugin') continue;
    const name = tool.metadata.id ?? tool.metadata.name;
    const provide = tool.record?.provide as { name?: string } | string | symbol | undefined;
    const className = typeof provide === 'function' ? (provide as { name?: string }).name : String(provide);
    const sourceKey = `${tool.owner.id}\u0000${className}`;
    const named = sources.get(name) ?? new Map<string, string>();
    named.set(sourceKey, `plugin "${tool.owner.id}" (${className})`);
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
