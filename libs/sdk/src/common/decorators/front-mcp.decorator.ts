import 'reflect-metadata';

import { getEnvFlag, getRuntimeContext } from '@frontmcp/utils';

import { InvalidDecoratorMetadataError } from '../../errors/decorator.errors';
import { InternalMcpError } from '../../errors/mcp.error';
import {
  setServerlessConfig,
  setServerlessHandler,
  setServerlessHandlerError,
  setServerlessHandlerPromise,
} from '../../front-mcp/serverless-handler';
import { refuseClassHooks } from '../../hooks/entry-class-hooks';
import { isOffloadWorker } from '../../offload/offload-worker.globals';
import { type FrontMcpMetadata, type FrontMcpMetadataInput } from '../metadata';
import { withoutStores, withStoresOf } from '../metadata/front-mcp-stores';
import { safeParseSetConfigKeys } from '../metadata/set-config-keys.parse';
import { FrontMcpTokens } from '../tokens';
import { captureCallerDir } from '../utils/caller-dir.utils';

/** Basenames of THIS decorator file, skipped so the captured frame is the user's server module. */
const FRONT_MCP_DECORATOR_BASENAMES = ['front-mcp.decorator.ts', 'front-mcp.decorator.js'] as const;

/** How long a stdio server that failed to start may take to end by itself. */
const FAILED_STDIO_START_EXIT_MS = 2_000;

/**
 * Reflect metadata key under which the @FrontMcp() decorator stores the
 * fully-parsed configuration. Treat as a private implementation detail —
 * external callers should use `getDecoratorConfig(target)` instead so we
 * can change the key or shape without breaking them.
 *
 * @internal
 */
export const FRONTMCP_CONFIG_METADATA_KEY = '__frontmcp:config';

/**
 * Read the @FrontMcp() decorator's parsed config off a class target. Returns
 * `undefined` when the input is not a decorated class — callers should treat
 * that as "no metadata available" and fall back to other sources.
 *
 * Used by the schema extractor and adapter validators to resolve the
 * server's http port, the cloudflare sqlite/redis check, and other
 * build-time decisions without reaching into Reflect directly.
 */
export function getDecoratorConfig(target: unknown): FrontMcpMetadata | undefined {
  if (typeof target !== 'function') return undefined;
  if (typeof Reflect === 'undefined') return undefined;
  const reflect = Reflect as { getMetadata?: (k: string, t: unknown) => unknown };
  if (typeof reflect.getMetadata !== 'function') return undefined;
  const config = reflect.getMetadata(FRONTMCP_CONFIG_METADATA_KEY, target);
  return (config ?? undefined) as FrontMcpMetadata | undefined;
}

// Loaded on demand: `front-mcp` imports this module through `../common`
function loadFrontMcpInstance() {
  return import('../../front-mcp/front-mcp.js').then(({ FrontMcpInstance }) => FrontMcpInstance);
}

interface ConfigIssue {
  path: PropertyKey[];
  message: string;
  errors?: ConfigIssue[][];
}

