/**
 * Background runs of a Worker: each task, job or workflow run has a Durable Object of its own, whose alarm starts it, as
 * nothing of a request goes on in a Worker after its answer.
 *
 * The Worker hands a run over with its caller sealed, and the object keeps it until the alarm. The alarm notes that it
 * started the run and deletes the sealed caller in one write, before anything runs: an alarm that comes again, as
 * Cloudflare sends it after an object was stopped, finds that note, ends the run in its record and runs nothing.
 */
import {
  BackgroundRunNotStartedError,
  BackgroundRunsUnavailableError,
  handedOverWork,
  isSealedRun,
  type BackgroundRunAddress,
  type BackgroundRunHost,
  type HandedOverRun,
  type HandedOverRunServer,
  type HandedOverWork,
} from '@frontmcp/sdk';
import { workerBinding } from '@frontmcp/utils';

import { logStartFailure } from './start-failure';

/** Default Durable Object binding of the background runs. */
export const DEFAULT_RUNS_BINDING = 'FRONTMCP_RUNS';

type Scopes = HandedOverRunServer['scopes'];

/** Minimal structural view of a Cloudflare `DurableObjectNamespace`. */
interface RunNamespace {
  idFromName(name: string): { equals(other: unknown): boolean };
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

/** Minimal structural view of a Durable Object's `state`. */
interface RunObjectState {
  id: unknown;
  storage: {
    get(key: string): Promise<unknown>;
    put(key: string, value: unknown): Promise<void>;
    setAlarm(scheduledTime: number): Promise<void>;
    deleteAll(): Promise<void>;
    sync(): Promise<void>;
  };
}

/** What the object keeps: a run that waits for the alarm, or the address of the one the alarm started. */
type KeptRun = { phase: 'waiting'; run: HandedOverRun } | { phase: 'started'; run: BackgroundRunAddress };

const KEPT_RUN_KEY = 'frontmcp:run';

/** How often Cloudflare retries an alarm that fails; it does not come again after that. */
const MAX_ALARM_RETRIES = 6;

const START_PATH = '/start';
const LOOK_AGAIN_PATH = '/look-again';

function isRunNamespace(value: unknown): value is RunNamespace {
  const namespace = value as Partial<RunNamespace> | undefined;
  return typeof namespace?.idFromName === 'function' && typeof namespace.get === 'function';
}

/** The object of a run: its name comes from the server and the run's id, never from a client. */
function objectNameOf({ server, scopeId, kind, runId }: BackgroundRunAddress): string {
  return JSON.stringify([server, scopeId, kind, runId]);
}

/** Hands the background runs of a Worker over to the Durable Objects bound as `binding`. */
export function createEdgeRunHost(binding: string): BackgroundRunHost {
  const namespace = (): RunNamespace => {
    const bound = workerBinding(binding);
    if (isRunNamespace(bound)) return bound;
    const problem = bound === undefined ? 'has no binding' : 'has no Durable Object bound as';
    throw new BackgroundRunsUnavailableError(
      `Background runs are on (\`runs\`), and the Worker ${problem} "${binding}".`,
    );
  };
  const send = async (path: string, address: BackgroundRunAddress): Promise<Response> => {
    const objects = namespace();
    const object = objects.get(objects.idFromName(objectNameOf(address)));
    const request = new Request(`https://frontmcp-run${path}`, { method: 'POST', body: JSON.stringify(address) });
    return object.fetch(request);
  };
  return {
    assertReady: () => void namespace(),
    async handOver(run) {
      // Sent once more when the answer is lost: the object takes the same hand-over once
      const answer = await send(START_PATH, run)
        .catch(() => send(START_PATH, run))
        .catch((error: unknown) => {
          throw new BackgroundRunNotStartedError(`its Durable Object could not be reached: ${String(error)}`);
        });
      if (!answer.ok) throw new BackgroundRunNotStartedError(`its Durable Object answered HTTP ${answer.status}`);
    },
    async lookAgain(address) {
      await send(LOOK_AGAIN_PATH, address);
    },
  };
}

/**
 * Build the Durable Object class of the background runs bound as `binding`. `buildScopes(env)` builds the server inside
 * the object, and `bridgeEnv(env)` mirrors the Worker `env` into `process.env`, as for the sessions' objects.
 */
export function createEdgeRunDurableObject(
  binding: string,
  buildScopes: (env: unknown) => Promise<Scopes>,
  bridgeEnv: (env: unknown) => void,
): new (
  state: unknown,
  env: unknown,
) => { fetch(request: Request): Promise<Response>; alarm(invocation?: { retryCount: number }): Promise<void> } {
  // The declared return type keeps the `#private` fields out of the emitted declaration (TS4094).
  return class FrontMcpRunDurableObject {
    readonly #state: RunObjectState;
    readonly #env: unknown;
    #scopes: Promise<Scopes> | undefined;
    #running: HandedOverWork | undefined;

    constructor(state: unknown, env: unknown) {
      this.#state = state as RunObjectState;
      this.#env = env;
    }

    /** Called by the Worker alone: the object has no public route. */
    async fetch(request: Request): Promise<Response> {
      bridgeEnv(this.#env);
      const { pathname } = new URL(request.url);
      if (pathname === START_PATH) return this.#keep((await request.json()) as HandedOverRun);
      if (pathname !== LOOK_AGAIN_PATH) return new Response(null, { status: 404 });
      await this.#running?.lookAgain();
      return new Response(null, { status: 204 });
    }

    async #keep(run: HandedOverRun): Promise<Response> {
      const { storage } = this.#state;
      if (!this.#isForThisObject(run) || !isSealedRun(run)) return new Response(null, { status: 403 });
      const kept = (await storage.get(KEPT_RUN_KEY)) as KeptRun | undefined;
      if (kept && kept.run.handOver > run.handOver) return new Response(null, { status: 409 });
      if (kept?.run.handOver !== run.handOver) {
        const waiting: KeptRun = { phase: 'waiting', run };
        await Promise.all([storage.put(KEPT_RUN_KEY, waiting), storage.setAlarm(Date.now())]);
      }
      return new Response(null, { status: 204 });
    }

    #isForThisObject(run: HandedOverRun): boolean {
      const namespace = (this.#env as Record<string, unknown> | undefined)?.[binding];
      return isRunNamespace(namespace) && namespace.idFromName(objectNameOf(run)).equals(this.#state.id);
    }

    async alarm({ retryCount }: { retryCount: number } = { retryCount: 0 }): Promise<void> {
      const startedAt = Date.now();
      bridgeEnv(this.#env);
      const kept = (await this.#state.storage.get(KEPT_RUN_KEY)) as KeptRun | undefined;
      if (!kept) return;
      try {
        await this.#settle(kept, startedAt);
      } catch (error) {
        // Nothing comes back for what the object keeps, which names the caller: a reader ends the run in its record
        if (retryCount >= MAX_ALARM_RETRIES) await this.#clear(kept.run);
        throw error;
      }
    }

    /** Runs the run that waits, or ends the one that an alarm started before. */
    async #settle(kept: KeptRun, startedAt: number): Promise<void> {
      const { storage } = this.#state;
      if (kept.phase === 'started') {
        await (await this.#workOf(kept.run))?.endUnfinished();
        return this.#clear(kept.run);
      }
      const { sealedCaller, ...address } = kept.run;
      const started: KeptRun = { phase: 'started', run: address };
      await storage.put(KEPT_RUN_KEY, started);
      // On disk before anything runs: from here on the run is never started again
      await storage.sync();
      const work = await this.#workOf(address);
      this.#running = work;
      try {
        await work?.run({ ...address, sealedCaller }, startedAt);
      } finally {
        this.#running = undefined;
      }
      await this.#clear(address);
    }

    async #workOf(address: BackgroundRunAddress): Promise<HandedOverWork | undefined> {
      this.#scopes ??= buildScopes(this.#env);
      try {
        return await handedOverWork({ scopes: await this.#scopes, platformEnv: this.#env }, address);
      } catch (error) {
        this.#scopes = undefined;
        logStartFailure('[frontmcp/edge] The server of a background run failed to start.', error);
        throw error;
      }
    }

    /** Deletes what the object keeps, unless the run was handed over again meanwhile. */
    async #clear({ handOver }: BackgroundRunAddress): Promise<void> {
      const { storage } = this.#state;
      const kept = (await storage.get(KEPT_RUN_KEY)) as KeptRun | undefined;
      if (kept?.run.handOver === handOver) await storage.deleteAll();
    }
  };
}
