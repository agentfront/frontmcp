/** Notifications pushed to a session of a WAG principal keep their order while its registry entry is read. */
import { NotificationService } from '../notification.service';

const logger = { verbose: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
const agent = { clientId: 'wag:ci', scopes: [] };

function serviceWith(isWorkloadOwnerLive: jest.Mock) {
  const listeners = { subscribe: jest.fn().mockReturnValue(() => undefined) };
  const scope = {
    logger: { ...logger, child: () => logger },
    providers: { cleanupSession: jest.fn() },
    resources: listeners,
    tools: listeners,
    prompts: listeners,
    auth: { isWorkloadOwnerLive },
  };
  const service = new NotificationService(scope as never);
  const notification = jest.fn().mockResolvedValue(undefined);
  service.registerServer('session-1', { notification, request: jest.fn() } as never);
  service.setCaller('session-1', agent);
  const sent = () => notification.mock.calls.map(([message]) => message.params.progress);
  const methods = () => notification.mock.calls.map(([message]) => message.method);
  return { service, sent, methods };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('a session of a WAG principal', () => {
  it('gets its notifications in the order they were sent, also when a later check answers first', async () => {
    let answerFirst: (live: boolean) => void = () => undefined;
    const isWorkloadOwnerLive = jest
      .fn()
      .mockReturnValueOnce(new Promise<boolean>((resolve) => (answerFirst = resolve)))
      .mockResolvedValue(true);
    const { service, sent } = serviceWith(isWorkloadOwnerLive);

    service.sendProgressNotification('session-1', 'token-1', 1);
    service.sendProgressNotification('session-1', 'token-1', 2);
    await settle();
    answerFirst(true);
    await settle();

    expect(sent()).toEqual([1, 2]);
  });

  it('is told that a list changed also when a request with a newer token came during the check', async () => {
    let answer: (live: boolean) => void = () => undefined;
    const isWorkloadOwnerLive = jest
      .fn()
      .mockReturnValueOnce(new Promise<boolean>((resolve) => (answer = resolve)))
      .mockResolvedValue(true);
    const { service, methods } = serviceWith(isWorkloadOwnerLive);

    service.broadcastNotification('notifications/tools/list_changed');
    service.setCaller('session-1', { ...agent, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
    answer(true);
    await settle();

    expect(methods()).toEqual(['notifications/tools/list_changed']);
  });
});
