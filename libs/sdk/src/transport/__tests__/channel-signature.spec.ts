import { base64urlEncode, hmacSha256 } from '@frontmcp/utils';

import { deriveChannelKey, signChannelMessage, SignedChannelReader } from '../channel-signature';

describe('channel message signatures', () => {
  const key = new Uint8Array(32).fill(3);
  const message = { kind: 'end-session', requestId: 'r-1', sessionId: 's-1', instanceId: 'i-1' };
  let reader: SignedChannelReader;

  beforeEach(() => {
    reader = new SignedChannelReader('desk');
  });

  afterEach(() => jest.useRealTimers());

  it('publishes the message as JSON with where and when it was sent, and its signature as the last field', () => {
    const published = signChannelMessage(key, 'desk', message);

    expect(JSON.parse(published)).toEqual({
      ...message,
      sent: { to: 'desk', at: expect.any(Number), id: expect.any(String) },
      sig: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    expect(Object.keys(JSON.parse(published)).at(-1)).toBe('sig');
  });

  it('reads back a message signed with the same key', () => {
    expect(reader.accept(key, signChannelMessage(key, 'desk', message))).toEqual(message);
    expect(reader.accept(key, signChannelMessage(key, 'desk', {}))).toEqual({});
  });

  it('reads nothing from an unsigned, altered or otherwise signed message', () => {
    const published = signChannelMessage(key, 'desk', message);

    expect(reader.accept(key, JSON.stringify(message))).toBeUndefined();
    expect(reader.accept(key, published.replace('"s-1"', '"s-2"'))).toBeUndefined();
    expect(reader.accept(new Uint8Array(32).fill(4), published)).toBeUndefined();
    expect(reader.accept(key, 'not json')).toBeUndefined();
  });

  it('reads each message once, and two equal messages both', () => {
    const published = signChannelMessage(key, 'desk', message);

    expect([reader.accept(key, published), reader.accept(key, published)]).toEqual([message, undefined]);
    expect(reader.accept(key, signChannelMessage(key, 'desk', message))).toEqual(message);
  });

  it('reads only messages sent to its channel', () => {
    expect(reader.accept(key, signChannelMessage(key, 'shop', message))).toBeUndefined();
  });

  it('reads a message while the clocks of sender and reader are at most a minute apart', () => {
    jest.useFakeTimers({ now: 1_000_000 });
    const sentNow = () => signChannelMessage(key, 'desk', message);
    const [late, tooLate] = [sentNow(), sentNow()];
    jest.setSystemTime(1_060_000);
    expect(reader.accept(key, late)).toEqual(message);
    jest.setSystemTime(1_060_001);
    expect(reader.accept(key, tooLate)).toBeUndefined();

    const early = sentNow();
    jest.setSystemTime(1_000_001);
    expect(reader.accept(key, early)).toEqual(message);
  });

  it('says why it drops a message another instance signed, once a minute at most', () => {
    jest.useFakeTimers({ now: 1_000_000 });
    const warn = jest.fn();
    const logged = new SignedChannelReader('desk', { warn });
    const first = signChannelMessage(key, 'desk', message);
    jest.setSystemTime(1_300_000);
    const last = signChannelMessage(key, 'desk', message);
    const body = JSON.stringify(message);
    const unstamped = `${body.slice(0, -1)},"sig":"${base64urlEncode(hmacSha256(key, new TextEncoder().encode(body)))}"}`;

    jest.setSystemTime(1_075_000);
    expect([first, last, unstamped].map((raw) => logged.accept(key, raw))).toEqual([undefined, undefined, undefined]);
    jest.setSystemTime(1_135_000);
    logged.accept(key, last);
    jest.setSystemTime(1_195_000);
    logged.accept(key, unstamped);

    expect(warn.mock.calls).toEqual([
      [expect.stringContaining('is 75 s behind the clock here')],
      [expect.stringContaining('is 165 s ahead of the clock here')],
      [expect.stringContaining('does not say when it was sent')],
    ]);
  });

  it('reads a message from a clock a minute ahead once', () => {
    jest.useFakeTimers({ now: 1_060_000 });
    const published = signChannelMessage(key, 'desk', message);

    jest.setSystemTime(1_000_000);
    expect(reader.accept(key, published)).toEqual(message);
    jest.setSystemTime(1_120_000);
    expect(reader.accept(key, published)).toBeUndefined();
  });

  it('forgets the messages it read once they are too old to be read again', () => {
    jest.useFakeTimers({ now: 1_000_000 });
    const first = signChannelMessage(key, 'desk', message);
    reader.accept(key, first);
    jest.setSystemTime(1_120_001);
    reader.accept(key, signChannelMessage(key, 'desk', message));

    expect((reader as unknown as { read: Map<string, number> }).read.size).toBe(1);
    expect(reader.accept(key, first)).toBeUndefined();
  });

  it('derives one key per channel from the session secret', () => {
    expect(deriveChannelKey('session-end')).toHaveLength(32);
    expect(deriveChannelKey('session-end')).toEqual(deriveChannelKey('session-end'));
    expect(deriveChannelKey('session-end')).not.toEqual(deriveChannelKey('relay'));
  });
});
