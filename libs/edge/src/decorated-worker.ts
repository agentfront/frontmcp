/**
 * The Worker that `frontmcp build --target cloudflare` writes for a decorated
 * `@FrontMcp` server when `frontmcp.config` turns `sessions`, `authStore`, `runs`, `clock` or `storage` on.
 * The decorator records its config (`getServerlessConfig()`), and this builds the
 * same fetch handler the stateless entry serves, plus the Durable Objects that keep
 * each session and the auth state every isolate shares.
 */
import {
  applyProductionThrottle,
  FrontMcpInstance,
  getServerlessConfig,
  ServerClock,
  type FetchHandlerCtx,
  type SessionMessageSender,
  type WebFetchHandler,
  type WebFetchSessionRouter,
} from '@frontmcp/sdk';
import { runCancellable, setWorkerBindings, startSharedWork, type StorageAdapter } from '@frontmcp/utils';

import { AuthStoreDurableObject, DurableObjectStorageClient, StorageDurableObject } from './auth-store';
import { createEdgeChangeHub, DEFAULT_HUB_BINDING, HubDurableObject } from './change-hub';
import { type EdgeClockOptions } from './clock';
import { createEdgeRunDurableObject, createEdgeRunHost, DEFAULT_RUNS_BINDING } from './run-host';
import { createEdgeSessionDurableObject, createEdgeSessionRouter, warningWithoutSessionObjects } from './session-host';
import { createEdgeSessionMessageSender, noticeWithoutNotifications } from './session-messages';

type Scope = Awaited<ReturnType<Parameters<typeof createEdgeSessionDurableObject>[0]>>;

type ServerConfig = NonNullable<ReturnType<typeof getServerlessConfig>>;

/** Default Durable Object binding of the sessions, as in `createEdgeMcp({ sessions: {} })`. */
export const DEFAULT_DECORATED_SESSION_BINDING = 'FRONTMCP_SESSIONS';

/** Default Durable Object binding of the auth store. */
export const DEFAULT_AUTH_STORE_BINDING = 'FRONTMCP_AUTH_STORE';

/** The auth modes whose pending sign-ins and refresh tokens the server keeps itself. */
const SERVER_KEPT_AUTH_MODES = ['local', 'remote'];

export interface DecoratedWorkerOptions {
  /** Keep each session in a Durable Object bound under `binding` (default `FRONTMCP_SESSIONS`). */
  sessions?: { binding?: string };
  /**
   * Keep `local` and `remote` auth's pending sign-ins, codes and refresh tokens in the Durable
   * Object bound under `binding` (default `FRONTMCP_AUTH_STORE`), so every isolate reads them.
   * Ignored when the server sets its own `auth.tokenStorage`.
   */
  authStore?: { binding?: string };
  /** Do the work that no request starts when {@link DecoratedWorker.scheduled} is called. */
  clock?: EdgeClockOptions;
  /** Run background tasks, jobs and workflows in Durable Objects bound as `binding` (default `FRONTMCP_RUNS`), one for each run. */
  runs?: { binding?: string };
  /** Tell open streams what happens in other places, over the Durable Object bound as `binding` (default `FRONTMCP_HUB`). */
  notifications?: { binding?: string };
  /** Mirrors the Worker `env` into `process.env` inside the Durable Object; the generated entry passes its own. */
  bridgeEnv?: (env: unknown) => void;
}

export interface DecoratedWorker {
  fetch(request: Request, env?: unknown, ctx?: unknown): Promise<Response>;
  /** The Cron Trigger's entry, with `clock` only: rejects when some of the work failed. No request reaches it. */
  scheduled?(event?: unknown, env?: unknown, ctx?: unknown): Promise<void>;
  /** The Durable Object class of the sessions: export it from the entry and bind it in `wrangler.toml`. */
  SessionDurableObject: ReturnType<typeof createEdgeSessionDurableObject>;
  /** The Durable Object class of the auth store: export it from the entry and bind it in `wrangler.toml`. */
  AuthStoreDurableObject: typeof AuthStoreDurableObject;
  /** The Durable Object class of the background runs: export it from the entry and bind it in `wrangler.toml`. */
  RunDurableObject: ReturnType<typeof createEdgeRunDurableObject>;
  /** The Durable Object class of the `cloudflare-durable-object` store, for `deployments[].storage.durableObject`. */
  StorageDurableObject: typeof StorageDurableObject;
  /** The Durable Object class of `notifications`: export it from the entry and bind it in `wrangler.toml`. */
  HubDurableObject: typeof HubDurableObject;
}

function decoratedServerConfig(): ServerConfig {
  const config = getServerlessConfig();
  if (!config) {
    throw new Error(
      'createDecoratedWorker: no @FrontMcp server was loaded in serverless mode. Import the decorated server ' +
        'after setting FRONTMCP_SERVERLESS=1 and FRONTMCP_WORKER=1, as the generated serverless-setup.js does.',
    );
  }
  return config;
}

