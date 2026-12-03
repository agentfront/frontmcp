import type { FrontMcpConfigInput, FrontMcpConfigType } from '../common/metadata/front-mcp.metadata';
import { ServerlessHandlerNotInitializedError } from '../errors/sdk.errors';

/**
 * Global handler registry for serverless deployments.
 * The @FrontMcp decorator stores the handler here when running in serverless mode.
 */

let globalHandler: unknown = null;
let globalHandlerPromise: Promise<unknown> | null = null;
let globalHandlerError: Error | null = null;
let globalServerConfig: FrontMcpConfigInput | FrontMcpConfigType | undefined;

/**
 * Store the serverless handler (called by decorator after handler is ready)
 */
export function setServerlessHandler(handler: unknown): void {
  globalHandler = handler;
}

/**
 * Store the promise that resolves to the handler (called by decorator immediately)
 */
export function setServerlessHandlerPromise(promise: Promise<unknown>): void {
  globalHandlerPromise = promise;
}

/**
 * Store an error that occurred during handler initialization
 */
export function setServerlessHandlerError(error: Error): void {
  globalHandlerError = error;
}

/**
 * Get the serverless handler synchronously.
 * Returns null if handler is not ready yet.
 * @throws Error if handler initialization failed
 */
export function getServerlessHandler(): unknown {
  if (globalHandlerError) {
    throw globalHandlerError;
  }
  return globalHandler;
}

/**
 * Get the serverless handler asynchronously.
 * Waits for the handler to be ready if needed.
 * @throws Error if handler initialization failed or not initialized
 */
export async function getServerlessHandlerAsync(): Promise<unknown> {
  if (globalHandlerError) {
    throw globalHandlerError;
  }
  if (globalHandlerPromise) {
    return globalHandlerPromise;
  }
  if (!globalHandler) {
    throw new ServerlessHandlerNotInitializedError();
  }
  return globalHandler;
}

/**
 * Store the config of the decorated server (called by the decorator in serverless mode)
 */
export function setServerlessConfig(config: FrontMcpConfigInput | FrontMcpConfigType): void {
  globalServerConfig = config;
}

/**
 * The config of the `@FrontMcp` server loaded in serverless mode, so a worker
 * entry can build its own handler or Durable Object from it.
 * Returns undefined when no decorated server was loaded.
 */
export function getServerlessConfig(): FrontMcpConfigInput | FrontMcpConfigType | undefined {
  return globalServerConfig;
}
