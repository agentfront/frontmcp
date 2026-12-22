import { isOrchestratedMode, isRedisTokenStorage } from '@frontmcp/auth';
import {
  createNamespacedStorage,
  createStorage,
  MemoryStorageAdapter,
  randomUUID,
  sha256Hex,
  StorageNotSupportedError,
  StorageOperationError,
  type NamespacedStorage,
  type SqliteAdapterOptions,
  type StorageConfig,
} from '@frontmcp/utils';

import {
  isRedisConnectionOptions,
  isVercelKvProvider,
  redisOptionsSchema,
  redisStorageConfigOf,
  type FrontMcpLogger,
  type ScopeEntry,
} from '../common';
import { describeThrown } from '../duty/describe-thrown';
import { isLongLivedProcess } from '../duty/lease-store';
import { outlasts } from '../provider/provider.lifecycle';
import type { Scope } from '../scope/scope.instance';
import {
  checkWorkflowWebhookSignature,
  WORKFLOW_WEBHOOK_TOLERANCE_SECONDS,
  WorkflowWebhookReplayGuard,
  type SignedWorkflowWebhook,
  type WorkflowWebhookRefusal,
  type WorkflowWebhookRequest,
} from '../workflow/trigger/workflow-webhook.signature';

/** How far apart the clocks of two instances may be for a claim to hold on both, in seconds. */
const CLAIM_CLOCK_SKEW_SECONDS = 60;

/** How long a request waits for the store to answer its claim. */
export const SIGNED_REQUEST_CLAIM_TIMEOUT_MS = 5_000;

const DEFAULT_JOBS_KEY_PREFIX = 'mcp:jobs:';
const DEFAULT_EVENTS_KEY_PREFIX = 'mcp:events:';

/**
 * Why a signed request gets no claim: an earlier one has it, this process remembers as many as it can, or the shared
 * store did not say.
 */
export type SignedRequestClaimRefusal = 'replayed' | 'too many' | 'unavailable';

/**
 * Why a signed request has no effect. Its sender gets one answer (401) for a wrong signature and for a request sent
 * before, and only the server's log says which.
 */
export type SignedRequestRefusal = WorkflowWebhookRefusal | SignedRequestClaimRefusal;

/**
 * Opens the store every instance of the server claims in, connected; called on the first claim. `signal` aborts
 * when that took too long and the next claim opens it anew: what still opens after that is closed.
 */
export type OpenSignedRequestClaimStore = (signal: AbortSignal) => Promise<Pick<NamespacedStorage, 'get' | 'set'>>;

/** A store being opened, or open. */
interface OpenedClaimStore {
  store: ReturnType<OpenSignedRequestClaimStore>;
  abort: AbortController;
}

/** What tells the claims of one server's scope from those of others in the same store. */
export interface SignedRequestClaimOwner {
  serverName: string;
  scopeId: string;
}

/** An endpoint of a scope that takes signed requests. A workflow and a channel may have one name, hence the kind. */
export interface SignedRequestEndpoint {
  kind: 'workflow' | 'channel' | 'events';
  name: string;
}

/**
 * The signed requests a scope's endpoints took, so each one has its effect (a run, a channel message, a published
 * event) at most once: across every instance that shares the store, else within this process. A request is claimed
 * before its effect and its claim is never given back, so one whose effect failed is refused when it is sent again;
 * the sender signs a new one.
 */
export class SignedRequestClaims {
  private readonly inProcess = new Map<string, WorkflowWebhookReplayGuard>();
  private opened?: OpenedClaimStore;
  private openStore?: OpenSignedRequestClaimStore;

  /** Without `openStore`, claims are kept in this process's memory. */
  constructor(
    private readonly owner: SignedRequestClaimOwner,
    private readonly logger: Pick<FrontMcpLogger, 'warn' | 'error'>,
    openStore?: OpenSignedRequestClaimStore,
  ) {
    this.openStore = openStore;
  }

  /** Check a request's signature, then claim it; answers why it may have no effect, if so. */
  async take(
    endpoint: SignedRequestEndpoint,
    request: WorkflowWebhookRequest,
    secret: string,
  ): Promise<SignedRequestRefusal | undefined> {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const signed = checkWorkflowWebhookSignature(request, secret, nowSeconds);
    return typeof signed === 'string' ? signed : this.claim(endpoint, signed, nowSeconds);
  }

