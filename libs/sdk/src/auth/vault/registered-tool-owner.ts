import type { ToolOwnerOf } from '@frontmcp/auth';

import type { ScopeEntry, ToolEntry } from '../../common';
import { appOwnerIdOf, isServerEntryOwner } from '../../utils/lineage.utils';

/**
 * The app a tool of the scope belongs to, by the id a consent selects it under (its full name `app.name`, or its name
 * when one tool has it), as `tools/call` asks that app's grant: a plugin's or adapter's tool is its app's. Undefined for
 * an id no tool has, a name two tools share, and a server-level tool, which the vault then reads by the id's form.
 */
export function registeredToolOwner(scopeOf: () => ScopeEntry): ToolOwnerOf {
  return (toolId) => {
    const scope = scopeOf();
    const tools = scope.tools.getTools(true);
    const byFullName = tools.find((tool) => tool.fullName === toolId);
    const named = byFullName ? [byFullName] : tools.filter((tool) => tool.name === toolId);
    if (named.length !== 1) return undefined;
    return appIdOf(scope, named[0]);
  };
}

function appIdOf(scope: ScopeEntry, tool: ToolEntry): string | undefined {
  const { owner } = tool;
  if (!owner || isServerEntryOwner(owner)) return undefined;
  if (owner.kind !== 'plugin' && owner.kind !== 'adapter') return owner.id;
  return appOwnerIdOf(scope.tools.lineageOf(tool) ?? [], owner);
}
