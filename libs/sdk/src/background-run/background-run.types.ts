/** What runs in the background: a task's tool call, a job run or a workflow run. */
export type BackgroundRunKind = 'task' | 'job' | 'workflow';

/** Names a run and one hand-over of it, as its record in the store does. */
export interface BackgroundRunAddress {
  version: typeof BACKGROUND_RUN_VERSION;
  kind: BackgroundRunKind;
  runId: string;
  /** The owner in the run's record. */
  owner: string;
  /** The server's `info.name`. */
  server: string;
  scopeId: string;
  /** How often the run was handed over, this time included: a task that waited for input is handed over again. */
  handOver: number;
  /** A run that has not started by then (epoch ms) never does. */
  startBy: number;
}

/** A run handed over to the place it starts in, with its caller sealed for it alone. */
export interface HandedOverRun extends BackgroundRunAddress {
  sealedCaller: string;
}

/** The state a run's record took. */
export interface BackgroundRunChange {
  kind: BackgroundRunKind;
  runId: string;
  /** The owner in the record of a task; none for a job or workflow run. */
  owner?: string;
  state: string;
}

/** Runs what outlives a request where the server itself can't, as a Cloudflare Worker's Durable Objects do. */
export interface BackgroundRunHost {
  /** Throws, naming the setting, when the host can take no run. */
  assertReady(): void;
  /** Resolves once the run is kept where it starts. */
  handOver(run: HandedOverRun): Promise<void>;
  /** Tells the place a run was handed over to that the run's record changed. */
  lookAgain(address: BackgroundRunAddress): Promise<void>;
  /** Hears each state the record of a run takes. */
  changed?(change: BackgroundRunChange): void;
}

/** The form of {@link HandedOverRun}: a run in another form does not start. */
export const BACKGROUND_RUN_VERSION = 1;

/** How long a run that was handed over may wait for its start. */
export const START_WITHIN_MS = 5 * 60_000;

/** How long a run may take, its retries and its waits included; Cloudflare ends an alarm after 15 minutes. */
export const RUN_LIMIT_MS = 14 * 60_000;

/** After its limit a run has this long to clean up and to write its end. */
export const RUN_WIND_DOWN_MS = 30_000;

/** Past this moment after its start, a run that has not ended was ended by the platform. */
export const RUN_ENDS_WITHIN_MS = 15 * 60_000;

/** How long after its last moment a run still counts as running, for clocks that differ. */
export const LOST_RUN_MARGIN_MS = 60_000;

/** The most a sealed caller may take, in characters. */
export const MAX_SEALED_CALLER_LENGTH = 256 * 1024;

/** The moments a run's record keeps of a hand-over. */
export interface HandOverTimes {
  /** Until when (epoch ms) the run may start. */
  startBy?: number;
  /** Set as the run starts: until when (epoch ms) it ends. */
  endsBy?: number;
}

/** Whether a run is past the last moment it could still start, or end, itself. */
export function isPastItsTime({ startBy, endsBy }: HandOverTimes, now = Date.now()): boolean {
  const lastMoment = endsBy ?? startBy;
  return lastMoment !== undefined && now > lastMoment + LOST_RUN_MARGIN_MS;
}
