import { type BackgroundRunHost } from '../background-run/background-run.types';

/** Set on a parsed config whose server hands its background runs over (`createFetchHandler`, `createForGraph`). */
const BACKGROUND_RUN_HOST = '__backgroundRunHost';

/** Hand the background runs of the config's server over to `host`. */
export function setBackgroundRunHost(config: object, host: BackgroundRunHost): void {
  (config as Record<string, unknown>)[BACKGROUND_RUN_HOST] = host;
}

/** Where a scope's server hands its background runs over; undefined when it runs them itself. */
export function backgroundRunHostOf(metadata: object): BackgroundRunHost | undefined {
  return (metadata as Record<string, unknown>)[BACKGROUND_RUN_HOST] as BackgroundRunHost | undefined;
}
