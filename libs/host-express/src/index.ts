import { hostKit, type FrontMcpServer, type HostAdapterOptions, type HttpOptionsInterface } from '@frontmcp/sdk';

// In 1.x the Express host is the SDK's own; 2.0 moves its code here (#1582).
const expressHostModule = hostKit().loadExpressHost();

/** The Express host: Express middleware and routes, and the Express app from `getHandler()`. */
export const ExpressHostAdapter = expressHostModule.ExpressHostAdapter;
export type ExpressHostAdapter = InstanceType<typeof ExpressHostAdapter>;

/** The `http.userContent` listener, which serves files through Express. */
export const UserContentListener = expressHostModule.UserContentListener;
export type UserContentListener = InstanceType<typeof UserContentListener>;

/** The request body limit of the Express host when `http.bodyLimit` is not set. */
export const DEFAULT_EXPRESS_BODY_LIMIT = expressHostModule.DEFAULT_EXPRESS_BODY_LIMIT;

export type ExpressHostAdapterOptions = HostAdapterOptions;

/**
 * An `http.hostFactory` that serves the server on the Express host, with the options FrontMCP resolves for its
 * built-in host (CORS, security, limits, timeouts) and `overrides` on top.
 */
export function expressHost(overrides?: ExpressHostAdapterOptions) {
  return (_config: HttpOptionsInterface, hostOptions?: ExpressHostAdapterOptions): FrontMcpServer =>
    new ExpressHostAdapter({ ...hostOptions, ...overrides });
}
