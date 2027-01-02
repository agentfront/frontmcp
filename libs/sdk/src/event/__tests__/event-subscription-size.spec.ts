import {
  assertSubscriptionSize,
  callerBytesOf,
  MAX_CALLBACK_URL_LENGTH,
  MAX_SUBSCRIPTION_ARGUMENTS_BYTES,
} from '../subscription/event-subscription-size';
import type { EventSubscriptionRecord } from '../subscription/event-subscription.store';

const settings = { maxCursorLength: 10 };
const argumentsOf = (bytes: number) => ({ note: 'n'.repeat(bytes - '{"note":""}'.length) });

describe('assertSubscriptionSize', () => {
  it('takes a request up to each maximum', () => {
    const delivery = { url: 'u'.repeat(MAX_CALLBACK_URL_LENGTH) };
    const longest = { cursor: 'c'.repeat(10), arguments: argumentsOf(MAX_SUBSCRIPTION_ARGUMENTS_BYTES), delivery };
    expect(() => assertSubscriptionSize(longest, settings)).not.toThrow();
    expect(() => assertSubscriptionSize({ cursor: null }, settings)).not.toThrow();
    expect(() => assertSubscriptionSize({}, settings)).not.toThrow();
  });

  it('refuses a request past one of them, and names it', () => {
    expect(() => assertSubscriptionSize({ cursor: 'c'.repeat(11) }, settings)).toThrow(/longer than 10 characters/);
    const args = argumentsOf(MAX_SUBSCRIPTION_ARGUMENTS_BYTES + 1);
    expect(() => assertSubscriptionSize({ arguments: args }, settings)).toThrow(/more than 16384 bytes/);
    const delivery = { url: 'u'.repeat(MAX_CALLBACK_URL_LENGTH + 1) };
    expect(() => assertSubscriptionSize({ delivery }, settings)).toThrow(/delivery\.url/);
  });
});

describe('callerBytesOf', () => {
  it('counts the callback URL, the arguments and the cursor, in bytes', () => {
    const record = { delivery: { url: 'u' }, arguments: {}, argumentsKey: '{}', requested: { cursor: null } };
    const bytes = callerBytesOf(record as unknown as EventSubscriptionRecord);
    const longer = { ...record, requested: { cursor: 'é' } };
    // "é" in quotes takes four bytes, as null does
    expect(callerBytesOf(longer as unknown as EventSubscriptionRecord)).toBe(bytes);
    expect(callerBytesOf({ ...record, subscriber: { sub: 'ada' } } as unknown as EventSubscriptionRecord)).toBe(bytes);
  });
});