/** The issue of an option 2.0 removed (its message names the BC2 entry), searched inside union branches too. */
function removedOptionIssue(issues: readonly ConfigIssue[], base: PropertyKey[] = []): ConfigIssue | undefined {
  for (const issue of issues) {
    const path = [...base, ...issue.path];
    if (issue.message.includes(' is removed (BC2-')) return { path, message: issue.message };
    for (const branch of issue.errors ?? []) {
      const found = removedOptionIssue(branch, path);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Decorator that marks a class as a FrontMcp Server and provides metadata
 */
export function FrontMcp(providedMetadata: FrontMcpMetadataInput): ClassDecorator {
  // Capture the defining module's directory at decorator-evaluation time (while
  // the user's source file is on the stack), so `auth.ui[slot]` relative paths
  // anchor to THIS config file rather than process.cwd() (#469 / issue #444).
  const sourceDir = captureCallerDir(FRONT_MCP_DECORATOR_BASENAMES);

  return (target: Function) => {
    refuseClassHooks('FrontMcp', target);
    // Inject the captured dir BEFORE parsing so the schema's `__sourceDir`
    // passthrough preserves it (and a user-supplied value is never overwritten).
    const withSourceDir =
      sourceDir && !(providedMetadata as { __sourceDir?: string }).__sourceDir
        ? ({ ...providedMetadata, __sourceDir: sourceDir } as FrontMcpMetadata)
        : (providedMetadata as FrontMcpMetadata);
    // A build opens no store, so their settings are validated when the server starts (#1041)
    const isBuildExtract = getEnvFlag('FRONTMCP_BUILD_EXTRACT');
    const { error, data: parsed } = safeParseSetConfigKeys(
      isBuildExtract ? withoutStores(withSourceDir) : withSourceDir,
    );
    if (error) {
      const removed = removedOptionIssue(error.issues);
      if (removed) throw new InvalidDecoratorMetadataError('FrontMcp', removed.path.join('.'), removed.message);
      const formatted = error.format();
      if (formatted.apps) {
        throw new InvalidDecoratorMetadataError('FrontMcp', 'apps', JSON.stringify(formatted.apps, null, 2));
      }
      if (formatted.providers) {
        throw new InvalidDecoratorMetadataError('FrontMcp', 'providers', JSON.stringify(formatted.providers, null, 2));
      }
      for (const field of ['skillsConfig', 'http', 'output', 'clients', 'offload', 'instructionsBudget'] as const) {
        if (formatted[field]) {
          throw new InvalidDecoratorMetadataError('FrontMcp', field, JSON.stringify(formatted[field], null, 2));
        }
      }
      const loggingFormat = formatted['logging'] as Record<string, unknown> | undefined;
      if (loggingFormat?.['transports']) {
        throw new InvalidDecoratorMetadataError(
          'FrontMcp',
          'logging.transports',
          JSON.stringify(loggingFormat['transports'], null, 2),
        );
      }
      throw error;
    }
    const metadata = isBuildExtract ? withStoresOf(parsed, withSourceDir) : parsed;

    Reflect.defineMetadata(FrontMcpTokens.type, true, target);
    for (const property in metadata) {
      Reflect.defineMetadata(FrontMcpTokens[property] ?? property, metadata[property], target);
    }

    // Store full parsed config for build-time extraction (e.g., schema-extractor via connect()).
    // The metadata key is a private contract — read it via `getDecoratorConfig()` from the SDK,
    // not directly, so the key/shape can change without breaking external callers.
    Reflect.defineMetadata(FRONTMCP_CONFIG_METADATA_KEY, metadata, target);

    const isServerless = getEnvFlag('FRONTMCP_SERVERLESS');
    const isSchemaExtract = getEnvFlag('FRONTMCP_SCHEMA_EXTRACT');
    const isStdio = getEnvFlag('FRONTMCP_STDIO');
    const taskWorkerId = typeof process !== 'undefined' ? process.env?.['FRONTMCP_RUN_TASK_ID'] : undefined;

    if (taskWorkerId && metadata.serve !== false) {
      // Task-worker mode: the parent CliTaskRunner re-invoked us with
      // FRONTMCP_RUN_TASK_ID set. Skip the normal server bootstrap and run
      // the task to completion, then exit.
      void (async () => {
        try {
          const { executeTaskWorker } = await import('../../task/runtime/execute-task.js');
          const code = await executeTaskWorker(metadata, taskWorkerId);
          process.exit(code);
        } catch (err) {
          console.error('[FrontMCP] task worker failed:', err);
          process.exit(2);
        }
      })();
      return;
    }

    if (isSchemaExtract || isOffloadWorker()) {
      // Schema extraction mode, or a worker importing this module for offloaded work: metadata only, no bootstrap
    } else if (isStdio) {
      // Stdio mode (FRONTMCP_STDIO=1): serve over stdin/stdout instead of HTTP.
      // The `--stdio` runner (`node dist/main.js --stdio`) — or the user, before
      // importing the server — sets this flag so the decorated server connects
      // over stdio and never binds a TCP port (#448, #451). `serve: false` opts
      // out of auto-serving entirely, matching the HTTP branch below.
      if (metadata.serve) {
        loadFrontMcpInstance()
          .then((FrontMcpInstance) => FrontMcpInstance.runStdio(metadata))
          .catch((err: unknown) => {
            console.error('[FrontMCP] stdio server failed:', err);
            // Node 24 can hang in process.exit() (nodejs/node#64274), so it is only the fallback here
            process.exitCode = 1;
            setTimeout(() => process.exit(1), FAILED_STDIO_START_EXIT_MS).unref();
          });
      }
    } else if (isServerless) {
      // Serverless mode: bootstrap, prepare (no listen), store handler globally
      // FRONTMCP_WORKER=1 (set by the Cloudflare build adapter's entry) selects
      // the Web-standard `fetch` handler — `(Request) => Promise<Response>` —
      // instead of the Express app, so V8-isolate runtimes never touch Node
      // `req`/`res`. The same global registry stores it; the worker entry
      // invokes the stored value as `handler(request)`.
      const isWorker = getEnvFlag('FRONTMCP_WORKER');
      setServerlessConfig(metadata);
      const handlerPromise: Promise<unknown> = loadFrontMcpInstance().then((FrontMcpInstance) =>
        isWorker ? FrontMcpInstance.createFetchHandler(metadata) : FrontMcpInstance.createHandler(metadata),
      );
      setServerlessHandlerPromise(handlerPromise);
      handlerPromise.then(setServerlessHandler).catch((err: unknown) => {
        const e = err instanceof Error ? err : new InternalMcpError(String(err), 'SERVERLESS_INIT_FAILED');
        setServerlessHandlerError(e);
        console.error('[FrontMCP] Serverless initialization failed:', e);
      });
    } else if (metadata.serve && getRuntimeContext().runtime === 'browser') {
      // A page or web worker can't listen: create(), connect() or createFetchHandler() serve the server there
    } else if (metadata.serve) {
      // Normal mode: bootstrap and start server
      loadFrontMcpInstance()
        .then((FrontMcpInstance) => FrontMcpInstance.bootstrap(metadata))
        .catch((err: unknown) => {
          console.error('[FrontMCP] server failed to start:', err);
          process.exit(1);
        });
    }
  };
}
