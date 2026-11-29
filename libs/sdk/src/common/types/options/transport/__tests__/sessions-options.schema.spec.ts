import { transportOptionsSchema } from '../schema';

describe('transport.sessions', () => {
  it('is optional', () => {
    expect(transportOptionsSchema.parse({}).sessions).toBeUndefined();
  });

  it.each([
    { idleTimeoutMs: 60_000, maxSessions: 100 },
    { idleTimeoutMs: false, maxSessions: false },
    { maxSessions: 0 },
  ])('accepts %j', (sessions) => {
    expect(transportOptionsSchema.parse({ sessions }).sessions).toEqual(sessions);
  });

  it.each([{ idleTimeoutMs: -1 }, { idleTimeoutMs: 2 ** 31 }, { maxSessions: 1.5 }, { maxSessions: -1 }])(
    'refuses %j',
    (sessions) => {
      expect(transportOptionsSchema.safeParse({ sessions }).success).toBe(false);
    },
  );
});
