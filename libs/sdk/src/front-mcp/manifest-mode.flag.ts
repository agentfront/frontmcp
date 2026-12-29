import { type FrontMcpConfigType } from '../common';

/** Set by `createForManifest()` alone: no config can name a symbol that is not exported. */
const MANIFEST_MODE_FLAG = Symbol('manifestMode');

type FlaggedConfig = { [MANIFEST_MODE_FLAG]?: true };

/** The server boots only to be read: its lazy apps are imported at startup, and it opens no store. */
export function markManifestMode(config: FrontMcpConfigType): void {
  (config as FlaggedConfig)[MANIFEST_MODE_FLAG] = true;
}

export function isManifestMode(metadata: object): boolean {
  return (metadata as FlaggedConfig)[MANIFEST_MODE_FLAG] === true;
}
