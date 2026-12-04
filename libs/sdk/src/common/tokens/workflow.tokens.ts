import { type WorkflowMetadata } from '../metadata';
import { type RawMetadataShape } from '../types';
import { tokenFactory } from './base.tokens';

export const FrontMcpWorkflowTokens = {
  type: tokenFactory.type('workflow'),
  id: tokenFactory.meta('workflowId'),
  name: tokenFactory.meta('workflowName'),
  description: tokenFactory.meta('workflowDescription'),
  steps: tokenFactory.meta('workflowSteps'),
  trigger: tokenFactory.meta('workflowTrigger'),
  webhook: tokenFactory.meta('workflowWebhook'),
  event: tokenFactory.meta('workflowEvent'),
  schedule: tokenFactory.meta('workflowSchedule'),
  runner: tokenFactory.meta('workflowRunner'),
  timeout: tokenFactory.meta('workflowTimeout'),
  maxConcurrency: tokenFactory.meta('workflowMaxConcurrency'),
  startStepsWhenReady: tokenFactory.meta('workflowStartStepsWhenReady'),
  tags: tokenFactory.meta('workflowTags'),
  labels: tokenFactory.meta('workflowLabels'),
  hideFromDiscovery: tokenFactory.meta('workflowHideFromDiscovery'),
  permissions: tokenFactory.meta('workflowPermissions'),
  inputSchema: tokenFactory.meta('workflowInputSchema'),
  outputSchema: tokenFactory.meta('workflowOutputSchema'),
  metadata: tokenFactory.meta('workflowMetadata'),
} as const satisfies RawMetadataShape<WorkflowMetadata, ExtendFrontMcpWorkflowMetadata>;

export const extendedWorkflowMetadata = tokenFactory.meta('extendedWorkflowMetadata');
