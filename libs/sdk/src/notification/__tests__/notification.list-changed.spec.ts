/**
 * Tests for the list_changed notifications NotificationService broadcasts to the sessions it serves: every session
 * gets them, but one whose latest caller's credentials have expired since.
 */

import { NotificationService } from '../notification.service';

const createMockServer = () => ({ notification: jest.fn(), request: jest.fn() });

function createScope() {
  const logger = { verbose: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return {
    logger: { ...logger, child: jest.fn().mockReturnValue(logger) },
    providers: { cleanupSession: jest.fn() },
    resources: { subscribe: jest.fn().mockReturnValue(() => {}) },
    tools: { subscribe: jest.fn().mockReturnValue(() => {}) },
    prompts: { subscribe: jest.fn().mockReturnValue(() => {}) },
  };
}

describe('NotificationService.broadcastNotification', () => {
  const nowSeconds = () => Math.floor(Date.now() / 1000);

  it('sends a list_changed to each session, but one whose caller was last seen with expired credentials', () => {
    const service = new NotificationService(createScope() as never);
    const current = createMockServer();
    const expired = createMockServer();
    const unknownExpiry = createMockServer();
    service.registerServer('current', current as never);
    service.registerServer('expired', expired as never);
    service.registerServer('unknown-expiry', unknownExpiry as never);
    service.setCaller('current', { clientId: 'client-1', expiresAt: nowSeconds() + 600 });
    service.setCaller('expired', { clientId: 'client-2', expiresAt: nowSeconds() - 60 });
    service.setCaller('unknown-expiry', { clientId: 'client-3' });

    service.broadcastNotification('notifications/tools/list_changed');

    const sent = { method: 'notifications/tools/list_changed', params: {} };
    expect(current.notification).toHaveBeenCalledWith(sent);
    expect(unknownExpiry.notification).toHaveBeenCalledWith(sent);
    expect(expired.notification).not.toHaveBeenCalled();
  });

  it('sends them to the session again once a request with new credentials replaced its caller', () => {
    const service = new NotificationService(createScope() as never);
    const server = createMockServer();
    service.registerServer('session-1', server as never);
    service.setCaller('session-1', { clientId: 'client-1', expiresAt: nowSeconds() - 60 });
    service.broadcastNotification('notifications/prompts/list_changed');

    service.setCaller('session-1', { clientId: 'client-1', expiresAt: nowSeconds() + 600 });
    service.broadcastNotification('notifications/prompts/list_changed');

    expect(server.notification).toHaveBeenCalledTimes(1);
  });
});
