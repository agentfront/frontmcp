import { deriveChannelKey, signChannelMessage, verifyChannelMessage } from '../channel-signature';

describe('channel message signatures', () => {
  const key = new Uint8Array(32).fill(3);
  const message = { kind: 'end-session', requestId: 'r-1', sessionId: 's-1', instanceId: 'i-1' };

  it('publishes the message as JSON with its signature as the last field', () => {
    const published = signChannelMessage(key, message);

    expect(JSON.parse(published)).toEqual({ ...message, sig: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    expect(Object.keys(JSON.parse(published)).at(-1)).toBe('sig');
  });

  it('reads back a message signed with the same key', () => {
    expect(verifyChannelMessage(key, signChannelMessage(key, message))).toEqual(message);
    expect(verifyChannelMessage(key, signChannelMessage(key, {}))).toEqual({});
  });

  it('reads nothing from an unsigned, altered or otherwise signed message', () => {
    const published = signChannelMessage(key, message);

    expect(verifyChannelMessage(key, JSON.stringify(message))).toBeUndefined();
    expect(verifyChannelMessage(key, published.replace('"s-1"', '"s-2"'))).toBeUndefined();
    expect(verifyChannelMessage(new Uint8Array(32).fill(4), published)).toBeUndefined();
    expect(verifyChannelMessage(key, 'not json')).toBeUndefined();
  });

  it('derives one key per channel from the session secret', () => {
    expect(deriveChannelKey('session-end')).toHaveLength(32);
    expect(deriveChannelKey('session-end')).toEqual(deriveChannelKey('session-end'));
    expect(deriveChannelKey('session-end')).not.toEqual(deriveChannelKey('relay'));
  });
});
