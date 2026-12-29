import { randomUUID, type StorageConfig } from '@frontmcp/utils';

import type { ClockOfBuild, ClockTick } from '../clock/server-clock';
import { serverClockOf } from '../clock/server-clock.flag';
import {
  FrontMcpLogger,
  type DutyCron,
  type DutyInterface,
  type DutyKeyedScope,
  type DutyPreference,
  type DutyRunContext,
  type DutyScope,
  type HealthProbeResult,
  type OnBootstrap,
  type OnReady,
  type OnShutdown,
  type ResolvedDutyMetadata,
} from '../common';
import { FrontMcpContext } from '../context/frontmcp-context';
import { FrontMcpContextStorage } from '../context/frontmcp-context-storage';
import {
  ClusterScopeNeedsRedisError,
  DutyLeaseKeyError,
  DutyNameConflictError,
  InvalidDutyCronError,
} from '../errors/duty.errors';
import { MissingPackageError } from '../errors/sdk.errors';
import { FrontMcpConfig } from '../front-mcp/front-mcp.tokens';
import type { BackgroundLifecycle } from '../provider/provider.lifecycle';
import type ProviderRegistry from '../provider/provider.registry';
import { withWorkSpan } from '../work/work-spans';
import { runDutyIfDue } from './clocked-duty';
import { loadCronSchedule, type CronSchedule } from './cron-schedule';
import { DutyRunner } from './duty.runner';
import { LazyLeaseStore } from './lazy-lease-store';
import {
  isLongLivedProcess,
  keyedLeaseKey,
  LeaseClaims,
  leaseKey,
  leaseStorageConfig,
  nameKey,
  registerReadinessProbe,
  startsBackgroundWork,
} from './lease-store';

type DutyInstance = DutyInterface & Partial<OnBootstrap & OnReady & OnShutdown>;

interface StartedDuty {
  stop(): Promise<void>;
}

type Lifecycles = WeakMap<object, DutyLifecycle>;

const lifecycles: Lifecycles = new WeakMap();
const lifecyclesOnClock = new WeakMap<ClockOfBuild, Lifecycles>();
const claims = new LeaseClaims();

/** One duty object starts once in a process, and once in each build of the server where a clock starts it. */
function lifecyclesOf(providers: ProviderRegistry): Lifecycles {
  const clock = providers.providesGlobal(FrontMcpConfig) ? serverClockOf(providers.get(FrontMcpConfig)) : undefined;
  if (!clock) return lifecycles;
  const ofBuild: Lifecycles = lifecyclesOnClock.get(clock) ?? new WeakMap();
  lifecyclesOnClock.set(clock, ofBuild);
  return ofBuild;
}

/** The lifecycle the provider registry runs for a `@Duty` instance: its own hooks, plus starting and stopping it. */
export function dutyLifecycleOf(
  duty: object,
  metadata: ResolvedDutyMetadata,
  providers: ProviderRegistry,
): DutyLifecycle {
  const known = lifecyclesOf(providers);
  let lifecycle = known.get(duty);
  if (!lifecycle) {
    lifecycle = new DutyLifecycle(duty as DutyInstance, metadata, providers);
    known.set(duty, lifecycle);
  }
  return lifecycle;
}

/** Start the duties built in `providers` as a server does once it serves: each one's own `onReady()`, then its runs. */
export async function startDuties(providers: ProviderRegistry): Promise<void> {
  const known = lifecyclesOf(providers);
  for (const instance of providers.getAllSingletons().values()) {
    if (typeof instance === 'object' && instance !== null) await known.get(instance)?.onReady();
  }
}

/** Where the leases of duties live (see `leaseStorageConfig`); a lease the app names is one of the machine's. */
export function dutyStorageConfig(redis: unknown, scope: DutyScope = 'machine'): StorageConfig {
  return leaseStorageConfig(redis, 'duty', typeof scope === 'string' ? scope : 'machine');
}

/** The longest key `scope: { key }` takes, once trimmed, as its metadata check bounds a literal one. */
const MAX_DUTY_LEASE_KEY_LENGTH = 1_024;