  /** Claim a request whose signature was checked at `nowSeconds`; answers why it may have no effect, if so. */
  async claim(
    endpoint: SignedRequestEndpoint,
    signed: SignedWorkflowWebhook,
    nowSeconds: number,
  ): Promise<SignedRequestClaimRefusal | undefined> {
    const { openStore } = this;
    if (openStore) {
      try {
        return (await this.claimInStore(openStore, endpoint, signed, nowSeconds)) ? undefined : 'replayed';
      } catch (error) {
        if (!(error instanceof StorageNotSupportedError)) {
          this.logger.error(`The store did not claim a signed request: ${describeThrown(error)}`);
          return 'unavailable';
        }
        this.claimInProcess(error);
      }
    }
    return this.guardOf(endpoint).claim(signed.signature, signed.timestamp, nowSeconds);
  }

  /** Claim in memory from now on, since the store has no write that succeeds for one caller only. */
  private claimInProcess(error: StorageNotSupportedError): void {
    if (!this.openStore) return;
    this.openStore = undefined;
    this.logger.warn(notShared(`the store can't claim a request (${error.message})`));
  }

  /** Whether this request took the claim, within {@link SIGNED_REQUEST_CLAIM_TIMEOUT_MS}. */
  private async claimInStore(
    openStore: OpenSignedRequestClaimStore,
    { kind, name }: SignedRequestEndpoint,
    { signature, timestamp }: SignedWorkflowWebhook,
    nowSeconds: number,
  ): Promise<boolean> {
    const { serverName, scopeId } = this.owner;
    const key = sha256Hex(JSON.stringify([kind, serverName, scopeId, name, signature]));
    // The timestamp is accepted for the whole of its last second, hence one more
    const ttlSeconds = timestamp + WORKFLOW_WEBHOOK_TOLERANCE_SECONDS + 1 + CLAIM_CLOCK_SKEW_SECONDS - nowSeconds;
    const opening = this.openedStore(openStore);
    let open = false;
    let claimed = false;
    const claiming = async () => {
      const store = await opening.store;
      open = true;
      const token = randomUUID();
      // Only the first write to the key is kept, so the caller that reads its own token back has the claim
      await store.set(key, token, { ttlSeconds, ifNotExists: true });
      const holder = await store.get(key);
      if (holder === null) throw new StorageOperationError('get', key, 'the claim just written is not there');
      claimed = holder === token;
    };
    if (await outlasts(claiming, SIGNED_REQUEST_CLAIM_TIMEOUT_MS)) {
      // It may never open, so the next claim opens it anew
      if (!open) this.giveUp(opening);
      throw new StorageOperationError('set', key, `no answer within ${SIGNED_REQUEST_CLAIM_TIMEOUT_MS} ms`);
    }
    return claimed;
  }

  /** The store, opened once; an open that failed or took too long is tried again on the next claim. */
  private openedStore(openStore: OpenSignedRequestClaimStore): OpenedClaimStore {
    if (this.opened) return this.opened;
    const abort = new AbortController();
    const opening: OpenedClaimStore = { store: openStore(abort.signal), abort };
    opening.store.catch(() => this.giveUp(opening));
    this.opened = opening;
    return opening;
  }

  private giveUp(opening: OpenedClaimStore): void {
    opening.abort.abort();
    if (this.opened === opening) this.opened = undefined;
  }

  private guardOf({ kind, name }: SignedRequestEndpoint): WorkflowWebhookReplayGuard {
    const key = `${kind}:${name}`;
    let guard = this.inProcess.get(key);
    if (!guard) {
      guard = new WorkflowWebhookReplayGuard();
      this.inProcess.set(key, guard);
    }
    return guard;
  }
}

const claimsByScope = new WeakMap<ScopeEntry, SignedRequestClaims>();

/** The claims in the server's own store, which every endpoint of the scope shares; made on first use. */
export function signedRequestClaimsOf(scope: ScopeEntry): SignedRequestClaims {
  let claims = claimsByScope.get(scope);
  if (!claims) {
    claims = claimsInServerStore(scope);
    claimsByScope.set(scope, claims);
  }
  return claims;
}

