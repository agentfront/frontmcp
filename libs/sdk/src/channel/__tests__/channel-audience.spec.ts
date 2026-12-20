/**
 * A channel message reaches the sessions whose caller its audience names: a subject, a tenant, roles, or `'everyone'`.
 * On a server that reads a tenant from its callers (`auth.tenant`), a message for more than one session must name its
 * audience, on the notification or the channel; one that names none is not sent, not even to the replay buffer.
 */
import 'reflect-metadata';

import {
  App,
  Channel,
  ChannelContext,
  LogLevel,
  type ChannelMetadata,
  type ChannelNotification,
  type FrontMcpConfigInput,
} from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type SessionCaller } from '../../notification/notification.service';
import { type Scope } from '../../scope/scope.instance';
import { ChannelNotificationService } from '../channel-notification.service';

@Channel({ name: 'orders', source: { type: 'manual' }, replay: { enabled: true } })
class OrdersChannel extends ChannelContext {
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    const { text, tenantId } = payload as { text: string; tenantId?: string };
    return { content: text, ...(tenantId && { audience: { tenantId } }) };
  }
}

@Channel({ name: 'status', source: { type: 'manual' }, audience: 'everyone' })
class StatusChannel extends ChannelContext {
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    return { content: String(payload) };
  }
}

@Channel({ name: 'acme-news', source: { type: 'manual' }, audience: { tenantId: 'acme' } })
class AcmeNewsChannel extends ChannelContext {
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    return { content: String(payload) };
  }
}

@Channel({ name: 'job-results', source: { type: 'job-completion' } })
class JobResultsChannel extends ChannelContext {
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    return { content: String(payload) };
  }
}

@App({ id: 'shop', name: 'Shop', channels: [OrdersChannel, StatusChannel, AcmeNewsChannel, JobResultsChannel] })
class ShopApp {}

function config(tenant: boolean): FrontMcpConfigInput {
  return {
    info: { name: 'channel-audience', version: '1.0.0' },
    apps: [ShopApp],
    logging: { level: LogLevel.Off },
    auth: tenant ? { mode: 'local', tenant: 'org_id' } : { mode: 'public' },
    channels: { enabled: true },
  } as FrontMcpConfigInput;
}

const CALLERS: Record<'ada' | 'bob' | 'anonymous', SessionCaller | undefined> = {
  ada: { user: { sub: 'ada', iss: 'https://idp.example.com' }, extra: { tenant: 'acme' } },
  bob: { user: { sub: 'bob', iss: 'https://idp.example.com' }, extra: { tenant: 'globex' } },
  anonymous: undefined,
};

type SessionName = keyof typeof CALLERS;

