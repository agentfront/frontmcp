import type { AuthoritiesContextBuilder, AuthoritiesEngine, AuthoritiesMetadata } from '@frontmcp/auth';

import type { FrontMcpLogger } from '../common/interfaces/logger.interface';

/** Whether a listing shows an entry its `authorities` protect. A policy that throws leaves out only that entry. */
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
    const result = await engine.evaluate(authorities, contextBuilder.build(authInfo, input));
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
  const { value: unknownArguments, wasRead } = unknownObject();
  const isListed = await isListedByAuthorities(
    engine,
    contextBuilder,
    authorities,
    authInfo,
    entryName,
    logger,
    unknownArguments,
  );
  return !isListed && !wasRead();
}

/** An empty object that stands in for a value nobody has yet, and tells whether a rule read it. */
export function unknownObject(): { value: Record<string, unknown>; wasRead: () => boolean } {
  let isRead = false;
  const noteRead =
    <Answer>(answer: Answer) =>
    () => {
      isRead = true;
      return answer;
    };
  const value = new Proxy<Record<string, unknown>>(
    {},
    {
      get: noteRead(undefined),
      has: noteRead(false),
      ownKeys: noteRead([]),
      getOwnPropertyDescriptor: noteRead(undefined),
    },
  );
  return { value, wasRead: () => isRead };
}
