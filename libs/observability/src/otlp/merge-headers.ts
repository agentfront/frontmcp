/** One object of all these headers: of names that differ only in case, which `fetch` would join, the last one counts. */
export function mergeHeaders(...sources: Array<Record<string, string>>): Record<string, string> {
  const merged = new Map<string, [name: string, value: string]>();
  for (const [name, value] of sources.flatMap((headers) => Object.entries(headers))) {
    merged.set(name.toLowerCase(), [name, value]);
  }
  return Object.fromEntries(merged.values());
}
