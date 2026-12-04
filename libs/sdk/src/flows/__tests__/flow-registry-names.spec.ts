/**
 * A flow class registered under the name another class already registered, a built-in flow's included. By default it
 * replaces that flow, as in 1.x, and a warning names the flow once. Under `future.uniqueFlowNames` it is refused.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  Flow,
  FlowBase,
  FlowHooksOf,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  type FlowPlan,
  type LogRecord,
} from '../../common';
import { FlowNameConflictError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';

const warnings: string[] = [];

@LogTransport({ name: 'FlowNameWarnings', description: 'Keeps warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

const plan = { execute: ['list'] } as const satisfies FlowPlan<string>;
const listName = 'tools:list-tools' as const;

@Flow({ name: listName, plan, inputSchema: z.any(), outputSchema: z.any(), access: 'authorized' } as never)
class FixedToolList extends FlowBase<typeof listName> {
  @(FlowHooksOf(listName).Stage('list' as never))
  async list() {
    this.respond({ tools: [{ name: 'fixed', inputSchema: { type: 'object' } }] } as never);
  }
}

@Flow({ name: listName, plan, inputSchema: z.any(), outputSchema: z.any(), access: 'authorized' } as never)
class EmptyToolList extends FlowBase<typeof listName> {
  @(FlowHooksOf(listName).Stage('list' as never))
  async list() {
    this.respond({ tools: [] } as never);
  }
}

async function createScope(future?: { uniqueFlowNames: boolean }): Promise<Scope> {
  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'flow-registry-names', version: '1.0.0' },
    apps: [],
    ...(future ? { future } : {}),
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
  });
  return instance.getScopes()[0] as Scope;
}

const listTools = (scope: Scope) =>
  scope.runFlowForOutput(listName, { request: { method: 'tools/list' }, ctx: { authInfo: {} } } as never) as Promise<{
    tools: Array<{ name: string }>;
  }>;
const nameWarnings = () => warnings.filter((message) => message.includes('uniqueFlowNames'));

describe('a flow registered under a name another class registered', () => {
  beforeEach(() => {
    warnings.length = 0;
  });

  describe('by default', () => {
    let scope: Scope;

    beforeAll(async () => {
      scope = await createScope();
    });

    afterAll(async () => {
      await scope.dispose();
    });

    it('replaces the registered flow, and warns once for the name', async () => {
      await scope.registryFlows(FixedToolList);
      await scope.registryFlows(EmptyToolList);
      await scope.registryFlows(FixedToolList);

      expect((await listTools(scope)).tools.map((tool) => tool.name)).toEqual(['fixed']);
      expect(nameWarnings()).toHaveLength(1);
      expect(nameWarnings()[0]).toContain('Flow "tools:list-tools" registered by FixedToolList');
    });
  });

  describe('under future.uniqueFlowNames', () => {
    let scope: Scope;

    beforeAll(async () => {
      scope = await createScope({ uniqueFlowNames: true });
    });

    afterAll(async () => {
      await scope.dispose();
    });

    it('refuses the class, and keeps the registered flow', async () => {
      await expect(scope.registryFlows(FixedToolList)).rejects.toBeInstanceOf(FlowNameConflictError);

      await expect(listTools(scope)).resolves.toEqual(expect.objectContaining({ tools: [] }));
      expect(nameWarnings()).toEqual([]);
    });
  });
});
