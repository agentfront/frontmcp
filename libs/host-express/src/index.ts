import type { FrontMcpServer, HttpOptionsInterface } from '@frontmcp/sdk';

import { ExpressHostAdapter, type ExpressHostAdapterOptions } from './express.host.adapter';

export { DEFAULT_EXPRESS_BODY_LIMIT, ExpressHostAdapter, type ExpressHostAdapterOptions } from './express.host.adapter';
export { UserContentListener } from './user-content.listener';

/**
 * An `http.hostFactory` that serves the server on the Express host, with the options FrontMCP resolves for its
 * built-in host (CORS, security, limits, timeouts) and `overrides` on top.
 */
export function expressHost(overrides?: ExpressHostAdapterOptions) {
  return (_config: HttpOptionsInterface, hostOptions?: ExpressHostAdapterOptions): FrontMcpServer =>
    new ExpressHostAdapter({ ...hostOptions, ...overrides });
}
