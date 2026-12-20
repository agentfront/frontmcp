/**
 * A channel tells every subscribed session, whatever its caller's tenant. A server that reads a tenant from its
 * callers (`auth.tenant`) and declares channels says so at startup.
 */
import 'reflect-metadata';

import {
  App,
  Channel,
  ChannelContext,
  LogLevel,
  type ChannelNotification,
  type FrontMcpConfigInput,
} from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

@Channel({ name: 'orders', source: { type: 'manual' } })
class OrdersChannel extends ChannelContext {
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    return { content: String(payload) };
  }
}

@App({ id: 'shop', name: 'Shop', channels: [OrdersChannel] })
class ShopApp {}

function config(options: { tenant?: string; channels: boolean }): FrontMcpConfigInput {
  return {
    info: { name: 'channel-tenant-warning', version: '1.0.0' },
    apps: [ShopApp],
    logging: { level: LogLevel.Warn },
    auth: { mode: 'local', ...(options.tenant && { tenant: options.tenant }) } as never,
    channels: { enabled: options.channels },
  } as FrontMcpConfigInput;
}

async function startupWarnings(input: FrontMcpConfigInput): Promise<string[]> {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const instance = await FrontMcpInstance.createForGraph(input);
    await instance.shutdown();
    return warn.mock.calls
      .map((args) => args.map(String).join(' '))
      .filter((line) => line.includes('whatever its tenant'));
  } finally {
    warn.mockRestore();
  }
}

describe('channels on a server with auth.tenant', () => {
  it('warns once that every channel message goes to every subscribed session', async () => {
    const warnings = await startupWarnings(config({ tenant: 'org_id', channels: true }));

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('auth.tenant');
    expect(warnings[0]).toContain('@Event');
  });

  it('says nothing without auth.tenant', async () => {
    expect(await startupWarnings(config({ channels: true }))).toEqual([]);
  });

  it('says nothing when channels are off', async () => {
    expect(await startupWarnings(config({ tenant: 'org_id', channels: false }))).toEqual([]);
  });
});
