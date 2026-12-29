import type { ScopeEntry } from '../common/entries/scope.entry';
import { ownRequest } from '../context/request-owner';
import type { ClockOfBuild, ServerClock } from './server-clock';

/** Set by the entry points that take a `clock` alone: no config can name a symbol that is not exported. */
const SERVER_CLOCK = Symbol('serverClock');

type ConfigWithClock = { [SERVER_CLOCK]?: ClockOfBuild };

/** The server about to be built from `config` does the work that no request starts when `clock` ticks. */
export function setServerClock(config: object, clock: ServerClock): void {
  (config as ConfigWithClock)[SERVER_CLOCK] = clock.forBuild();
}

/** The clock of a config's server; undefined for one without. */
export function serverClockOf(config: object): ClockOfBuild | undefined {
  return (config as ConfigWithClock)[SERVER_CLOCK];
}

/** Have the server's clock, where it has one, do `run` at every tick for the scope: as its own work, for no caller. */
export function doAtEveryTick(scope: ScopeEntry, label: string, run: () => Promise<void>): void {
  const clock = serverClockOf(scope.metadata);
  if (!clock) return;
  const stop = clock.add({ label, run: ({ platformEnv }) => ownRequest(scope, { platformEnv }).run(run) });
  scope.onDispose(async () => stop());
}
