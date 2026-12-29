import { InternalMcpError, PublicMcpError } from './mcp.error';

/** What turns background runs on for a Worker, for the errors of a server that asks for them without it. */
const HOW_TO_RUN_IN_BACKGROUND =
  'Add `runs: {}` to the cloudflare entry of `deployments` in frontmcp.config; or, with createEdgeMcp(), add ' +
  '`runs: {}` to its config, export `mcp.RunDurableObject` as `FrontMcpRun` and bind that class as FRONTMCP_RUNS in ' +
  'wrangler.toml. Set MCP_SESSION_SECRET too.';

/** The server is configured for background runs that this deployment can't start: it does not start. */
export class BackgroundRunsUnavailableError extends InternalMcpError {
  constructor(problem: string, remedy = HOW_TO_RUN_IN_BACKGROUND) {
    super(`${problem} ${remedy}`, 'BACKGROUND_RUNS_UNAVAILABLE');
  }
}

/** A run could not be handed over to where it runs, so nothing runs; why is for the server's log only. */
export class BackgroundRunNotStartedError extends PublicMcpError {
  constructor(private readonly reason: string) {
    super('The background run could not be started', 'BACKGROUND_RUN_NOT_STARTED', 503, undefined, {
      say: 'Call again in a moment',
    });
  }

  override getInternalMessage(): string {
    return `${this.message}: ${this.reason}`;
  }
}

/** What a background run keeps of its caller is over the limit: nothing was started. */
export class BackgroundRunTooLargeError extends PublicMcpError {
  constructor(length: number, limit: number) {
    super(
      `The caller of this background run takes ${length} characters to keep until it starts, and at most ${limit} fit`,
      'BACKGROUND_RUN_TOO_LARGE',
      413,
      undefined,
      { say: 'Call with a smaller access token, or answer the questions of the call in the task instead' },
    );
  }
}
