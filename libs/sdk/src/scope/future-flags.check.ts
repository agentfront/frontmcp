/** The 2.0 breaking-changes catalog, which each removed `future` flag's warning links into. */
const BREAKING_CHANGES_V2 = 'https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md';

/** The 1.15 `future` flags 2.0 made the behaviour, each with the anchor (`#...`) of its entry. */
export const REMOVED_FUTURE_FLAGS: Readonly<Record<string, string>> = {
  reservedClaims: '#bc2-007-frontmcp-alone-sets-the-claims-that-tell-a-person-from-a-machine',
  finalizeHookAnswers: '#bc2-011-a-hooks-answer-to-a-tool-call-is-the-tools-output',
  uniqueFlowNames: '#bc2-012-a-flow-name-another-class-registered-is-refused',
  finalizeAfterStream: '#bc2-013-a-streamed-2026-07-28-request-closes-once-its-stream-ends',
  strictAvailableWhen: '#bc2-014-an-availablewhen-value-frontmcp-never-reports-fails-startup',
  uniqueEntryNames: '#bc2-015-two-available-entries-of-one-app-under-one-name-fail-startup',
  strictThrottleStorage: '#bc2-016-a-throttlestorage-with-keys-it-does-not-read-stops-startup',
};

/** The `future` flags 2.0 still reads. */
const KNOWN_FUTURE_FLAGS = new Set(['builtInHost']);

/** `future` objects already checked: one server's config is shared by all its scopes. */
const checked = new WeakSet<object>();

/**
 * Warn once for each key under `@FrontMcp({ future })` that 2.0 does not read, instead of failing validation. A 1.15
 * flag whose behaviour 2.0 made the default is named with its `BREAKING_CHANGES.v2.md` entry; any other key (a typo)
 * is named with the flags 2.0 reads.
 */
export function warnIfUnknownFutureFlags(options: { logger: { warn(message: string): void }; future?: object }): void {
  const { logger, future } = options;
  if (!future || typeof future !== 'object' || checked.has(future)) return;
  checked.add(future);
  for (const key of Object.keys(future)) {
    if (KNOWN_FUTURE_FLAGS.has(key)) continue;
    const anchor = Object.prototype.hasOwnProperty.call(REMOVED_FUTURE_FLAGS, key)
      ? REMOVED_FUTURE_FLAGS[key]
      : undefined;
    logger.warn(
      anchor
        ? `future.${key} is no longer an option: its behaviour is the default in 2.0, so the setting is ignored. ` +
            `Remove it from @FrontMcp. See ${BREAKING_CHANGES_V2}${anchor}`
        : `future.${key} is not a FrontMCP option and is ignored. The future flags are ` +
            `${[...KNOWN_FUTURE_FLAGS].join(', ')}; the 1.15 flags 2.0 made the default are listed in ${BREAKING_CHANGES_V2}`,
    );
  }
}
