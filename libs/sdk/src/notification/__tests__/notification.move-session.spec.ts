/** A connection that goes on under another session id, for another caller. */
import { NotificationService } from '../notification.service';

const logger = { verbose: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

describe('NotificationService.moveSession', () => {
  let service: NotificationService;
  let notification: jest.Mock;
  let server: Parameters<NotificationService['registerServer']>[1];

  beforeEach(() => {
    const listeners = { subscribe: jest.fn().mockReturnValue(() => undefined) };
    service = new NotificationService({
      logger: { ...logger, child: () => logger },
      providers: { cleanupSession: jest.fn() },
      resources: { ...listeners, watchUri: jest.fn(), unwatchUri: jest.fn() },
      tools: listeners,
      prompts: listeners,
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
});
