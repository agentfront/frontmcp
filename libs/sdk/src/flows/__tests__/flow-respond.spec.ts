/**
 * `this.respond(value)` in a flow answers with `value`, parsed by the flow's `outputSchema` when it declares one
 * and sent as it is when it declares none.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { Flow, FlowBase, FlowHooksOf, LogLevel, type FlowPlan, type FlowRunOptions } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';

const untypedName = 'test:respond-untyped' as const;
const typedName = 'test:respond-typed' as const;
const plan = { execute: ['answer'] } as const satisfies FlowPlan<string>;
const inputSchema = z.object({ ticket: z.string() });
const outputSchema = z.object({ status: z.string() });
const stateSchema = z.object({});

declare global {
  interface ExtendFlows {
    'test:respond-untyped': FlowRunOptions<
      UntypedAnswerFlow,
      typeof plan,
      typeof inputSchema,
      z.ZodObject<z.ZodRawShape>,
      typeof stateSchema
    >;
    'test:respond-typed': FlowRunOptions<
      TypedAnswerFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

@Flow({ name: untypedName, plan, inputSchema, access: 'authorized' } as never)
class UntypedAnswerFlow extends FlowBase<typeof untypedName> {
  @(FlowHooksOf(untypedName).Stage('answer'))
  async answer() {
    this.respond({ ticket: this.input.ticket, status: 'open' });
  }
}

@Flow({ name: typedName, plan, inputSchema, outputSchema, access: 'authorized' })
class TypedAnswerFlow extends FlowBase<typeof typedName> {
  @(FlowHooksOf(typedName).Stage('answer'))
  async answer() {
    this.respond({ status: 'open', ticket: this.input.ticket } as { status: string });
  }
}

describe('this.respond() in a flow', () => {
  let scope: Scope;

  beforeAll(async () => {
    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'flow-respond', version: '1.0.0' },
      apps: [],
      logging: { level: LogLevel.Off },
    });
    scope = instance.getScopes()[0] as Scope;
    await scope.registryFlows(UntypedAnswerFlow, TypedAnswerFlow);
  });

  afterAll(async () => {
    await scope.dispose();
  });

  it('answers with the value as it is when the flow declares no outputSchema', async () => {
    await expect(scope.runFlowForOutput(untypedName, { ticket: 'T-1' })).resolves.toEqual({
      ticket: 'T-1',
      status: 'open',
    });
  });

  it('parses the value with the outputSchema the flow declares', async () => {
    await expect(scope.runFlowForOutput(typedName, { ticket: 'T-1' })).resolves.toEqual({ status: 'open' });
  });
});
