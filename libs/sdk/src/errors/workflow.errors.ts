import { InternalMcpError, PublicMcpError } from './mcp.error';

export class WorkflowStepNotFoundError extends InternalMcpError {
  constructor(stepAlias: string) {
    super(`Step "${stepAlias}" has not completed yet or does not exist`, 'WORKFLOW_STEP_NOT_FOUND');
  }
}

/** The run went on past the workflow's `timeout`: it is `timed_out`, and its owner reads why. */
export class WorkflowTimeoutError extends PublicMcpError {
  constructor(workflowName: string, timeoutMs: number) {
    super(`Workflow "${workflowName}" timed out after ${timeoutMs}ms`, 'WORKFLOW_TIMEOUT', 504);
  }
}

export class WorkflowDagValidationError extends InternalMcpError {
  constructor(message: string) {
    super(message, 'WORKFLOW_DAG_VALIDATION');
  }
}

/** An attempt of a step's job ran past its `timeout`. */
export class WorkflowJobTimeoutError extends PublicMcpError {
  constructor(jobName: string, timeoutMs: number) {
    super(`Job "${jobName}" timed out after ${timeoutMs}ms`, 'WORKFLOW_JOB_TIMEOUT', 504);
  }
}

/** Thrown at boot for a workflow trigger the server cannot serve, such as a webhook without a usable secret. */
export class WorkflowTriggerConfigError extends InternalMcpError {
  constructor(workflowName: string, reason: string) {
    super(`Workflow "${workflowName}": ${reason}`, 'INVALID_WORKFLOW_TRIGGER');
  }
}
