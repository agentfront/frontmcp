import { InvalidInputError } from '../../errors';
import type { EventSubscriptionRecord } from './event-subscription.store';

/** The longest callback URL of a subscription, in characters. */
export const MAX_CALLBACK_URL_LENGTH = 2048;
/** The most bytes the arguments of a subscription take as JSON. */
export const MAX_SUBSCRIPTION_ARGUMENTS_BYTES = 16_384;

const textEncoder = new TextEncoder();

/** The bytes of a value as JSON. */
export function jsonBytesOf(value: unknown): number {
  return textEncoder.encode(JSON.stringify(value) ?? '').byteLength;
}

/** Refuse a subscription, a poll or a stream whose cursor, arguments or callback URL is longer than the server keeps. */
export function assertSubscriptionSize(
  asked: { cursor?: string | null; arguments?: Record<string, unknown>; delivery?: { url: string } },
  { maxCursorLength }: { maxCursorLength: number },
): void {
  if ((asked.cursor?.length ?? 0) > maxCursorLength) {
    throw new InvalidInputError(`Invalid cursor: it is longer than ${maxCursorLength} characters`);
  }
  if (jsonBytesOf(asked.arguments) > MAX_SUBSCRIPTION_ARGUMENTS_BYTES) {
    throw new InvalidInputError(
      `Invalid subscription arguments: they take more than ${MAX_SUBSCRIPTION_ARGUMENTS_BYTES} bytes`,
    );
  }
  if ((asked.delivery?.url.length ?? 0) > MAX_CALLBACK_URL_LENGTH) {
    throw new InvalidInputError(`Invalid delivery.url: it is longer than ${MAX_CALLBACK_URL_LENGTH} characters`);
  }
}

/** The bytes a stored subscription takes for what its caller chose: the callback URL, the arguments and the cursor. */
export function callerBytesOf(record: EventSubscriptionRecord): number {
  const { delivery, arguments: parsed, argumentsKey, requested } = record;
  return jsonBytesOf([delivery.url, parsed, argumentsKey, requested?.cursor]);
}