async function serve(tenant: boolean) {
  const direct = await FrontMcpInstance.createDirect(config(tenant));
  const scope = (direct as unknown as { servedScope: Scope }).servedScope;
  const received: Record<SessionName, string[]> = { ada: [], bob: [], anonymous: [] };
  for (const name of Object.keys(CALLERS) as SessionName[]) {
    const notification = (message: { method: string; params: { content: string } }) => {
      if (message.method === 'notifications/claude/channel') received[name].push(message.params.content);
    };
    scope.notifications.registerServer(name, { notification, request: async () => ({}) } as never);
    scope.notifications.setClientCapabilities(name, { experimental: { 'claude/channel': {} } });
    scope.notifications.subscribeAllChannels(name, ['orders', 'status', 'acme-news', 'job-results']);
    const caller = CALLERS[name];
    if (caller) scope.notifications.setCaller(name, caller);
  }
  return { direct, scope, received };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe('channel audience on a server with auth.tenant', () => {
  let served: Awaited<ReturnType<typeof serve>>;

  beforeEach(async () => {
    served = await serve(true);
  });

  afterEach(async () => {
    await served.direct.dispose();
  });

  it('sends a message without an audience to no session, and keeps none for replay', async () => {
    const orders = served.scope.channels!.findByName('orders')!;

    await orders.handleEvent({ text: 'order 1 paid' });
    await served.scope.channelNotifications!.send('orders', 'order 2 paid');
    await settle();

    expect(served.received).toEqual({ ada: [], bob: [], anonymous: [] });
    expect(orders.replayBuffer).toEqual([]);
  });

  it("sends a message for one tenant to that tenant's sessions only", async () => {
    await served.scope.channels!.findByName('orders')!.handleEvent({ text: 'acme order paid', tenantId: 'acme' });
    await served.scope.channelNotifications!.send(
      'orders',
      'globex order paid',
      {},
      { audience: { tenantId: 'globex' } },
    );
    await settle();

    expect(served.received).toEqual({ ada: ['acme order paid'], bob: ['globex order paid'], anonymous: [] });
  });

  it("sends with the channel's own audience, and to every session with 'everyone'", async () => {
    await served.scope.channelNotifications!.send('acme-news', 'acme only');
    await served.scope.channelNotifications!.send('status', 'all systems normal');
    await settle();

    expect(served.received).toEqual({
      ada: ['acme only', 'all systems normal'],
      bob: ['all systems normal'],
      anonymous: ['all systems normal'],
    });
  });

  it('lets a notification name its own audience in place of the channel one', async () => {
    await served.scope.channelNotifications!.send('acme-news', 'for bob', {}, { audience: { sub: 'bob' } });
    await settle();

    expect(served.received).toEqual({ ada: [], bob: ['for bob'], anonymous: [] });
  });

  it('still sends a message for one session without an audience', async () => {
    await served.scope.channels!.findByName('orders')!.pushNotification('your order', {}, 'bob');
    await settle();

    expect(served.received).toEqual({ ada: [], bob: ['your order'], anonymous: [] });
  });

  it('replays a kept message only to the sessions its audience names', async () => {
    const orders = served.scope.channels!.findByName('orders')!;
    await orders.handleEvent({ text: 'acme order shipped', tenantId: 'acme' });
    await settle();
    served.received.ada.length = 0;

    expect([orders.replayBufferedEvents('bob'), orders.replayBufferedEvents('ada')]).toEqual([0, 1]);
    expect(served.received.ada).toEqual(['acme order shipped']);
  });
});

describe('channel audience on a server without auth.tenant', () => {
  let served: Awaited<ReturnType<typeof serve>>;

  beforeEach(async () => {
    served = await serve(false);
  });

  afterEach(async () => {
    await served.direct.dispose();
  });

  it('sends a message without an audience to every subscribed session, as before', async () => {
    await served.scope.channelNotifications!.send('orders', 'order paid');
    await settle();

    expect(served.received).toEqual({ ada: ['order paid'], bob: ['order paid'], anonymous: ['order paid'] });
  });

  it('sends a message with an audience to the sessions it names', async () => {
    await served.scope.channelNotifications!.send('orders', 'for acme', {}, { audience: { tenantId: 'acme' } });
    await settle();

    expect(served.received).toEqual({ ada: ['for acme'], bob: [], anonymous: [] });
  });
});

describe('a session-less stream', () => {
  it('gets only the messages whose audience names its caller', () => {
    const sink = { getSubscribersForChannel: () => [] } as never;
    const logger = { child: () => logger, verbose: jest.fn(), warn: jest.fn(), error: jest.fn() } as never;
    const service = new ChannelNotificationService(sink, logger, undefined, undefined, {
      readerOf: (caller) =>
        caller?.user?.sub
          ? {
              sub: caller.user.sub,
              tenantId: caller.extra?.tenant,
              roles: [],
              permissions: [],
              scopes: [],
              claims: {},
            }
          : undefined,
    });
    const heard: string[] = [];
    service.listen(['orders'], (content) => heard.push(content), CALLERS.bob);

    service.sendToSubscribedSessions('for acme', { source: 'orders' }, { tenantId: 'acme' });
    service.sendToSubscribedSessions('for globex', { source: 'orders' }, { tenantId: 'globex' });
    service.sendToSubscribedSessions('for everyone', { source: 'orders' }, 'everyone');

    expect(heard).toEqual(['for globex', 'for everyone']);
  });
});

describe('a channel audience that names nobody', () => {
  it('refuses the channel when it is declared', () => {
    const declare = () =>
      Channel({ name: 'nobody', source: { type: 'manual' }, audience: {} } as ChannelMetadata)(class {} as never);

    expect(declare).toThrow(/names a sub, a tenantId or roles; use 'everyone'/);
  });
});

describe('startup on a server with auth.tenant', () => {
  async function warningsFor(tenant: boolean): Promise<string[]> {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const instance = await FrontMcpInstance.createForGraph({ ...config(tenant), logging: { level: LogLevel.Warn } });
      await instance.shutdown();
      return warn.mock.calls.map((args) => args.map(String).join(' ')).filter((line) => line.includes('no audience'));
    } finally {
      warn.mockRestore();
    }
  }

  it('names each channel without an audience whose messages can reach several sessions', async () => {
    const warnings = await warningsFor(true);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Channel "orders"');
    expect(warnings[0]).toContain('auth.tenant');
  });

  it('says nothing without auth.tenant', async () => {
    expect(await warningsFor(false)).toEqual([]);
  });
});
