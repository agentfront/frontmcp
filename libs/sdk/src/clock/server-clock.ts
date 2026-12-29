/**
 * The clock of a server on a platform where nothing runs between requests. The platform calls the host at an interval
 * (a Cloudflare Cron Trigger), the host calls {@link ServerClock.tick}, and each part of the server does what is due.
 * What is due is read from the store and this server's own time, never from the platform's call: a call too many, or
 * one that somebody else made, finds nothing to do.
 */
import {
  createStorage,
  DEFAULT_D1_BINDING,
  DEFAULT_DURABLE_OBJECT_STORE_BINDING,
  workerBinding,
  type RootStorage,
} from '@frontmcp/utils';

import type { FrontMcpLogger, HealthProbeResult, ScopeEntry } from '../common';
import {
  sharedStorageOf,
  sharedStoreSchema,
  type CloudflareStoreOptions,
} from '../common/metadata/shared-store.metadata';
import { describeThrown } from '../duty/describe-thrown';
import { nameKey } from '../duty/lease-store';
import { ClockStoreError, ClockTickError } from '../errors/clock.errors';
import { isCloudflareStorage, type CloudflareStorageType } from '../storage/cloudflare-storage';

export interface ServerClockOptions {
  /** Where the isolates of the Worker keep which work was taken, so that two calls never do it twice. */
  store: CloudflareStoreOptions & { type: CloudflareStorageType };
}

/** What the clock hands to the work of one tick. */
export interface ClockTick {
  /** The platform's bindings of the call that started the tick (a Worker's `env`). */
  platformEnv: unknown;
  /** The clock's store, for the leases of work that one isolate may do at a time. */
  storage: RootStorage;
}

/** A part of the server that has work without a request. */
export interface ClockWork {
  /** What it is, as logs name it. */
  label: string;
  /** Does what is due by now. */
  run(tick: ClockTick): Promise<void>;
}

const KEY_PREFIX = 'frontmcp:clock:';

/**
 * The clock as one build of the server has it, with work of its own: an isolate may build the server again after a
 * failure, or twice side by side. The ticks do the work of a build from when its server serves.
 */
export class ClockOfBuild {
  private works = new Set<ClockWork>();

  constructor(
    private readonly served: Set<ClockWork>,
    private readonly onServing: (scopes: readonly ScopeEntry[]) => void,
  ) {}

  /** Have `work` done at every tick from now on; returns the function that ends it. */
  add(work: ClockWork): () => void {
    this.works.add(work);
    return () => void this.works.delete(work);
  }

  /** The server of this build serves from now on. */
  startServing(scopes: readonly ScopeEntry[]): void {
    if (this.works === this.served) return;
    for (const work of this.works) this.served.add(work);
    this.works = this.served;
    this.onServing(scopes);
  }
}

export class ServerClock {
  /** Builds the server before a tick, set where the first request would build it otherwise. */
  buildServer?: () => Promise<unknown>;
  private readonly storeOptions: ServerClockOptions['store'];
  /** The work of the servers that serve. */
  private readonly works = new Set<ClockWork>();
  private opening?: Promise<RootStorage>;
  private logger?: FrontMcpLogger;
  private lastTickKey = 'last-tick';

  /** Checks the store's options; its binding is looked up once the platform handed the bindings over. */
  constructor({ store }: ServerClockOptions) {
    const checked = sharedStoreSchema('clock.store').safeParse(store);
    if (!checked.success) throw new ClockStoreError(checked.error.issues[0].message);
    if (!isCloudflareStorage(store.type)) {
      throw new ClockStoreError("clock.store.type must be 'cloudflare-d1' or 'cloudflare-durable-object'");
    }
    this.storeOptions = store;
  }

  /** The clock for a build of the server that is about to start; fails without the store's binding. */
  forBuild(): ClockOfBuild {
    this.assertStoreIsBound();
    return new ClockOfBuild(this.works, (scopes) => this.attachTo(scopes));
  }

  /** Log as the server does, and show the last tick in its `/readyz`. */
  private attachTo(scopes: readonly ScopeEntry[]): void {
    const [primary] = scopes;
    this.logger = primary?.logger.child('ServerClock');
    this.lastTickKey = nameKey('last-tick', primary?.metadata.info.name ?? 'frontmcp');
    for (const scope of scopes) scope.registerHealthProbe({ name: 'clock', check: () => this.health() });
  }

  /**
   * Do all the work that is due, side by side: one that fails, or takes long, holds no other up.
   *
   * @throws ClockTickError once all of it ended, when some failed, so that the platform counts the call as failed
   */
  async tick(platformEnv: unknown): Promise<void> {
    await this.buildServer?.();
    const storage = await this.storage();
    await storage.set(this.lastTickKey, new Date().toISOString());
    const failed: string[] = [];
    const doing = [...this.works].map(async (work) => {
      try {
        await work.run({ platformEnv, storage });
      } catch (error) {
        failed.push(work.label);
        this.logger?.error(`${work.label} failed: ${describeThrown(error)}`);
      }
    });
    await Promise.all(doing);
    if (failed.length > 0) throw new ClockTickError(failed);
  }

  private assertStoreIsBound(): void {
    const { type, cloudflareD1, cloudflareDurableObject } = this.storeOptions;
    const isD1 = type === 'cloudflare-d1';
    if (isD1 ? cloudflareD1?.database : cloudflareDurableObject?.namespace) return;
    const binding = isD1
      ? (cloudflareD1?.binding ?? DEFAULT_D1_BINDING)
      : (cloudflareDurableObject?.binding ?? DEFAULT_DURABLE_OBJECT_STORE_BINDING);
    if (workerBinding(binding) !== undefined) return;
    const [section, option] = isD1 ? ['[[d1_databases]]', 'd1'] : ['[[durable_objects.bindings]]', 'durableObject'];
    throw new ClockStoreError(
      `clock.store.type is '${type}', but the Worker has no binding "${binding}". Declare it in wrangler.toml ` +
        `(${section}), or set deployments[].storage.${option} in frontmcp.config so ` +
        '`frontmcp build --target cloudflare` writes it',
    );
  }

  /** The store, opened once; an open that failed is tried again by the next tick. */
  private storage(): Promise<RootStorage> {
    this.opening ??= createStorage({
      ...sharedStorageOf(this.storeOptions),
      prefix: KEY_PREFIX,
      fallback: 'error',
    }).catch((error: unknown) => {
      this.opening = undefined;
      throw error;
    });
    return this.opening;
  }

  private async health(): Promise<HealthProbeResult> {
    try {
      const lastTickAt = await (await this.storage()).get(this.lastTickKey);
      return { status: 'healthy', details: { lastTickAt } };
    } catch (error) {
      return { status: 'unhealthy', error: `the clock's store cannot be read: ${describeThrown(error)}` };
    }
  }
}
