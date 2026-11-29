/** The arguments as the input schema parses them, for authorities rules; as sent when they do not parse. */
export function argumentsAsParsed(parse: () => unknown, sent: Record<string, unknown>): Record<string, unknown> {
  try {
    const parsed = parse();
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : sent;
  } catch {
    return sent;
  }
}
