/** The arguments as the input schema parses them, for authorities rules; as sent when they do not parse. */
export function argumentsAsParsed(parse: () => unknown, sent: Record<string, unknown>): Record<string, unknown> {
  try {
    const parsed = parse();
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : sent;
  } catch {
    return sent;
  }
}

/** What `entry`'s input schema gave for a call's arguments, with the input it was read from and its arguments then. */
export interface SettledArguments {
  entry: object;
  input: unknown;
  sentArguments: string | undefined;
  parsed: unknown;
}

export function settledArgumentsOf(entry: object, input: unknown, parsed: unknown): SettledArguments {
  return { entry, input, sentArguments: argumentsSnapshot(input), parsed };
}

/** Whether `settled` is for `entry` and what `input` holds now, so no hook changed the entry, the input or its arguments. */
export function isStillSettled(
  settled: SettledArguments | undefined,
  entry: object,
  input: unknown,
): settled is SettledArguments {
  return (
    settled !== undefined &&
    settled.entry === entry &&
    settled.input === input &&
    settled.sentArguments !== undefined &&
    settled.sentArguments === argumentsSnapshot(input)
  );
}

function argumentsSnapshot(input: unknown): string | undefined {
  const taggingBigints = (_key: string, value: unknown) => (typeof value === 'bigint' ? `${value}n` : value);
  try {
    return JSON.stringify((input as { arguments?: unknown } | undefined)?.arguments, taggingBigints) ?? '';
  } catch {
    return undefined;
  }
}
