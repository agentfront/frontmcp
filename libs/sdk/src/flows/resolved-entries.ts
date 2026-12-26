/** What a run's lookup key resolved to at its start, also to none: its hooks were chosen for that. */
export class ResolvedEntries<Entry> {
  private readonly byInput = new WeakMap<object, { key: string; entry: Entry | undefined }>();

  /** Keep what this run's raw input and lookup key resolve to. */
  remember(rawInput: unknown, key: string, entry: Entry | undefined): void {
    if (typeof rawInput === 'object' && rawInput !== null) this.byInput.set(rawInput, { key, entry });
  }

  /**
   * The entry this run started with, or none where there was none: one registered since is for the next run, as the
   * hooks it brings missed the stages before. For another key, which a hook gave the run, what `lookUp` finds.
   */
  find<Found>(rawInput: unknown, key: string, lookUp: () => Found): Entry | Found | undefined {
    const resolved = typeof rawInput === 'object' && rawInput !== null ? this.byInput.get(rawInput) : undefined;
    return resolved?.key === key ? resolved.entry : lookUp();
  }
}
