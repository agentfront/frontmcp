// file: libs/sdk/src/channel/sources/job-completion.source.ts

import type { FrontMcpLogger } from '../../common';
import type { ChannelJobCompletionSource } from '../../common/metadata/channel.metadata';
import type { ChannelInstance } from '../channel.instance';

/**
 * Event payload from job completion.
 */
export interface JobCompletionEvent {
  jobName: string;
  jobId: string;
  status: 'success' | 'error' | 'timeout' | 'cancelled';
  durationMs?: number;
  output?: string;
  error?: string;
  attempt?: number;
  /** Session that triggered this job execution (for session-scoped delivery) */
  sessionId?: string;
}

/**
 * Wires a job-completion channel source to a job execution manager emitter.
 *
 * @param channel - The channel instance to push notifications to
 * @param sourceConfig - The job-completion source configuration
 * @param jobEmitterSubscribe - Subscribe function from the job execution manager
 * @param logger - Logger instance
 * @returns Unsubscribe function
 */
export function wireJobCompletionSource(
  channel: ChannelInstance,
  sourceConfig: ChannelJobCompletionSource,
  jobEmitterSubscribe: (cb: (event: JobCompletionEvent) => void) => () => void,
  logger: FrontMcpLogger,
): () => void {
  const filterJobNames = sourceConfig.jobNames;

  return jobEmitterSubscribe((event) => {
    // Apply job name filter if specified
    if (filterJobNames && filterJobNames.length > 0) {
      if (!filterJobNames.includes(event.jobName) && !filterJobNames.includes(event.jobId)) {
        return;
      }
    }

    // Session-scoped: a job's result goes only to the session that ran it. A run with no session
    // (a background or in-process run) is delivered to no one, never broadcast.
    if (!event.sessionId) {
      logger.verbose(
        `Skipping job completion for channel "${channel.name}": no sessionId (prevents cross-session leak)`,
      );
      return;
    }

    logger.verbose(`Job completion event for channel "${channel.name}": job=${event.jobName}, status=${event.status}`);

    channel.handleRaisedEvent(event, event.sessionId).catch((err) => {
      logger.error(`Failed to handle job completion event in channel "${channel.name}"`, { error: err });
    });
  });
}
