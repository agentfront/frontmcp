import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Tool, ToolContext } from '../../../common';

/**
 * An authorities rule on `input.*` reads the arguments as the tool receives them: after the input schema applied
 * its defaults, coercions and transforms. A value the schema turns into a refused one is refused.
 */

const received: Array<{ tool: string; input: unknown }> = [];

@Tool({
  name: 'set_tier',
  inputSchema: { tier: z.enum(['basic', 'restricted']).default('restricted') },
  authorities: { attributes: { conditions: [{ path: 'input.tier', op: 'neq', value: 'restricted' }] } },
})
class SetTierTool extends ToolContext {
  async execute(input: { tier: 'basic' | 'restricted' }) {
    received.push({ tool: 'set_tier', input });
    return { ran: true };
  }
}

@Tool({
  name: 'close_account',
  inputSchema: { accountId: z.coerce.number() },
  authorities: { attributes: { conditions: [{ path: 'input.accountId', op: 'neq', value: 1 }] } },
})
class CloseAccountTool extends ToolContext {
  async execute(input: { accountId: number }) {
    received.push({ tool: 'close_account', input });
    return { ran: true };
  }
}

@Tool({
  name: 'read_project',
  inputSchema: { project: z.string().trim().toLowerCase() },
  authorities: { attributes: { conditions: [{ path: 'input.project', op: 'notIn', value: ['payroll'] }] } },
})
class ReadProjectTool extends ToolContext {
  async execute(input: { project: string }) {
    received.push({ tool: 'read_project', input });
    return { ran: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [SetTierTool, CloseAccountTool, ReadProjectTool] })
class DeskApp {}

describe('authorities rules on input', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'call-tool-authorities-input', version: '1.0.0' },
      apps: [DeskApp],
      authorities: {},
    });
  });

  beforeEach(() => {
    received.length = 0;
  });

  async function outcomeOf(name: string, args: Record<string, unknown>): Promise<unknown> {
    const { message } = await rpc20260728(server.handler, 'tools/call', { name, arguments: args });
    const result = message.result as { isError?: boolean; _meta?: Record<string, unknown> };
    return result.isError ? result._meta?.['code'] : 'ran';
  }

  it.each<[string, Record<string, unknown>, string]>([
    ['set_tier', {}, 'a field left out whose default is the refused value'],
    ['close_account', { accountId: '1' }, 'a number sent as a string'],
    ['read_project', { project: ' Payroll ' }, 'a name the schema trims and lowercases'],
  ])('%s refuses %j: %s', async (name, args) => {
    expect(await outcomeOf(name, args)).toBe('AUTHORITY_DENIED');
    expect(received).toEqual([]);
  });

  it('runs the tool for values the rule allows, with the arguments as the schema parsed them', async () => {
    expect(await outcomeOf('set_tier', { tier: 'basic' })).toBe('ran');
    expect(await outcomeOf('close_account', { accountId: '2' })).toBe('ran');
    expect(await outcomeOf('read_project', { project: ' Roadmap ' })).toBe('ran');

    expect(received).toEqual([
      { tool: 'set_tier', input: { tier: 'basic' } },
      { tool: 'close_account', input: { accountId: 2 } },
      { tool: 'read_project', input: { project: 'roadmap' } },
    ]);
  });

  it('answers arguments the schema refuses as invalid input when the rule allows what was sent', async () => {
    const { message } = await rpc20260728(server.handler, 'tools/call', {
      name: 'close_account',
      arguments: { accountId: 'not-a-number' },
    });

    expect(received).toEqual([]);
    expect(JSON.stringify(message)).not.toContain('AUTHORITY_DENIED');
  });
});