/** The key the app names a duty's lease with: the string, or what the function answers, trimmed and bounded alike. */
async function appLeaseKey(name: string, scope: DutyKeyedScope): Promise<string> {
  let key: unknown;
  try {
    key = typeof scope.key === 'function' ? await scope.key() : scope.key;
  } catch (error) {
    throw new DutyLeaseKeyError(name, `failed (${error instanceof Error ? error.message : String(error)})`);
  }
  const trimmed = typeof key === 'string' ? key.trim() : '';
  if (trimmed === '') throw new DutyLeaseKeyError(name, 'answered no string');
  if (trimmed.length > MAX_DUTY_LEASE_KEY_LENGTH) {
    throw new DutyLeaseKeyError(name, `answered a key longer than ${MAX_DUTY_LEASE_KEY_LENGTH} characters`);
  }
  return trimmed;
}

/** Whether this process prefers to run the duty; undefined when the duty states no preference. */
async function preferenceOf(prefer: DutyPreference | undefined): Promise<boolean | undefined> {
  if (prefer === undefined) return undefined;
  return (typeof prefer === 'function' ? await prefer() : prefer) === true;
}

/** Run `work` as the server's own, which names no caller, with the platform's bindings where shared work reads them. */
async function runWithBindings(platformEnv: unknown, work: () => Promise<void>): Promise<void> {
  const context = new FrontMcpContext({
    sessionId: `anon:${randomUUID()}`,
    scopeId: '',
    platformEnv,
    bindingsOnly: true,
  });
  await new FrontMcpContextStorage().runWithContext(context, work);
}

/** What `/readyz` shows for a duty: whether this process holds its lease, unhealthy while its store cannot be opened. */
export function dutyHealth(holdsLease: boolean, leaseStoreFailure?: string): HealthProbeResult {
  const details = { holdsLease };
  if (leaseStoreFailure === undefined) return { status: 'healthy', details };
  return { status: 'unhealthy', details, error: `the lease store cannot be opened: ${leaseStoreFailure}` };
}

export class DutyLifecycle implements OnBootstrap, OnReady, OnShutdown, BackgroundLifecycle {
  private started?: Promise<StartedDuty | undefined>;
  /** Whether `stopBackground()` stopped the runs, so `resumeBackground()` starts them again. */
  private resumable = false;
  /** Whether `onShutdown()` was called, after which `resumeBackground()` starts nothing. */
  private shutDown = false;
  /** The last stop or start again, which the next one waits for. */
  private lastTurn: Promise<void> = Promise.resolve();
  private claimedKey?: string;
  private cron?: Promise<CronSchedule>;

  constructor(
    private readonly duty: DutyInstance,
    private readonly metadata: ResolvedDutyMetadata,
    private readonly providers: ProviderRegistry,
  ) {}

  async onBootstrap(): Promise<void> {
    await this.refuseWhatCannotRun();
    await this.duty.onBootstrap?.();
  }

  async onReady(): Promise<void> {
    await this.duty.onReady?.();
    this.started ??= this.startRunner();
    await this.started;
  }

  /** Stop the runs and release the lease and claim, without the duty's own hooks. */
  async stopBackground(): Promise<void> {
    await this.inTurn(async () => {
      if (this.started) this.resumable = true;
      await this.stopRunner();
    });
  }

  /** Start again the runs `stopBackground()` stopped, once that stop ended. */
  async resumeBackground(): Promise<void> {
    await this.inTurn(async () => {
      if (!this.resumable || this.shutDown) return;
      this.resumable = false;
      this.started = this.startRunner();
      await this.started;
    });
  }

  async onShutdown(): Promise<void> {
    this.shutDown = true;
    await this.inTurn(() => this.stopRunner());
    await this.duty.onShutdown?.();
  }

  /** Run `step` once the stop or start before it ended, so a run never starts while the last one is still ending. */
  private inTurn(step: () => Promise<void>): Promise<void> {
    const turn = this.lastTurn.then(step);
    this.lastTurn = turn.catch(() => undefined);
    return turn;
  }

  /** Stop what the last start started, once, and give back the claim. */
  private async stopRunner(): Promise<void> {
    const starting = this.started;
    this.started = undefined;
    const started = await starting?.catch(() => undefined);
    await started?.stop();
    this.releaseClaim();
  }

  /**
   * Fail the startup for what no process could run: a cron expression that can't be read, and a cluster duty where
   * duties start without a Redis to keep its lease in.
   */
  private async refuseWhatCannotRun(): Promise<void> {
    const { name, cron, scope } = this.metadata;
    if (cron) await this.cronSchedule(cron);
    if (scope !== 'cluster' || !isLongLivedProcess()) return;
    const config = this.providers.get(FrontMcpConfig);
    if (startsBackgroundWork(config) && dutyStorageConfig(config.redis, scope).type !== 'redis') {
      throw new ClusterScopeNeedsRedisError(`Duty "${name}"`);
    }
  }