/**
 * The claims in the server's first store of these: the Redis of `jobs.store`, the top-level `redis` (Vercel KV
 * included), the Redis of `events.store`, a Redis `auth.tokenStorage`, the SQLite of `jobs.store`, the top-level
 * `sqlite`, the SQLite of `events.store`, any other `auth.tokenStorage`; in memory without one. A Redis comes before a
 * SQLite file, which only the processes of one machine share. Their keys are under the jobs' key prefix, and in
 * `events.store` under its own.
 */
function claimsInServerStore(scope: ScopeEntry): SignedRequestClaims {
  const { logger } = scope;
  const owner = { serverName: scope.metadata.info.name, scopeId: scope.id };
  const { redis, jobs, events } = scope.metadata;
  const jobsStore = jobs?.store || undefined;
  const eventsStore = events?.store;
  const serverPrefix = jobsStore?.redis ? undefined : redis?.keyPrefix;
  const jobsPrefix =
    jobsStore?.keyPrefix ?? (serverPrefix === undefined ? DEFAULT_JOBS_KEY_PREFIX : `${serverPrefix}jobs:`);

  const serverRedis = jobsStore?.redis ?? redis;
  const serverSqlite = jobsStore?.sqlite ?? (scope as Scope).topLevelSqlite;
  const config =
    redisStorageOf(serverRedis ?? eventsStore?.redis) ?? sqliteStorageOf(serverSqlite ?? eventsStore?.sqlite);
  const tokenStorage = scope.auth?.tokenStorageAdapter;
  const tokensInRedis =
    tokenStorage && isOrchestratedMode(scope.auth.options) && isRedisTokenStorage(scope.auth.options.tokenStorage);
  if (config && !(config.type === 'sqlite' && tokensInRedis)) {
    const inEventsStore = config.type === 'sqlite' ? !serverSqlite : !serverRedis;
    if (config.type === 'sqlite' && serverSqlite && !jobsStore?.sqlite) (scope as Scope).topLevelSqliteUsed = true;
    const storePrefix = inEventsStore ? (eventsStore?.keyPrefix ?? DEFAULT_EVENTS_KEY_PREFIX) : jobsPrefix;
    return new SignedRequestClaims(owner, logger, async (signal) => {
      const storage = await createStorage({ ...config, prefix: `${storePrefix}webhook:`, fallback: 'error' });
      if (signal.aborted) await storage.disconnect();
      else scope.onDispose(() => storage.disconnect());
      return storage;
    });
  }
  if (tokenStorage && !(tokenStorage instanceof MemoryStorageAdapter)) {
    return new SignedRequestClaims(owner, logger, async () =>
      createNamespacedStorage(tokenStorage, `${jobsPrefix}webhook:`),
    );
  }
  if (!isLongLivedProcess()) logger.warn(notShared('the server has no store its instances share'));
  return new SignedRequestClaims(owner, logger);
}

/** The storage of a `redis` option; a Vercel KV without `url` and `token` reads them from the environment. */
function redisStorageOf(redis: unknown): StorageConfig | undefined {
  const parsed = redis === undefined ? undefined : redisOptionsSchema.safeParse(redis);
  if (!parsed?.success) return undefined;
  if (isVercelKvProvider(parsed.data)) {
    const { url, token } = parsed.data;
    return { type: 'vercel-kv', vercelKv: { url, token } };
  }
  return isRedisConnectionOptions(parsed.data) ? redisStorageConfigOf(parsed.data) : undefined;
}

function sqliteStorageOf(sqlite: SqliteAdapterOptions | undefined): StorageConfig | undefined {
  return sqlite && { type: 'sqlite', sqlite };
}

function notShared(reason: string): string {
  return (
    `Signed requests to webhook workflows, webhook channels and the events publish endpoint: ${reason}, so each ` +
    'instance remembers the ones it took in its own memory, and one sent to two instances can take effect twice. Give ' +
    'the server a redis (Vercel KV works too), a sqlite for the processes of one machine, or on Workers an auth store ' +
    'on Durable Objects (deployments[].authStore).'
  );
}
