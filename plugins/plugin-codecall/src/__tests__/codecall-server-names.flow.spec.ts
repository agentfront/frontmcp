/**
 * Runs, kept values and budget counts belong to the server they were made at, by its `info.name`; servers that set the
 * same `namespace` share them.
 */
import 'reflect-metadata';

import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { App, connect, LogLevel, Tool, ToolContext, type CallToolResult, type DirectClient } from '@frontmcp/sdk';
import { mkdtemp, rm } from '@frontmcp/utils';

import CodeCallPlugin from '../codecall.plugin';
import type { CodeCallPluginOptionsInput } from '../codecall.types';

jest.setTimeout(30000);

@Tool({ name: 'invoices.count', description: 'Counts invoices', inputSchema: {} })
class CountInvoicesTool extends ToolContext {
  async execute() {
    return { count: 2 };
  }
}

const KEEP = "await keep('note', 'of the desk'); return 1;";
const RECALL = "return (await recall('note')) ?? 'nothing';";
const COUNT = "return (await callTool('invoices.count', {})).count;";
const ONE_CALL = [{ name: 'calls', counts: 'toolCalls', limit: 1, windowSeconds: 1_000_000_000, onExceeded: 'denied' }];

describe('CodeCall at two servers on one storage', () => {
  let directory: string;
  const clients: DirectClient[] = [];

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'two-servers-'));
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
    await rm(directory, { recursive: true, force: true });
  });

  /** Runs a script at the server `name`, always for the same caller; returns the script's outcome. */
  async function runAt(name: string, script: string, namespaces: Record<string, string> = {}) {
    const storage = { type: 'sqlite' as const, sqlite: { path: join(directory, 'codecall.sqlite') } };
    const at = (option: string) => ({
      storage,
      ...(namespaces[option] && { namespace: namespaces[option] }),
    });
    const options = { keep: at('keep'), runs: at('runs'), budgets: { limits: ONE_CALL, ...at('budgets') } };

    @App({
      id: 'billing',
      name: 'Billing',
      tools: [CountInvoicesTool],
      plugins: [CodeCallPlugin.init({ mode: 'codecall_only', ...options } as CodeCallPluginOptionsInput)],
    })
    class BillingApp {}

    const config = { info: { name, version: '1.0.0' }, apps: [BillingApp], logging: { level: LogLevel.Off } };
    const client = await connect(config, { session: { id: 'one-session', user: { sub: 'alice' } } });
    clients.push(client);
    const answer = (await client.callTool('codecall.execute', { script })) as CallToolResult;
    return answer.structuredContent as { status: string; result?: unknown };
  }

  it('recalls a kept value on every instance of the server, and on no other server', async () => {
    await runAt('desk', KEEP);

    expect(await runAt('desk', RECALL)).toMatchObject({ result: 'of the desk' });
    expect(await runAt('support', RECALL)).toMatchObject({ result: 'nothing' });
  });

  it('counts calls against a budget for each server', async () => {
    expect(await runAt('desk', COUNT)).toMatchObject({ status: 'ok' });
    expect(await runAt('support', COUNT)).toMatchObject({ status: 'ok' });
    expect((await runAt('desk', COUNT)).status).not.toBe('ok');
  });

  it('keeps under the namespaces a server sets, as they are', async () => {
    const own = { keep: 'codecall-kept', runs: 'codecall-runs', budgets: 'codecall-budgets' };
    await runAt('desk', KEEP, own);

    expect(await runAt('support', RECALL, own)).toMatchObject({ result: 'of the desk' });
    expect(await runAt('desk', COUNT, own)).toMatchObject({ status: 'ok' });
    expect((await runAt('support', COUNT, own)).status).not.toBe('ok');
  });
});
