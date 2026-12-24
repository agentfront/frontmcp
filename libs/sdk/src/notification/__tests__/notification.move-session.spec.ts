/** A connection that goes on under another session id, for another caller. */
import { NotificationService } from '../notification.service';

const logger = { verbose: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

describe('NotificationService.moveSession', () => {
  let service: NotificationService;
  let notification: jest.Mock;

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
    service.registerServer('first', { notification, request: jest.fn() } as never);
  });

  it('keeps the connection, what the client declared, its log level and its channels', () => {
    service.setLogLevel('first', 'debug');
    service.setClientCapabilities('first', { sampling: {} });
    service.subscribeChannel('first', 'orders');

    service.moveSession('first', 'second');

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

    service.moveSession('first', 'second');

    expect(service.getRegisteredServer('second')?.caller).toBeUndefined();
    expect(service.getSubscribersForResource('desk://notes')).toEqual([]);
  });

  it('does nothing for a session it does not hold', () => {
    service.moveSession('unknown', 'second');

    expect(service.getRegisteredServer('second')).toBeUndefined();
    expect(service.getRegisteredServer('first')).toBeDefined();
  });
});
