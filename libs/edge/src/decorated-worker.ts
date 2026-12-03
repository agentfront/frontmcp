/**
 * The Worker that `frontmcp build --target cloudflare` writes for a decorated
 * `@FrontMcp` server when `frontmcp.config` turns `sessions` on. The decorator
 * records its config (`getServerlessConfig()`), and this builds the same fetch
 * handler the stateless entry serves, plus the Durable Object that keeps each session.
 */
import {
  FrontMcpInstance,
  getServerlessConfig,
  type FetchHandlerCtx,
  type WebFetchHandler,
  type WebFetchSessionRouter,
} from '@frontmcp/sdk';

import { createEdgeSessionDurableObject, createEdgeSessionRouter } from './session-host';

type Scope = Awaited<ReturnType<Parameters<typeof createEdgeSessionDurableObject>[0]>>;

type ServerConfig = NonNullable<ReturnType<typeof getServerlessConfig>>;

/** Default Durable Object binding of the sessions, as in `createEdgeMcp({ sessions: {} })`. */
export const DEFAULT_DECORATED_SESSION_BINDING = 'FRONTMCP_SESSIONS';

export interface DecoratedWorkerOptions {
  /** Keep each session in a Durable Object bound under `binding` (default `FRONTMCP_SESSIONS`). */
  sessions?: { binding?: string };
  /** Mirrors the Worker `env` into `process.env` inside the Durable Object; the generated entry passes its own. */
  bridgeEnv?: (env: unknown) => void;
}

export interface DecoratedWorker {
  fetch(request: Request, env?: unknown, ctx?: unknown): Promise<Response>;
  /** The Durable Object class of the sessions: export it from the entry and bind it in `wrangler.toml`. */
  SessionDurableObject: ReturnType<typeof createEdgeSessionDurableObject>;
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

async function buildPrimaryScope(): Promise<Scope> {
  const instance = await FrontMcpInstance.createForGraph(decoratedServerConfig());
  const scope = instance.getPrimaryScope() as Scope | undefined;
  if (!scope) throw new Error('createDecoratedWorker: the @FrontMcp config produced no scope.');
  await instance.emitProvidersReady();
  return scope;
}

/**
 * Build the Worker of a decorated server: `fetch` serves it as `createFetchHandler()` does and, with
 * `sessions`, sends each session's requests to the Durable Object named after the session id.
 */
export function createDecoratedWorker(options: DecoratedWorkerOptions = {}): DecoratedWorker {
  const sessionRouter: WebFetchSessionRouter | undefined = options.sessions
    ? createEdgeSessionRouter(options.sessions.binding ?? DEFAULT_DECORATED_SESSION_BINDING)
    : undefined;
  let handlerPromise: Promise<WebFetchHandler> | undefined;

  return {
    async fetch(request, env, ctx) {
      handlerPromise ??= FrontMcpInstance.createFetchHandler(decoratedServerConfig(), { sessionRouter });
      const handler = await handlerPromise;
      return handler(request, ctx as FetchHandlerCtx | undefined, env);
    },
    SessionDurableObject: createEdgeSessionDurableObject(buildPrimaryScope, options.bridgeEnv ?? (() => undefined)),
  };
}
