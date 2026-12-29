import type { ChangeHub, ChangeHubHost } from '../notification/change-hub';

/** Set on a parsed config whose server's streams are open in many places (`createFetchHandler`, `createForGraph`). */
const CHANGE_HUB_HOST = Symbol('changeHubHost');

type ConfigWithHub = { [CHANGE_HUB_HOST]?: ChangeHubHost };

/** Have the config's server tell the streams in other places what changes, over `host`. */
export function setChangeHubHost(config: object, host: ChangeHubHost): void {
  (config as ConfigWithHub)[CHANGE_HUB_HOST] = host;
}

/** What reaches the hub of a scope's server; undefined for a server without one. */
export function changeHubHostOf(metadata: object): ChangeHubHost | undefined {
  return (metadata as ConfigWithHub)[CHANGE_HUB_HOST];
}
