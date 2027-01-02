/**
 * A flow class registered under the name another class already registered, a built-in flow's included, is refused
 * with `FlowNameConflictError` (BC2-012), and the registered flow stays. The same class registered again is allowed.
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
import FlowRegistry from '../flow.registry';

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

const ownName = 'acme:list-tickets' as const;

@Flow({ name: ownName, plan, inputSchema: z.any(), outputSchema: z.any(), access: 'authorized' } as never)
class TicketList extends FlowBase<typeof listName> {
  @(FlowHooksOf(ownName as never).Stage('list' as never))
  async list() {
    this.respond({ tickets: [] } as never);
  }
}

async function createScope(): Promise<Scope> {
  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'flow-registry-names', version: '1.0.0' },
    apps: [],
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
  });
  return instance.getScopes()[0] as Scope;
}

const listTools = (scope: Scope) =>
  scope.runFlowForOutput(listName, { request: { method: 'tools/list' }, ctx: { authInfo: {} } } as never) as Promise<{
    tools: Array<{ name: string }>;
  }>;

describe('a flow registered under a name another class registered', () => {
  let scope: Scope;

  beforeAll(async () => {
    warnings.length = 0;
    scope = await createScope();
  });

  afterAll(async () => {
    await scope.dispose();
  });

  it('refuses the class by default, and keeps the registered flow', async () => {
    await expect(scope.registryFlows(FixedToolList)).rejects.toBeInstanceOf(FlowNameConflictError);

    await expect(listTools(scope)).resolves.toEqual(expect.objectContaining({ tools: [] }));
    expect(warnings.filter((message) => message.includes('tools:list-tools'))).toEqual([]);
  });

  it('refuses a class under a name the registered flow had before', async () => {
    const nameBefore = 'handle:mcp-202607280728' as const;
    @Flow({ name: nameBefore, plan, inputSchema: z.any(), outputSchema: z.any(), access: 'authorized' } as never)
    class OwnMcpHandler extends FlowBase<typeof nameBefore> {}

    await expect(scope.registryFlows(OwnMcpHandler)).rejects.toBeInstanceOf(FlowNameConflictError);
  });

  it('refuses two classes of one name in the list it is built with', async () => {
    @Flow({ name: ownName, plan, inputSchema: z.any(), outputSchema: z.any(), access: 'authorized' } as never)
    class OtherTicketList extends FlowBase<typeof listName> {}

    const registry = new FlowRegistry(scope.providers as never, [TicketList, OtherTicketList]);

    await expect(registry.ready).rejects.toBeInstanceOf(FlowNameConflictError);
  });

  it('allows the same class registered again', async () => {
    await scope.registryFlows(TicketList);
    await expect(scope.registryFlows(TicketList)).resolves.toBeUndefined();
  });
});
