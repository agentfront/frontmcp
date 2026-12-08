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

/** A parse authorities decided on, with the input it was made from and that input's arguments as they were then. */
export interface AuthorizedParse {
  input: unknown;
  sentArguments: string | undefined;
  parsed: SettledParse;
}

export function authorizedParseOf(input: unknown, parsed: SettledParse): AuthorizedParse {
  return { input, sentArguments: argumentsSnapshot(input), parsed };
}

/**
 * Whether `input` still holds what `authorized` was parsed from: the same input, with arguments equal by value, so a
 * hook that replaced the input, assigned its `arguments` or edited them in place gets a new parse and decision.
 */
export function isStillAuthorized(
  authorized: AuthorizedParse | undefined,
  input: unknown,
): authorized is AuthorizedParse {
  return (
    authorized !== undefined &&
    authorized.input === input &&
    authorized.sentArguments !== undefined &&
    authorized.sentArguments === argumentsSnapshot(input)
  );
}

function argumentsSnapshot(input: unknown): string | undefined {
  try {
    return JSON.stringify((input as { arguments?: unknown } | undefined)?.arguments) ?? '';
  } catch {
    return undefined;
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
