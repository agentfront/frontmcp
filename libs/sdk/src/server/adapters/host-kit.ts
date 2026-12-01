// What a FrontMCP HTTP host is built from (`hostKit()`), for `@frontmcp/host-express` and hosts of your own.
import type * as http from 'node:http';

import type { UserContentOptions } from '../../common';
import type { HostServerAdapter } from './base.host.adapter';
import { type ExpressHostAdapterOptions } from './host-adapter.shared';
import { NodeHttpHostAdapter } from './node-http.host.adapter';
import { BUILT_IN_FLAVOR } from './node-http/flavor';

export { applyMachineIdHeader } from '../../ha/ha-headers';
export { UserContentConfigurationError } from '../../errors/transport.errors';
export { createHostValidationMiddleware } from '../middleware/host-validation.middleware';
export { buildCspHeaderValue, getCspHeaderName, resolveSecurityHeaders } from '../middleware/csp.middleware';
export { deriveAllowedHosts, shouldEnforceDerivedHosts } from '../security/resolve-allowed-hosts';
export {
  assertSafeSocketDirectory,
  clearStaleSocket,
  enforceOwnerOnly,
  hasSocketFileMode,
  listenOwnerOnly,
} from '../security/unix-socket-guard';
export {
  answerRequestError,
  DEFAULT_EXPRESS_BODY_LIMIT,
  DEFAULT_HEADERS_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  HttpListener,
  isJson,
  isUrlencoded,
  isUtf8Json,
  planHostValidation,
  requestTimeouts,
  SERVER_DRAIN_MS,
  withRequestTimeouts,
} from './host-adapter.shared';
export { keepBodyBytes, utf8JsonParserWith } from './utf8-json.body';

/** The built-in node:http host as 2.0 runs it: every request served without Express (`future.builtInHost`). */
export function createBuiltInHost(options?: ExpressHostAdapterOptions): HostServerAdapter {
  return new NodeHttpHostAdapter(options, BUILT_IN_FLAVOR, { native: true });
}

/** The `http.userContent` listener: static files beside the MCP listener. */
export interface UserContentServer {
  start(mainListener: number | string, bindAddress?: string): Promise<void>;
  stop(drainMs?: number): Promise<void>;
  address(): ReturnType<http.Server['address']> | undefined;
}

/** The SDK's Express host, as `@frontmcp/host-express` re-exports it. */
export interface ExpressHostModule {
  ExpressHostAdapter: new (options?: ExpressHostAdapterOptions) => HostServerAdapter;
  UserContentListener: new (
    options: UserContentOptions,
    refuseClient?: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>,
  ) => UserContentServer;
  DEFAULT_EXPRESS_BODY_LIMIT: string;
}

/** The SDK's Express host and user-content listener; loads Express. */
export function loadExpressHost(): ExpressHostModule {
  return require('#express-host') as ExpressHostModule;
}
