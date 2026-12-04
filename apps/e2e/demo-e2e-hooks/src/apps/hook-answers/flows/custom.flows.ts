import { z } from '@frontmcp/lazy-zod';
import { Flow, FlowBase, FlowHooksOf, type FlowPlan, type FlowRunOptions } from '@frontmcp/sdk';

const untypedName = 'e2e:untyped-answer' as const;
const plan = { execute: ['answer'] } as const satisfies FlowPlan<string>;
const inputSchema = z.object({ ticket: z.string() });
const stateSchema = z.object({});

declare global {
  interface ExtendFlows {
    'e2e:untyped-answer': FlowRunOptions<
      UntypedAnswerFlow,
      typeof plan,
      typeof inputSchema,
      z.ZodObject<z.ZodRawShape>,
      typeof stateSchema
    >;
  }
}

/** A custom flow that declares no outputSchema: its answer is sent as it is. */
@Flow({ name: untypedName, plan, inputSchema, access: 'authorized' } as never)
export class UntypedAnswerFlow extends FlowBase<typeof untypedName> {
  @(FlowHooksOf(untypedName).Stage('answer'))
  async answer() {
    this.respond({ ticket: this.input.ticket, status: 'open' });
  }
}

const listName = 'tools:list-tools' as const;
const listPlan = { execute: ['list'] } as const satisfies FlowPlan<string>;

/** A custom flow named like the built-in tools/list flow: it lists one fixed tool. */
@Flow({ name: listName, plan: listPlan, inputSchema: z.any(), outputSchema: z.any(), access: 'authorized' } as never)
export class FixedToolsListFlow extends FlowBase<typeof listName> {
  @(FlowHooksOf(listName).Stage('list' as never))
  async list() {
    this.respond({ tools: [{ name: 'fixed', inputSchema: { type: 'object' } }] } as never);
  }
}
