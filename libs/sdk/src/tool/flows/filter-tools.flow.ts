import { internalZ as z } from '@frontmcp/lazy-zod';

import { publiclyListedTools } from '../../auth/public-access.utils';
import { Flow, FlowBase, FlowHooksOf, ToolEntry, type FlowPlan, type FlowRunOptions } from '../../common';
import { InvalidInputError } from '../../errors';
import { listHookSlicesOf } from '../../hooks/own-app-slices';
import { enabledItems, switchesOf } from '../../surface';
import { hookOwnerIdOf } from '../../utils/lineage.utils';

const toolsSchema = z.array(z.instanceof(ToolEntry));

const inputSchema = z.object({
  tools: toolsSchema,
  /** Only the hooks decide: the surface checks `enabled` and `publicAccess` itself. */
  hooksOnly: z.boolean().optional(),
});
const outputSchema = z.object({ tools: toolsSchema });
const stateSchema = z.object({ tools: toolsSchema });

const plan = {
  pre: ['parseInput'],
  execute: ['filterTools', 'filterByPublicAccess'],
  finalize: ['finalize'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'tools:filter': FlowRunOptions<
      FilterToolsFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'tools:filter' as const;
const { Stage } = FlowHooksOf('tools:filter');

/**
 * Decides which of the given tools are on for the current caller, for a surface that names tools without running
 * `tools/list`: CodeCall's search, describe and scripts, the tools of a skill, and the page of a tool. A tool the flow
 * drops is treated as absent there. For an anonymous caller that is also a tool `publicAccess` does not list.
 *
 * `filterTools` leaves out a tool whose `enabled` is off, and is the extension point: a plugin whose hook on
 * `tools:list-tools` leaves tools out for some callers hooks it with `Will`/`Did`/`Around` too, and replaces
 * `state.tools` with the tools the caller may see. A plugin installed on an app sees that app's tools only, unless its
 * hook says `appliesTo: 'all-apps'`.
 */
@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
})
export default class FilterToolsFlow extends FlowBase<typeof name> {
  /** Each app's hooks run on that app's tools only (BC2-042). */
  static override readonly listHookSlices = listHookSlicesOf(['tools'], (tool, scope) =>
    hookOwnerIdOf(scope.tools.lineageOf(tool as never) ?? [], (tool as ToolEntry).owner),
  );

  @Stage('parseInput')
  async parseInput() {
    const parsed = inputSchema.safeParse(this.rawInput);
    if (!parsed.success) {
      throw new InvalidInputError('Invalid Input', parsed.error.issues);
    }
    this.state.set('tools', parsed.data.tools);
  }

  @Stage('filterTools')
  async filterTools() {
    if (this.input.hooksOnly) return;
    const { tools } = this.state.required;
    const switches = (tool: ToolEntry) => switchesOf(this.scope, 'tools', tool);
    this.state.set('tools', await enabledItems(tools, switches, this.tryGetContext(), this.scopeLogger));
  }

  /** An anonymous caller is told only of the tools `publicAccess` lists, as in `tools/list`. */
  @Stage('filterByPublicAccess')
  async filterByPublicAccess() {
    if (this.input.hooksOnly) return;
    const { tools } = this.state.required;
    this.state.set(
      'tools',
      await publiclyListedTools(this.scope, this.tryGetContext()?.authInfo, tools, (tool) => tool),
    );
  }

  @Stage('finalize')
  async finalize() {
    this.respond({ tools: this.state.required.tools });
  }
}
