/** The arguments as the input schema parses them, for authorities rules; as sent when they do not parse. */
export async function argumentsAsParsed(
  parse: () => unknown,
  sent: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  try {
    const parsed = await parse();
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : sent;
  } catch {
    return sent;
  }
}

/** A parse of an entry's arguments: what it gave, or what it threw. */
export type SettledParse = { value: unknown } | { error: unknown };

export async function settledParse(parse: () => Promise<unknown>): Promise<SettledParse> {
  try {
    return { value: await parse() };
  } catch (error) {
    return { error };
  }
}

/** The arguments authorities decide on: the parsed ones, or the sent ones when they did not parse to an object. */
export function argumentsOf(input: unknown, parsed: SettledParse): Record<string, unknown> {
  if ('value' in parsed && typeof parsed.value === 'object' && parsed.value !== null) {
    return parsed.value as Record<string, unknown>;
  }
  const sent = (input as Record<string, unknown> | undefined)?.['arguments'] ?? input ?? {};
  return sent as Record<string, unknown>;
}
