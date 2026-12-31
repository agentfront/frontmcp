import { MCP_ERROR_CODES, PublicMcpError } from './mcp.error';

/**
 * A job or workflow run, or a task continuation, is refused because its owner is a workload whose Workload Identity
 * Provider entry is disabled, pending or removed, or a client acting for itself that is no longer registered as it was.
 * @experimental
 */
export class WorkloadEntryDisabledError extends PublicMcpError {
  readonly mcpErrorCode = MCP_ERROR_CODES.FORBIDDEN;
  /** Why the owner is refused. */
  readonly reason = 'entry_disabled';

  constructor() {
    super(
      'The workload identity provider entry or the client of the owner is disabled or removed (entry_disabled)',
      'WORKLOAD_ENTRY_DISABLED',
      403,
    );
  }

  toJsonRpcError(): { code: number; message: string; data: { reason: string } } {
    return { code: this.mcpErrorCode, message: this.getPublicMessage(), data: { reason: this.reason } };
  }
}