/** The config with its `local` or `remote` auth state kept in `adapter`, unless it names a store of its own. */
export function withAuthTokenStorage(config: ServerConfig, adapter: StorageAdapter): ServerConfig {
  const auth = (config as { auth?: Record<string, unknown> }).auth;
  if (!auth || !SERVER_KEPT_AUTH_MODES.includes(auth['mode'] as string)) return config;
  const declared = auth['tokenStorage'];
  if (declared !== undefined && declared !== 'memory') {
    console.warn(
      '[frontmcp/edge] @FrontMcp sets auth.tokenStorage, so it keeps the auth state there and the auth store ' +
        'Durable Object (deployments[].authStore) is not used.',
    );
    return config;
  }
  return { ...config, auth: { ...auth, tokenStorage: { adapter } } } as ServerConfig;
}

/**
 * Build the Worker of a decorated server: `fetch` serves it as `createFetchHandler()` does and, with
 * `sessions`, sends each session's requests to the Durable Object named after the session id.
 */
export function createDecoratedWorker(options: DecoratedWorkerOptions = {}): DecoratedWorker {
  const sessionsBinding = options.sessions && (options.sessions.binding ?? DEFAULT_DECORATED_SESSION_BINDING);
  const sessionRouter: WebFetchSessionRouter | undefined = sessionsBinding
    ? createEdgeSessionRouter(sessionsBinding)
    : undefined;
  const newSessionMessages = () =>
    options.notifications && sessionsBinding ? createEdgeSessionMessageSender(sessionsBinding) : undefined;
  let workerEnv: unknown;
  const authStore = options.authStore
    ? new DurableObjectStorageClient(options.authStore.binding ?? DEFAULT_AUTH_STORE_BINDING, () => workerEnv)
    : undefined;
  let serverConfig: ServerConfig | undefined;
  const resolveServerConfig = (): ServerConfig => {
    serverConfig ??= authStore ? withAuthTokenStorage(decoratedServerConfig(), authStore) : decoratedServerConfig();
    return serverConfig;
  };
  const rememberEnv = (env: unknown): void => {
    if (!env) return;
    workerEnv = env;
    setWorkerBindings(env);
  };

  // The server of a Durable Object has a clock that never ticks: the Worker's does the work of all of them
  const newClock = () => options.clock && new ServerClock(options.clock);
  const runsBinding = options.runs?.binding ?? DEFAULT_RUNS_BINDING;
  const backgroundRuns = options.runs && createEdgeRunHost(runsBinding);
  const changeHub = options.notifications && createEdgeChangeHub(options.notifications.binding ?? DEFAULT_HUB_BINDING);
  const bridgeObjectEnv = (env: unknown): void => {
    rememberEnv(env);
    options.bridgeEnv?.(env);
  };

  const buildServer = async (sessionMessages?: SessionMessageSender): Promise<FrontMcpInstance> => {
    const config = { ...resolveServerConfig() };
    applyProductionThrottle(config);
    const instance = await FrontMcpInstance.createForGraph(config, {
      clock: newClock(),
      backgroundRuns,
      changeHub,
      sessionMessages,
    });
    if (!instance.getPrimaryScope()) {
      throw new Error('createDecoratedWorker: the @FrontMcp config produced no scope.');
    }
    await instance.emitProvidersReady();
    return instance;
  };
  const clock = newClock();
  const buildPrimaryScope = async () => (await buildServer()).getPrimaryScope() as Scope;
  const buildScopes = async () => (await buildServer(newSessionMessages())).getScopes() as Scope[];
  const notice = noticeWithoutNotifications(options);
  let handlerPromise: Promise<WebFetchHandler> | undefined;
  const serveWith = (env: unknown, ctx: FetchHandlerCtx | undefined): Promise<WebFetchHandler> => {
    rememberEnv(env);
    if (handlerPromise) return handlerPromise;
    const withoutSessions = warningWithoutSessionObjects(env, sessionsBinding);
    if (withoutSessions) console.warn(`[frontmcp/edge] ${withoutSessions}`);
    handlerPromise = runCancellable(ctx, () =>
      startSharedWork(() =>
        FrontMcpInstance.createFetchHandler(resolveServerConfig(), {
          // Looks for the binding at each request: a deploy may add it to a Worker that is running
          ...(sessionRouter && { sessionRouter, keepsSessions: !withoutSessions }),
          clock,
          backgroundRuns,
          changeHub,
          notice,
        }),
      ),
    );
    return handlerPromise;
  };

  return {
    async fetch(request, env, ctx) {
      const platformCtx = ctx as FetchHandlerCtx | undefined;
      const handler = await serveWith(env, platformCtx);
      return handler(request, platformCtx, env);
    },
    ...(clock && {
      async scheduled(_event?: unknown, env?: unknown, ctx?: unknown) {
        const platformCtx = ctx as FetchHandlerCtx | undefined;
        await serveWith(env, platformCtx);
        await runCancellable(platformCtx, () => clock.tick(env));
      },
    }),
    SessionDurableObject: createEdgeSessionDurableObject(buildPrimaryScope, bridgeObjectEnv),
    AuthStoreDurableObject,
    RunDurableObject: createEdgeRunDurableObject(runsBinding, buildScopes, bridgeObjectEnv),
    StorageDurableObject,
    HubDurableObject,
  };
}
