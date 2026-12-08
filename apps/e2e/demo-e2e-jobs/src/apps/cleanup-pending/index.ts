import { appendFileSync } from 'node:fs';

import { z } from '@frontmcp/lazy-zod';
import { App, Job, JobContext, type JobPermission } from '@frontmcp/sdk';

/** Any caller may read these runs: each test client is a different anonymous user. */
const anyone: JobPermission[] = [{ action: 'read' }];

/** Append `<tag> <event> <pid>` to the file the test reads. */
function record(tag: string, event: string): void {
  const events = process.env['JOBS_EVENTS_PATH'];
  if (events) appendFileSync(events, `${tag} ${event} ${process.pid}\n`);
}

/** With `CLEANUP_HANG=1` the cleanup never ends, so the test can kill the server during it. */
@Job({
  name: 'owes-cleanup',
  description: 'Runs until it is stopped; its cleanup writes when it starts and ends',
  inputSchema: { tag: z.string() },
  outputSchema: {},
  timeout: 0,
  permissions: anyone,
  cleanup: {
    run: async (job, reason) => {
      const { tag } = job.input as { tag: string };
      record(tag, `cleanup-start:${reason}`);
      if (process.env['CLEANUP_HANG'] === '1') await new Promise<never>(() => undefined);
      record(tag, `cleanup-end:${reason}`);
    },
    timeoutMs: 120_000,
  },
})
export class OwesCleanupJob extends JobContext {
  async execute({ tag }: { tag: string }): Promise<Record<string, never>> {
    record(tag, 'started');
    await new Promise((resolve) => this.signal?.addEventListener('abort', resolve, { once: true }));
    return {};
  }
}

@App({ id: 'cleanup-pending', name: 'Cleanup pending', jobs: [OwesCleanupJob] })
export class CleanupPendingApp {}