  /** The duty's cron, read once. */
  private cronSchedule(cron: DutyCron): Promise<CronSchedule> {
    this.cron ??= loadCronSchedule(cron).catch((error: Error) => {
      if (error instanceof MissingPackageError) throw error;
      throw new InvalidDutyCronError(this.metadata.name, cron.expression, error.message);
    });
    return this.cron;
  }

  /**
   * Contend for the duty's lease and run it while this process holds it. Its health check is in place before the lease
   * store is first opened, which each lease check tries until it opens.
   */
  private async startRunner(): Promise<StartedDuty | undefined> {
    const { metadata } = this;
    const { name, leaseMs, scope } = metadata;
    const logger = this.providers.get(FrontMcpLogger);
    const config = this.providers.get(FrontMcpConfig);
    const serverName = config.info?.name ?? 'frontmcp';
    const clock = serverClockOf(config);
    if (clock) return this.startOnClock(clock, serverName);
    if (!isLongLivedProcess()) {
      logger.warn(
        `Duty "${name}" does not run in a serverless or edge deployment: it needs a long-lived process, or ` +
          'deployments[].clock on a Cloudflare Worker',
      );
      return undefined;
    }
    const key =
      typeof scope === 'string'
        ? leaseKey(name, scope, serverName)
        : keyedLeaseKey(name, await appLeaseKey(name, scope), serverName);
    const prefer = await preferenceOf(metadata.prefer);
    this.claim(serverName);
    const storage = new LazyLeaseStore(dutyStorageConfig(config.redis, scope));
    // Each run is a work span, so a stall while it runs names the duty
    const run = (context: DutyRunContext) => withWorkSpan('duty', name, () => this.duty.run(context));
    const common = { name, key, leaseMs, storage, logger, run, ...(prefer === undefined ? {} : { prefer }) };
    const runner = new DutyRunner(
      metadata.cron
        ? { ...common, cron: await this.cronSchedule(metadata.cron) }
        : { ...common, everyMs: metadata.everyMs },
    );
    const removeHealthProbe = registerReadinessProbe(this.providers, {
      name: `duty:${name}`,
      check: async () => dutyHealth(runner.holdsLease, storage.openFailure),
    });
    await runner.start();
    const stop = async () => {
      await runner.stop();
      await storage.disconnect();
      removeHealthProbe();
    };
    return { stop };
  }

  /**
   * Have the clock run the duty at its ticks. All isolates of a Worker are one place, so a lease has the duty's name, or
   * the key the app gives it, whatever the scope says.
   */
  private async startOnClock(clock: ClockOfBuild, serverName: string): Promise<StartedDuty> {
    const { name, leaseMs, scope, cron, everyMs } = this.metadata;
    const key =
      typeof scope === 'string'
        ? nameKey(name, serverName)
        : keyedLeaseKey(name, await appLeaseKey(name, scope), serverName);
    this.claim(serverName);
    const common = { label: `Duty "${name}"`, key: `duty:${key}`, leaseMs, logger: this.providers.get(FrontMcpLogger) };
    const schedule = cron ? { cron: await this.cronSchedule(cron) } : { everyMs };
    const stopping = new AbortController();
    const turns = new Set<Promise<void>>();
    const run = async ({ platformEnv, storage }: ClockTick) => {
      const runDuty = (context: DutyRunContext) => withWorkSpan('duty', name, () => this.duty.run(context));
      const options = { ...common, ...schedule, stopped: stopping.signal, run: runDuty };
      const turn = runWithBindings(platformEnv, () => runDutyIfDue(options, storage));
      turns.add(turn);
      await turn.finally(() => turns.delete(turn));
    };
    const stopTicks = clock.add({ label: common.label, run });
    const stop = async () => {
      stopTicks();
      stopping.abort();
      await Promise.allSettled([...turns]);
    };
    return { stop };
  }

  /** Take the duty's name in its server for its class: another class with it fails to start, whatever its scope. */
  private claim(serverName: string): void {
    const key = nameKey(this.metadata.name, serverName);
    const type = this.duty.constructor;
    const otherClass = claims.claim(key, type);
    if (otherClass !== undefined) {
      throw new DutyNameConflictError(this.metadata.name, serverName, otherClass, type.name);
    }
    this.claimedKey = key;
  }

  private releaseClaim(): void {
    const key = this.claimedKey;
    this.claimedKey = undefined;
    if (key !== undefined) claims.release(key);
  }
}
