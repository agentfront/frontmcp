import { type JobMetadata } from '../metadata';
import { type RawMetadataShape } from '../types';
import { tokenFactory } from './base.tokens';

export const FrontMcpJobTokens = {
  type: tokenFactory.type('job'),
  id: tokenFactory.meta('jobId'),
  name: tokenFactory.meta('jobName'),
  description: tokenFactory.meta('jobDescription'),
  inputSchema: tokenFactory.meta('jobInputSchema'),
  inputJsonSchema: tokenFactory.meta('jobInputJsonSchema'),
  outputSchema: tokenFactory.meta('jobOutputSchema'),
  outputJsonSchema: tokenFactory.meta('jobOutputJsonSchema'),
  timeout: tokenFactory.meta('jobTimeout'),
  cleanup: tokenFactory.meta('jobCleanup'),
  runner: tokenFactory.meta('jobRunner'),
  retry: tokenFactory.meta('jobRetry'),
  tags: tokenFactory.meta('jobTags'),
  labels: tokenFactory.meta('jobLabels'),
  hideFromDiscovery: tokenFactory.meta('jobHideFromDiscovery'),
  permissions: tokenFactory.meta('jobPermissions'),
  metadata: tokenFactory.meta('jobMetadata'),
} as const satisfies RawMetadataShape<JobMetadata, ExtendFrontMcpJobMetadata>;

export const extendedJobMetadata = tokenFactory.meta('extendedJobMetadata');
