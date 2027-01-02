// What a FrontMCP HTTP host is built from (`hostKit()`), for `@frontmcp/host-express` and hosts of your own.
import type * as http from 'node:http';

import type { HostServerAdapter } from './base.host.adapter';
import { type ExpressHostAdapterOptions } from './host-adapter.shared';
import { NodeHttpHostAdapter } from './node-http.host.adapter';

export { applyMachineIdHeader } from '../../ha/ha-headers';
export { UserContentConfigurationError } from '../../errors/transport.errors';
export { createHostValidationMiddleware } from '../middleware/host-validation.middleware';
export { markCorsPreflight } from '../middleware/cors-preflight-mark';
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
export { charsetGate } from './body-charset';
export { keepPeerAddress } from './connection-peers';
export { corsOriginInTime } from './node-http/cors';
export { joinSmallPieces } from './node-http/joined-pieces';
export { pendingBodiesOf } from './pending-bodies';
export { keepBodyBytes, utf8JsonParserWith } from './utf8-json.body';

/** The built-in node:http host: every request served without Express. */
export function createBuiltInHost(options?: ExpressHostAdapterOptions): HostServerAdapter {
  return new NodeHttpHostAdapter(options);
}

/** The `http.userContent` listener of `@frontmcp/host-express`: static files beside the MCP listener. */
export interface UserContentServer {
  start(mainListener: number | string, bindAddress?: string): Promise<void>;
  stop(drainMs?: number): Promise<void>;
  address(): ReturnType<http.Server['address']> | undefined;
}
