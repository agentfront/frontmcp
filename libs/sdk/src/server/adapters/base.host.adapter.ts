import { FrontMcpServer } from '../../common';

export abstract class HostServerAdapter extends FrontMcpServer {
  /** Where the host writes the line saying where it listens: the console, until `setStartupLog()` names a logger. */
  protected startupLog: (message: string) => void = (message) => console.log(message);

  /**
   * Write the line saying where the host listens (`MCP HTTP (…) on …`) with `log`. The server passes its
   * logger's `info`, so the line follows `logging` like any other startup message.
   */
  setStartupLog(log: (message: string) => void): void {
    this.startupLog = log;
  }

  /**
   * Prepares the server routes without starting the HTTP listener.
   * Used for serverless deployments (Vercel, AWS Lambda, etc.)
   */
  abstract override prepare(): void;

  /**
   * Returns the underlying HTTP handler for serverless exports.
   */
  abstract override getHandler(): unknown;

  /**
   * Start the server on the specified port or Unix socket path.
   * When a string is provided, the server listens on a Unix socket.
   * When a number is provided, the server listens on a TCP port.
   *
   * @param portOrSocketPath - Port number or Unix socket path
   * @param bindAddress - Optional bind address (e.g., '127.0.0.1', '0.0.0.0')
   */
  abstract override start(portOrSocketPath: number | string, bindAddress?: string): Promise<void> | void;
}

export type HostKit = typeof import('./host-kit');

/** The pieces FrontMCP's HTTP hosts are built from, for a host of your own (`http.hostFactory`); Node only. */
export function hostKit(): HostKit {
  // eslint-disable-next-line @nx/enforce-module-boundaries -- a package import with a browser stub, like #express-host
  return require('#host-kit') as HostKit;
}
