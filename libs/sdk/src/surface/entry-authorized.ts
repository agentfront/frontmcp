import type { AuthoritiesContextBuilder, AuthoritiesEngine, AuthoritiesMetadata } from '@frontmcp/auth';

import type { FrontMcpLogger } from '../common/interfaces/logger.interface';

/**
 * Whether a listing shows an entry its `authorities` protect. A policy that throws leaves out only that entry. Without
 * `input` the rule is asked for a list, which has no arguments (`argumentsPending`). Every list of entries, a plugin's
 * too, asks here, so all of them show a caller the same entries.
 *
 * Exported for FrontMCP's own plugins: its signature can change in a minor release.
 */
export async function isListedByAuthorities(
  engine: AuthoritiesEngine,
  contextBuilder: AuthoritiesContextBuilder,
  authorities: AuthoritiesMetadata,
  authInfo: Record<string, unknown>,
  entryName: string,
  logger?: Pick<FrontMcpLogger, 'warn'>,
  input?: Record<string, unknown>,
): Promise<boolean> {
  try {
    const context = contextBuilder.build(authInfo, input);
    const result = await engine.evaluate(authorities, input ? context : { ...context, argumentsPending: true });
    return result.granted;
  } catch (error) {
    logger?.warn(
      `The authorities of "${entryName}" failed to answer, so it is left out of the list: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

/**
 * Whether an entry's `authorities` refuse this caller whatever a call's arguments are: they do when they refuse it
 * without reading any. An entry whose rule reads them is left out of the lists too, and may still be called.
 */
export async function isRefusedForAnyArguments(
  engine: AuthoritiesEngine,
  contextBuilder: AuthoritiesContextBuilder,
  authorities: AuthoritiesMetadata,
  authInfo: Record<string, unknown>,
  entryName: string,
  logger?: Pick<FrontMcpLogger, 'warn'>,
): Promise<boolean> {
  let readsArguments = false;
  const noteRead = <T>(answer: T) => {
    return () => {
      readsArguments = true;
      return answer;
    };
  };
  const unknownArguments = new Proxy<Record<string, unknown>>(
    {},
    {
      get: noteRead(undefined),
      has: noteRead(false),
      ownKeys: noteRead([]),
      getOwnPropertyDescriptor: noteRead(undefined),
    },
  );
  const isListed = await isListedByAuthorities(
    engine,
    contextBuilder,
    authorities,
    authInfo,
    entryName,
    logger,
    unknownArguments,
  );
  return !isListed && !readsArguments;
}
