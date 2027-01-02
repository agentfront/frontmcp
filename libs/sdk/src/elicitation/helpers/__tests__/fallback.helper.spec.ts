/**
 * Tests for elicitation fallback helpers.
 */
import type { ClientCapabilities } from '@frontmcp/protocol';

import type { Scope } from '../../../scope';
import { type FallbackExecutionResult } from '../../elicitation.types';
import { canDeliverNotifications, handleWaitingFallback } from '../fallback.helper';

// Mock Scope with notifications service
function createMockScope(clientCapabilities: ClientCapabilities | undefined): Scope {
  return {
    notifications: {
      getClientCapabilities: jest.fn().mockReturnValue(clientCapabilities),
    },
  } as unknown as Scope;
}

describe('canDeliverNotifications', () => {
  const sessionId = 'test-session-123';

  it('should return false when capabilities is undefined', () => {
    const scope = createMockScope(undefined);

    const result = canDeliverNotifications(scope, sessionId);

    expect(result).toBe(false);
  });

  it('should return false when capabilities is an empty object', () => {
    const scope = createMockScope({});

    const result = canDeliverNotifications(scope, sessionId);

    expect(result).toBe(false);
  });

  it('should return false when capabilities has all undefined values', () => {
    // This is the key bug case: handler creates object with explicit keys but undefined values
    const capabilities: ClientCapabilities = {
      roots: undefined,
      sampling: undefined,
      experimental: undefined,
      elicitation: undefined,
    };
    const scope = createMockScope(capabilities);

    const result = canDeliverNotifications(scope, sessionId);

    expect(result).toBe(false);
  });

  it('should return true when capabilities has at least one defined value', () => {
    const capabilities: ClientCapabilities = {
      roots: { listChanged: true },
      sampling: undefined,
      experimental: undefined,
    };
    const scope = createMockScope(capabilities);

    const result = canDeliverNotifications(scope, sessionId);

    expect(result).toBe(true);
  });

  it('should return true when client supports sampling', () => {
    const capabilities: ClientCapabilities = {
      sampling: {},
    };
    const scope = createMockScope(capabilities);

    const result = canDeliverNotifications(scope, sessionId);

    expect(result).toBe(true);
  });

  it('should return true when client has experimental capabilities', () => {
    const capabilities: ClientCapabilities = {
      experimental: { customFeature: true } as unknown as ClientCapabilities['experimental'],
    };
    const scope = createMockScope(capabilities);

    const result = canDeliverNotifications(scope, sessionId);

    expect(result).toBe(true);
  });

  it('should return true when client supports elicitation', () => {
    const capabilities: ClientCapabilities = {
      elicitation: {},
    };
    const scope = createMockScope(capabilities);

    const result = canDeliverNotifications(scope, sessionId);

    expect(result).toBe(true);
  });

  it('should return true when client has multiple defined capabilities', () => {
    const capabilities: ClientCapabilities = {
      roots: { listChanged: true },
      sampling: {},
      elicitation: {},
    };
    const scope = createMockScope(capabilities);

    const result = canDeliverNotifications(scope, sessionId);

    expect(result).toBe(true);
  });

  it('should ask for the client of the request, in its session', () => {
    const scope = createMockScope(undefined);
    const authInfo = { sessionId };

    canDeliverNotifications(scope, sessionId, authInfo);

    expect(scope.notifications.getClientCapabilities).toHaveBeenCalledWith(sessionId, authInfo);
  });
});

describe('handleWaitingFallback', () => {
  const TTL = 1000;
  const answered = { content: [{ type: 'text', text: 'Booked' }] };

  function waitFor(getResolvedResult: () => Promise<unknown>) {
    let publish: ((result: FallbackExecutionResult) => void) | undefined;
    const elicitationStore = {
      getResolvedResult,
      subscribeFallbackResult: async (_id: string, listener: (result: FallbackExecutionResult) => void) => {
        publish = listener;
        return async () => undefined;
      },
    };
    const scope = { elicitationStore, notifications: { sendNotificationToSession: jest.fn() } } as unknown as Scope;
    const logger = { info: jest.fn(), warn: jest.fn(), verbose: jest.fn(), error: jest.fn() } as never;
    const question = { elicitId: 'q-1', elicitMessage: 'Which day?', schema: {}, toolName: 'book', ttl: TTL } as never;
    const result = handleWaitingFallback({ scope, sessionId: 'session-1', logger }, question, 'asked-1');
    return { result, publish: (value: FallbackExecutionResult) => publish?.(value) };
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('answers that nobody responded once the time is up', async () => {
    const { result } = waitFor(async () => null);

    await jest.advanceTimersByTimeAsync(TTL);

    await expect(result).resolves.toMatchObject({ isError: true });
  });

  it('waits on for the result of a question that was answered, while the tool runs or asks its next one', async () => {
    const { result, publish } = waitFor(async () => ({ elicitId: 'q-1', result: { status: 'accept' } }));

    await jest.advanceTimersByTimeAsync(TTL * 2.5);
    publish({ success: true, result: answered, questionId: 'asked-1' });

    await expect(result).resolves.toBe(answered);
  });

  it('takes the outcome of its own question, and leaves that of another one with the same id', async () => {
    const { result, publish } = waitFor(async () => null);

    await jest.advanceTimersByTimeAsync(1);
    publish({ success: true, result: { content: [] }, questionId: 'asked-0' });
    publish({ success: true, result: answered, questionId: 'asked-1' });

    await expect(result).resolves.toBe(answered);
  });

  it('ends when the kept answer is gone too', async () => {
    let isKept = true;
    const { result } = waitFor(async () => (isKept ? { elicitId: 'q-1' } : null));

    await jest.advanceTimersByTimeAsync(TTL * 1.5);
    isKept = false;
    await jest.advanceTimersByTimeAsync(TTL);

    await expect(result).resolves.toMatchObject({ isError: true });
  });
});
