/** A connection that goes on under another session id, for another caller. */
import { NotificationService } from '../notification.service';
import { onConnection } from '../request-connection';

const logger = { verbose: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

describe('NotificationService.moveSession', () => {
  let service: NotificationService;
  let notification: jest.Mock;
  let server: Parameters<NotificationService['registerServer']>[1];
  let watched: { watchUri: jest.Mock; unwatchUri: jest.Mock };

  beforeEach(() => {
    const listeners = { subscribe: jest.fn().mockReturnValue(() => undefined) };
    watched = { watchUri: jest.fn(), unwatchUri: jest.fn() };
    service = new NotificationService({
      logger: { ...logger, child: () => logger },
      providers: { cleanupSession: jest.fn() },
      resources: { ...listeners, ...watched },
      tools: listeners,
      prompts: listeners,
      metadata: {},
    } as never);
    notification = jest.fn().mockResolvedValue(undefined);
    server = { notification, request: jest.fn() } as never;
    service.registerServer('first', server);
  });

  it('keeps the connection, what the client declared, its log level and its channels', () => {
    service.setLogLevel('first', 'debug');
    service.setClientCapabilities('first', { sampling: {} });
    service.subscribeChannel('first', 'orders');

    service.moveSession('first', 'second', server);

    expect(service.getRegisteredServer('first')).toBeUndefined();
    expect(service.getRegisteredServer('second')).toMatchObject({
      sessionId: 'second',
      clientCapabilities: { sampling: {} },
    });
    service.sendLogMessageToSession('second', 'debug', 'import', 'saving');
    expect(notification).toHaveBeenCalledTimes(1);
    expect(service.getSubscribersForChannel('orders')).toEqual(['second']);
  });

  it('ends the resource subscriptions and forgets the caller of the session before', () => {
    service.setCaller('first', { clientId: 'ada', scopes: [] });
    service.subscribeResource('first', 'desk://notes');

    service.moveSession('first', 'second', server);

    expect(service.getRegisteredServer('second')?.caller).toBeUndefined();
    expect(service.getSubscribersForResource('desk://notes')).toEqual([]);
  });

  it('leaves a session to the connection that is registered for it', () => {
    const other = { notification: jest.fn(), request: jest.fn() } as never;
    service.moveSession('first', 'second', other);
    expect(service.getRegisteredServer('first')?.server).toBe(server);

    service.registerServer('second', other);
    service.moveSession('second', 'first', other);

    expect(service.getRegisteredServer('first')?.server).toBe(server);
    expect(service.getRegisteredServer('second')).toBeUndefined();
  });

  it('gives a session to the next connection that has its id, with what was declared under it', () => {
    const other = { notification: jest.fn().mockResolvedValue(undefined), request: jest.fn() } as never;
    const bob = { clientId: 'bob', scopes: [] };
    service.setCaller('first', { clientId: 'ada', scopes: [] });
    service.setLogLevel('first', 'debug');
    service.enterSession('first', other, { scopes: [] });
    service.setCaller('first', bob, other);
    expect(service.getRegisteredServer('first')).toMatchObject({ server, caller: { clientId: 'ada' } });

    service.leaveSession('first', server);

    expect(service.getRegisteredServer('first')).toMatchObject({ server: other, caller: bob });
    expect(service.sendLogMessageToSession('first', 'debug', 'import', 'saving')).toBe(true);
    service.leaveSession('first', other);
    expect(service.getRegisteredServer('first')).toBeUndefined();
  });

  it('keeps the resource subscriptions and the platform bindings of two connections with one id apart', () => {
    const other = { notification: jest.fn(), request: jest.fn() } as never;
    service.enterSession('first', other, { scopes: [] });
    service.subscribeResource('first', 'desk://notes', { DB: 'first' }, server);
    service.subscribeResource('first', 'desk://plans', undefined, other);
    expect(service.getSubscribersForResource('desk://plans')).toEqual([]);
    expect(service.unsubscribeResource('first', 'desk://notes', other)).toBe(false);

    service.leaveSession('first', server);

    expect(service.getSubscribersForResource('desk://notes')).toEqual([]);
    expect(service.getSubscribersForResource('desk://plans')).toEqual(['first']);
    expect(service.getRegisteredServer('first')?.platformEnv).toBeUndefined();
    expect(service.subscribeResource('first', 'desk://late', undefined, server)).toBe(false);
    service.leaveSession('first', other);
    expect(watched.unwatchUri.mock.calls).toEqual(watched.watchUri.mock.calls);
  });

  it('gives a session to its client over a network before the connections that have its id', () => {
    const [desk, tray] = [1, 2].map(() => ({ notification: jest.fn(), request: jest.fn() }) as never);
    service.enterSession('first', desk, { clientId: 'bob', scopes: [] });
    service.enterSession('first', tray, { scopes: [] });
    service.unregisterServer('first');
    expect(service.getRegisteredServer('first')?.server).toBe(desk);

    service.registerServer('first', server);
    service.setCaller('first', { clientId: 'ada', scopes: [] });
    service.subscribeResource('first', 'desk://notes', { DB: 'first' });
    expect(service.getRegisteredServer('first')).toMatchObject({ server, caller: { clientId: 'ada' } });

    service.unregisterServer('first');
    expect(service.getRegisteredServer('first')).toMatchObject({ server: desk, caller: { clientId: 'bob' } });
    expect(service.getRegisteredServer('first')?.platformEnv).toBeUndefined();
    expect(service.getSubscribersForResource('desk://notes')).toEqual([]);
    service.leaveSession('first', desk);
    expect(service.getRegisteredServer('first')?.server).toBe(tray);
  });

  it('ends a session for the connection that is named, once, and leaves it to the next one', () => {
    const [next, later] = [1, 2].map(() => ({ notification: jest.fn(), request: jest.fn() }) as never);
    service.enterSession('first', next, { scopes: [] });
    service.enterSession('first', later, { scopes: [] });

    expect([service.unregisterServer('first', server), service.unregisterServer('first', server)]).toEqual([
      true,
      false,
    ]);

    expect(service.getRegisteredServer('first')?.server).toBe(next);
    service.leaveSession('first', next);
    expect(service.getRegisteredServer('first')?.server).toBe(later);
  });

  it('keeps the channels of a connection that waits apart from those of the one that has the session', () => {
    const desk = { notification: jest.fn(), request: jest.fn() } as never;
    service.enterSession('second', desk, { scopes: [] });
    service.subscribeChannel('second', 'orders');
    service.registerServer('second', server);
    service.subscribeChannel('second', 'alerts');
    service.unsubscribeChannel('second', 'orders');

    service.unregisterServer('second', server);

    expect(service.getRegisteredServer('second')?.server).toBe(desk);
    expect(service.getChannelSubscriptions('second')).toEqual(['orders']);
  });

  it('has what the client of a waiting connection declares count once the connection has the session', () => {
    const other = { notification: jest.fn(), request: jest.fn() } as never;
    service.setClientCapabilities('first', { sampling: {} });
    service.setClientInfo('first', { name: 'desk', version: '1.0.0' });
    service.enterSession('first', other, { scopes: [] });
    service.setClientCapabilities('first', { roots: { listChanged: true } }, other);
    service.setClientInfo('first', { name: 'tray', version: '2.0.0' }, other);
    service.subscribeAllChannels('first', ['orders'], other);
    expect(service.setLogLevel('first', 'debug', other)).toBe(true);
    expect(service.getLogLevel('first')).toBeUndefined();
    expect(service.getRegisteredServer('first')).toMatchObject({
      server,
      clientCapabilities: { sampling: {} },
      clientInfo: { name: 'desk' },
    });
    expect(service.getChannelSubscriptions('first')).toEqual([]);

    service.leaveSession('first', server);

    expect(service.getRegisteredServer('first')).toMatchObject({
      server: other,
      clientCapabilities: { roots: { listChanged: true } },
      clientInfo: { name: 'tray' },
    });
    expect(service.getChannelSubscriptions('first')).toEqual(['orders']);
    expect(service.getLogLevel('first')).toBe('debug');
  });

  it('keeps the choice of a connection to follow no channel', () => {
    const other = { notification: jest.fn(), request: jest.fn() } as never;
    service.subscribeChannel('first', 'orders');
    service.enterSession('first', other, { scopes: [] });
    service.subscribeAllChannels('first', [], other);
    service.leaveSession('first', server);
    expect(service.getChannelSubscriptions('first')).toEqual([]);

    // It waits while a client over a network has the session, and goes on elsewhere
    service.registerServer('first', server);
    service.subscribeChannel('first', 'refunds');
    service.unregisterServer('first', server);
    expect(service.getChannelSubscriptions('first')).toEqual([]);
    service.registerServer('second', server);
    service.subscribeChannel('second', 'refunds');
    service.moveSession('first', 'second', other);
    service.unregisterServer('second', server);
    expect(service.getRegisteredServer('second')?.server).toBe(other);
    expect(service.getChannelSubscriptions('second')).toEqual([]);
  });

  it.each([[[]], [['refunds']]])('has the channels %j a connection chooses replace those it found', (chosen) => {
    const other = { notification: jest.fn(), request: jest.fn() } as never;
    service.subscribeChannel('first', 'orders');
    service.enterSession('first', other, { scopes: [] });
    service.leaveSession('first', server);
    expect(service.getChannelSubscriptions('first')).toEqual(['orders']);

    service.subscribeAllChannels('first', chosen, other);

    expect(service.getChannelSubscriptions('first')).toEqual(chosen);
    service.moveSession('first', 'second', other);
    expect(service.getChannelSubscriptions('second')).toEqual(chosen);
  });

  it.each([
    ['follows the one it found no more', () => service.unsubscribeChannel('first', 'orders')],
    [
      'chose that one itself, and follows it no more',
      () => {
        service.subscribeChannel('first', 'orders');
        service.unsubscribeChannel('first', 'orders');
      },
    ],
    ['declared none', (other: never) => service.subscribeAllChannels('first', [], other)],
  ])('keeps the choice of no channel of a connection that %s, in a session another one has', (_name, choosesNone) => {
    const other = { notification: jest.fn(), request: jest.fn() } as never;
    service.subscribeChannel('first', 'orders');
    service.enterSession('first', other, { scopes: [] });
    service.leaveSession('first', server);
    choosesNone(other);
    service.enterSession('second', server, { scopes: [] });
    service.subscribeChannel('second', 'refunds');

    service.moveSession('first', 'second', other);
    service.leaveSession('second', server);

    expect(service.getRegisteredServer('second')?.server).toBe(other);
    expect(service.getChannelSubscriptions('second')).toEqual([]);
  });

  it.each([
    ['leaves one of the two it found', ['orders', 'alerts']],
    ['leaves one that nobody follows', []],
  ])('gives the channels of its next session to a connection that %s, as that is no choice of its own', (_, found) => {
    const other = { notification: jest.fn(), request: jest.fn() } as never;
    service.subscribeAllChannels('first', found, server);
    service.enterSession('first', other, { scopes: [] });
    service.leaveSession('first', server);
    service.unsubscribeChannel('first', 'orders');
    service.enterSession('second', server, { scopes: [] });
    service.subscribeChannel('second', 'refunds');

    service.moveSession('first', 'second', other);
    service.leaveSession('second', server);

    expect(service.getChannelSubscriptions('second')).toEqual(['refunds']);
  });

  it.each([
    ['', 1, () => service.unsubscribeChannel('first', 'orders')],
    [', also when several others had the session', 2, () => service.unsubscribeChannel('first', 'orders')],
    [', also when another one declared none', 1, (other: never) => service.subscribeAllChannels('first', [], other)],
  ])('gives a client over a network the channels it had each time it comes back%s', (_name, count, choosesNone) => {
    const others = Array.from({ length: count }, () => ({ notification: jest.fn(), request: jest.fn() }) as never);
    service.subscribeChannel('first', 'orders');
    for (const other of others) service.enterSession('first', other, { scopes: [] });
    service.unregisterServer('first', server);
    choosesNone(others[0]);

    for (let time = 1; time <= 3; time++) {
      service.registerServer('first', server);
      expect(service.getChannelSubscriptions('first')).toEqual(['orders']);

      service.unregisterServer('first', server);
      const next = others.find((other) => service.getRegisteredServer('first')?.server === other);
      choosesNone(next as never);
      expect(service.getChannelSubscriptions('first')).toEqual([]);
      // One of several leaves the session too
      if (others.length > 1) for (const other of others.splice(0, 1)) service.leaveSession('first', other);
    }
  });

  it.each([
    ['goes on under another session', 'second'],
    ['had to wait for its session', 'desk'],
  ])('asks a connection for its roots again once it %s', async (_name, sessionId) => {
    const request = jest.fn().mockResolvedValue({ roots: [{ uri: 'file:///workspace' }] });
    const other = { notification: jest.fn(), request } as never;
    service.enterSession('desk', other, { scopes: [] });
    service.setClientCapabilities('desk', { roots: { listChanged: true } });
    for (const _call of [1, 2]) await service.listRoots('desk');
    expect(request).toHaveBeenCalledTimes(1);

    if (sessionId === 'second') service.moveSession('desk', 'second', other);
    else {
      service.registerServer('desk', server);
      service.unregisterServer('desk', server);
    }

    expect(await service.listRoots(sessionId)).toEqual([{ uri: 'file:///workspace' }]);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['', 1, () => service.unsubscribeChannel('first', 'orders')],
    [', also when several others had the session', 2, () => service.unsubscribeChannel('first', 'orders')],
    [', also when another one declared none', 1, (other: never) => service.subscribeAllChannels('first', [], other)],
  ])('gives a client over a network the channels it had each time it comes back%s', (_name, count, choosesNone) => {
    const others = Array.from({ length: count }, () => ({ notification: jest.fn(), request: jest.fn() }) as never);
    service.subscribeChannel('first', 'orders');
    for (const other of others) service.enterSession('first', other, { scopes: [] });
    service.unregisterServer('first', server);
    choosesNone(others[0]);

    for (let time = 1; time <= 3; time++) {
      service.registerServer('first', server);
      expect(service.getChannelSubscriptions('first')).toEqual(['orders']);

      service.unregisterServer('first', server);
      const next = others.find((other) => service.getRegisteredServer('first')?.server === other);
      choosesNone(next as never);
      expect(service.getChannelSubscriptions('first')).toEqual([]);
      // One of several leaves the session too
      if (others.length > 1) for (const other of others.splice(0, 1)) service.leaveSession('first', other);
    }
  });

  it('leaves what the client before it declared with the session, and what it declares itself is all it has', () => {
    const [desk, tray] = [1, 2].map(() => ({ notification: jest.fn(), request: jest.fn() }) as never);
    const declared = (sessionId: string) => [
      service.getClientCapabilities(sessionId),
      service.getClientInfo(sessionId)?.name,
      service.getPlatformType(sessionId),
    ];
    service.setClientCapabilities('first', { sampling: {} });
    service.setClientInfo('first', { name: 'claude-desktop', version: '1.0.0' });
    const found = declared('first');
    service.enterSession('first', desk, { scopes: [] });
    service.enterSession('first', tray, { scopes: [] });
    service.unregisterServer('first', server);
    expect(declared('first')).toEqual(found);

    service.moveSession('first', 'second', desk);
    expect(declared('second')).toEqual([undefined, undefined, 'unknown']);
    expect(declared('first')).toEqual(found);

    service.setClientCapabilities('first', { elicitation: {} }, tray);
    expect(declared('first')).toEqual([{ elicitation: {} }, undefined, 'unknown']);
    service.moveSession('first', 'third', tray);
    expect(declared('third')).toEqual([{ elicitation: {} }, undefined, 'unknown']);
  });

  it('keeps the choice of no channel once a session follows none any more', () => {
    const desk = { notification: jest.fn(), request: jest.fn() } as never;
    service.enterSession('second', desk, { scopes: [] });
    service.subscribeChannel('second', 'orders');
    expect(service.unsubscribeChannel('second', 'orders')).toBe(true);
    service.registerServer('second', server);
    service.subscribeChannel('second', 'refunds');

    service.unregisterServer('second', server);

    expect(service.getRegisteredServer('second')?.server).toBe(desk);
    expect(service.getChannelSubscriptions('second')).toEqual([]);
  });

  it('gives a connection that left the session the channels it chose, in the session it has now', () => {
    const other = { notification: jest.fn(), request: jest.fn() } as never;
    service.enterSession('first', other, { scopes: [] });
    service.moveSession('first', 'second', other);

    service.subscribeAllChannels('first', ['orders'], other);

    expect(service.setLogLevel('first', 'debug', other)).toBe(false);
    expect(service.getLogLevel('first')).toBeUndefined();
    expect(service.getSubscribersForChannel('orders')).toEqual(['second']);
    service.leaveSession('second', other);
    service.subscribeAllChannels('second', ['orders'], other);
    expect(service.getSubscribersForChannel('orders')).toEqual([]);
  });

  it('answers what the client of a request declared, also while another connection has its session', () => {
    const desk = { notification: jest.fn(), request: jest.fn() } as never;
    const authInfo = { transport: onConnection({}, desk) };
    const answers = (of?: object) => [
      service.getClientCapabilities('second', of),
      service.getClientInfo('second', of)?.name,
      service.getPlatformType('second', of),
    ];
    service.enterSession('second', desk, { scopes: [] });
    service.setClientCapabilities('second', { elicitation: {} }, desk);
    service.setClientInfo('second', { name: 'claude-desktop', version: '1.0.0' }, desk);
    const declared = answers(authInfo);
    expect(declared).toEqual([{ elicitation: {} }, 'claude-desktop', 'claude']);

    service.registerServer('second', server);
    service.setClientInfo('second', { name: 'cursor', version: '1.0.0' });
    expect(answers(authInfo)).toEqual(declared);
    expect(answers()).toEqual([undefined, 'cursor', 'cursor']);

    service.leaveSession('second', desk);
    expect(answers(authInfo)).toEqual([undefined, undefined, 'unknown']);
  });

  it('gives a session that is unregistered to the connection that waits for it, and ends a terminated one for all', () => {
    const other = { notification: jest.fn(), request: jest.fn() } as never;
    service.enterSession('first', other, { scopes: [] });
    service.enterSession('first', { notification: jest.fn(), request: jest.fn() } as never, { scopes: [] });

    expect(service.unregisterServer('first')).toBe(true);
    expect(service.getRegisteredServer('first')?.server).toBe(other);

    expect(service.terminateSession('first')).toBe(true);
    expect(service.getRegisteredServer('first')).toBeUndefined();
    expect(service.terminateSession('first')).toBe(false);
  });

  it('forgets the connections that wait when the service ends', async () => {
    const other = { notification: jest.fn(), request: jest.fn() } as never;
    service.enterSession('first', other, { scopes: [] });
    service.subscribeResource('first', 'desk://notes', undefined, other);

    await service.destroy();
    service.leaveSession('first', server);

    expect(service.serverCount).toBe(0);
    expect(service.setCaller('first', { scopes: [] }, other)).toBe(false);
    expect(watched.unwatchUri).toHaveBeenCalledWith('desk://notes');
  });

  it('keeps what a connection declared while another one has its session', () => {
    const other = { notification: jest.fn(), request: jest.fn() } as never;
    service.setClientCapabilities('first', { sampling: {} });
    service.setLogLevel('first', 'debug');
    service.subscribeChannel('first', 'orders');
    service.registerServer('second', other);

    service.moveSession('first', 'second', server);
    service.moveSession('second', 'third', server);

    expect(service.getRegisteredServer('second')?.server).toBe(other);
    expect(service.getRegisteredServer('third')).toMatchObject({ server, clientCapabilities: { sampling: {} } });
    expect(service.getSubscribersForChannel('orders')).toEqual(['third']);
  });

  it('moves a connection that waits with what its own client declared', () => {
    const other = { notification: jest.fn(), request: jest.fn() } as never;
    service.setClientCapabilities('first', { sampling: {} });
    service.setLogLevel('first', 'debug');
    service.subscribeChannel('first', 'orders');
    service.enterSession('first', other, { scopes: [] });

    service.moveSession('first', 'second', other);

    expect(service.getRegisteredServer('second')?.server).toBe(other);
    expect(service.getClientCapabilities('second')).toBeUndefined();
    expect(service.getLogLevel('second')).toBeUndefined();
    expect(service.getChannelSubscriptions('second')).toEqual([]);
    expect([service.getLogLevel('first'), service.getChannelSubscriptions('first')]).toEqual(['debug', ['orders']]);
  });

  it('leaves with a session what a connection found there, and moves with what its own client declared', () => {
    const other = { notification: jest.fn(), request: jest.fn() } as never;
    const settings = (sessionId: string) => [
      service.getLogLevel(sessionId),
      service.getChannelSubscriptions(sessionId),
    ];
    service.setLogLevel('first', 'debug');
    service.subscribeChannel('first', 'orders');
    service.enterSession('first', other, { scopes: [] });
    service.leaveSession('first', server);
    expect(settings('first')).toEqual(['debug', ['orders']]);
    service.subscribeChannel('first', 'refunds');

    // A client over a network takes the session back, with what it chose itself, and leaves it again
    service.registerServer('first', server);
    expect(settings('first')).toEqual(['debug', ['orders']]);
    service.unregisterServer('first', server);
    service.moveSession('first', 'second', other);
    expect(settings('second')).toEqual([undefined, ['refunds']]);

    service.setLogLevel('second', 'error');
    service.moveSession('second', 'third', other);
    expect(settings('third')).toEqual(['error', ['refunds']]);
  });

  it('gives a client over a network neither the channels nor the log level a connection in process chose', () => {
    const desk = { notification: jest.fn(), request: jest.fn() } as never;
    service.enterSession('desk', desk, { scopes: [] });
    service.setLogLevel('desk', 'debug', desk);
    service.subscribeAllChannels('desk', ['refunds'], desk);

    service.registerServer('desk', server);
    expect([service.getLogLevel('desk'), service.getChannelSubscriptions('desk')]).toEqual([undefined, []]);

    service.unregisterServer('desk', server);
    expect([service.getLogLevel('desk'), service.getChannelSubscriptions('desk')]).toEqual(['debug', ['refunds']]);
  });

  it('sends what a request sends to the connection it came on, by the log level of its client', () => {
    const sent = jest.fn().mockResolvedValue(undefined);
    const desk = { notification: sent, request: jest.fn() } as never;
    const report = () => [
      service.sendProgressNotification('second', 'import', 1, 2, undefined, 7, desk),
      service.sendLogMessageToSession('second', 'info', 'import', 'saving', 7, desk),
    ];
    service.enterSession('second', desk, { scopes: [] });
    service.setLogLevel('second', 'info', desk);
    expect(report()).toEqual([true, true]);

    service.registerServer('second', server);
    service.setLogLevel('second', 'error');
    expect(report()).toEqual([true, true]);
    expect(sent).toHaveBeenCalledTimes(4);
    expect(sent).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'notifications/message' }), {
      relatedRequestId: 7,
    });

    // The connection goes on for another caller, comes back, and closes
    service.moveSession('second', 'third', desk);
    expect(report()).toEqual([false, false]);
    service.moveSession('third', 'second', desk);
    expect(report()).toEqual([true, true]);
    service.leaveSession('second', desk);
    expect(report()).toEqual([false, false]);
    expect(sent).toHaveBeenCalledTimes(6);
    expect(notification).not.toHaveBeenCalled();
  });

  it('tells the channels of the connection it is asked for, else those of the one that has the session', () => {
    const waiting = { notification: jest.fn(), request: jest.fn() } as never;
    service.enterSession('first', waiting, { scopes: [] });
    service.subscribeChannel('first', 'orders');
    service.subscribeAllChannels('first', ['alerts'], waiting);

    const subscribed = (channel: string) =>
      [undefined, server, waiting].map((connection) => service.isChannelSubscribed('first', channel, connection));

    expect({ orders: subscribed('orders'), alerts: subscribed('alerts') }).toEqual({
      orders: [true, true, false],
      alerts: [false, false, true],
    });
  });

  it('ends a connection that waits, and leaves the session it waited for', () => {
    const other = { notification: jest.fn(), request: jest.fn() } as never;
    service.enterSession('first', other, { scopes: [] });

    service.leaveSession('first', other);
    service.leaveSession('first', server);

    expect(service.getRegisteredServer('first')).toBeUndefined();
  });

  it('does nothing for a session it does not hold', () => {
    service.moveSession('unknown', 'second', server);

    expect(service.getRegisteredServer('second')).toBeUndefined();
    expect(service.getRegisteredServer('first')).toBeDefined();
  });

  it('asks the client of a request for its roots, also while another connection has its session', async () => {
    const clientWith = (name: string) =>
      ({
        notification: jest.fn(),
        request: jest.fn().mockResolvedValue({ roots: [{ uri: `file:///${name}` }] }),
      }) as never;
    const [desk, next] = [clientWith('desk'), clientWith('next')];
    const authInfo = { transport: onConnection({}, desk) };
    const names = async (of?: object) =>
      (await service.listRoots('second', { authInfo: of })).map(({ uri }) => uri.slice(8)).join();
    service.registerServer('second', next);
    service.setClientCapabilities('second', { roots: {} });
    service.enterSession('second', desk, { scopes: [] });
    expect([service.supportsRoots('second', authInfo), await names(authInfo)]).toEqual([false, '']);

    service.setClientCapabilities('second', { roots: {} }, desk);
    expect([service.supportsRoots('second', authInfo), await names(authInfo), await names()]).toEqual([
      true,
      'desk',
      'next',
    ]);
    service.invalidateRootsCache('second', desk);
    expect([service.getCachedRoots('second', authInfo), service.getCachedRoots('second')]).toEqual([
      undefined,
      [{ uri: 'file:///next' }],
    ]);

    service.leaveSession('second', desk);
    expect([service.supportsRoots('second', authInfo), await names(authInfo)]).toEqual([false, '']);
  });

  it('keeps no roots the client read before it said that they changed', async () => {
    let answer: (result: object) => void = () => undefined;
    const request = jest
      .fn()
      .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
      .mockResolvedValue({ roots: [{ uri: 'file:///new' }] });
    service.registerServer('roots', { notification: jest.fn(), request } as never);
    service.setClientCapabilities('roots', { roots: {} });

    const first = service.listRoots('roots');
    service.invalidateRootsCache('roots');
    answer({ roots: [{ uri: 'file:///old' }] });

    expect(await first).toEqual([{ uri: 'file:///old' }]);
    expect(service.getCachedRoots('roots')).toBeUndefined();
    expect(await service.listRoots('roots')).toEqual([{ uri: 'file:///new' }]);
  });
});
