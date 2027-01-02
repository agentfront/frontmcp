---
name: create-job
description: Create long-running background jobs with retry policies, timeouts, cancellation, cleanup, progress tracking, permissions, and runners (inline, worker thread, or a detached process that outlives the server)
---

# Creating Jobs

Jobs are long-running background tasks with built-in retry policies, progress tracking, and permission controls. Unlike tools (which execute synchronously within a request), jobs run asynchronously and persist their state across retries and restarts.

## When to Use This Skill

### Must Use

- Running work that takes longer than a request cycle (ETL pipelines, large imports)
- Tasks that need automatic retry with exponential backoff on failure
- Background operations that must track and report progress over time

### Recommended

- Operations requiring permission controls (role-based, scope-based access)
- Work that must persist state across retries and server restarts

### Skip When

- The work completes in a few seconds and needs no retry or progress tracking (see `create-tool`)
- You need to expose read-only data at a URI (see `create-resource`)
- The task requires autonomous LLM reasoning rather than a deterministic pipeline (see `create-agent`)
- The work runs on a schedule (an interval or a cron) rather than when a client asks: a job has no schedule (see
  `create-duty`)

> **Decision:** Use this skill when you need a long-running background task with retry policies, progress tracking, or permission controls.

## Class-Based Pattern

Create a class extending `JobContext<In, Out>` and implement the `execute(input: In): Promise<Out>` method. The `@Job` decorator requires `name`, `inputSchema`, and `outputSchema`.

### JobMetadata Fields

| Field          | Type                                 | Required | Default                            | Description                                                                                                                       |
| -------------- | ------------------------------------ | -------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `name`         | `string`                             | Yes      | --                                 | Unique job name                                                                                                                   |
| `inputSchema`  | `EntrySchema`                        | Yes      | --                                 | Zod raw shape, any Standard Schema (Valibot, ArkType, ...) or a JSON Schema object                                                |
| `outputSchema` | `ZodRawShape \| ZodType`             | Yes      | --                                 | Zod schema or raw shape, any Standard Schema or a JSON Schema object                                                              |
| `description`  | `string`                             | No       | --                                 | Human-readable description                                                                                                        |
| `timeout`      | `number`                             | No       | `jobs.defaultTimeoutMs` (`300000`) | How long one attempt may run, in ms; the run ends as `timed_out` when its last attempt did. `0` = no limit                        |
| `cleanup`      | `JobCleanup \| { run, timeoutMs? }`  | No       | --                                 | Runs when an attempt is interrupted, times out or is cancelled (see [Timeouts, Cancel and Cleanup](#timeouts-cancel-and-cleanup)) |
| `runner`       | `'inline' \| 'worker' \| 'detached'` | No       | `jobs.runner` (`'inline'`)         | Where the attempts run (see [Runners](#runners))                                                                                  |
| `retry`        | `RetryPolicy`                        | No       | --                                 | Retry configuration (see below)                                                                                                   |
| `tags`         | `string[]`                           | No       | --                                 | Categorization tags                                                                                                               |
| `labels`       | `Record<string, string>`             | No       | --                                 | Key-value labels for filtering                                                                                                    |
| `permissions`  | `JobPermission[]`                    | No       | --                                 | Array of permission rules. Multiple rules may target the same action; all matching rules must pass                                |

### Basic Example

```typescript
import { Job, JobContext, z } from '@frontmcp/sdk';

@Job({
  name: 'generate-report',
  description: 'Generate a PDF report from data',
  inputSchema: {
    reportType: z.enum(['sales', 'inventory', 'users']).describe('Type of report'),
    dateRange: z.object({
      from: z.string().describe('Start date (ISO 8601)'),
      to: z.string().describe('End date (ISO 8601)'),
    }),
    format: z.enum(['pdf', 'csv']).default('pdf').describe('Output format'),
  },
  outputSchema: {
    url: z.string().url(),
    pageCount: z.number().int(),
    generatedAt: z.string(),
  },
  timeout: 120000,
})
class GenerateReportJob extends JobContext {
  async execute(input: {
    reportType: 'sales' | 'inventory' | 'users';
    dateRange: { from: string; to: string };
    format: 'pdf' | 'csv';
  }) {
    this.log(`Starting ${input.reportType} report generation`);

    this.progress(10, 100, 'Fetching data');
    const data = await this.fetchReportData(input.reportType, input.dateRange);

    this.progress(50, 100, 'Generating document');
    const document = await this.buildDocument(data, input.format);

    this.progress(90, 100, 'Uploading');
    const url = await this.uploadDocument(document);

    this.progress(100, 100, 'Complete');
    return {
      url,
      pageCount: document.pages,
      generatedAt: new Date().toISOString(),
    };
  }

  private async fetchReportData(type: string, range: { from: string; to: string }) {
    return { rows: [], count: 0 };
  }
  private async buildDocument(data: unknown, format: string) {
    return { pages: 5, buffer: Buffer.alloc(0) };
  }
  private async uploadDocument(doc: { buffer: Buffer }) {
    return 'https://storage.example.com/reports/report-001.pdf';
  }
}
```

## JobContext Methods and Properties

`JobContext` extends `ExecutionContextBase` and adds job-specific capabilities:

### Methods

- `execute(input: In): Promise<Out>` -- the main method you implement. Receives validated input, must return a value matching `outputSchema`: a result that doesn't fails the run with `INVALID_OUTPUT` (not retried, since `execute()` already ran and a retry would repeat its side effects), and fields the schema doesn't declare are stripped.
- `this.progress(pct: number, total?: number, msg?: string)` -- report progress. `pct` is the current value, `total` is the maximum (default 100), `msg` is an optional status message. It is kept on the run record (`progress` in `get_job_status` and on `job://runs/{runId}`, whose subscribers are told), and for a run `execute_job` runs inline it is sent to the caller as a `notifications/progress` under the progress token the call sent (`_meta.progressToken`); a call without one, and a background run, get no notification.
- `this.log(message: string)` -- append a log entry to the job's log. Kept on the run (`logs` in `get_job_status` and `job://runs/{runId}`) while the job runs (written every 500 ms at most), when it fails, and across the attempts of a retried run.
- `this.respond(value: Out)` -- end the run with `value` as the job's result (checked against `outputSchema` like a returned one). Alternatively, return the value from `execute()`.
- `this.getLogs(): string[]` -- retrieve all log entries recorded so far.
- `this.get(token)` -- resolve a dependency from DI (throws if not found).
- `this.tryGet(token)` -- resolve a dependency from DI (returns `undefined` if not found).
- `this.fail(err)` -- abort execution, triggers error flow (never returns).
- `this.mark(stage)` -- set the active execution stage for debugging/tracking.
- `this.fetch(input, init?)` -- HTTP fetch with context propagation.

### Properties

- `this.attempt` -- the current attempt number (1-based). On the first run, `this.attempt` is `1`. On the first retry, it is `2`, and so on (up to 1.9.1 it was always `1`).
- `this.get(token)` -- a job declared on an `@App` resolves that app's providers, as the app's tools do (up to 1.9.1 it saw only the server's).
- `this.context`, `this.remember`, `this.featureFlags` and other CONTEXT-scoped providers -- a job started by `execute_job` or `execute_workflow` runs with the caller's request context; a background run gets its own copy (same session, auth and trace, no transport), or a fresh context for the passed auth when the caller had none. Up to 1.9.1 they threw inside a job.
- `this.input` -- the validated input object.
- `this.signal` -- an `AbortSignal` aborted when the attempt stops before it finishes; `signal.reason` says why: `JobTimeoutError` (its `timeout`), `JobCancelledError` (`cancel_job`), `JobInterruptedError` (the server shut down), `JobAdmissionLostError` (its machine-wide admission slot was lost, see [Admission](#admission)), or a workflow step's `WorkflowJobTimeoutError`. `this.fetch()` is aborted with it. The run ends at once, but `execute()` itself is not stopped, so a long job should pass the signal on or check it, and undo what it leaves in its `cleanup`. Up to 1.10 it was `undefined` outside a workflow step.
- `this.metadata` -- job metadata from the decorator.
- `this.scope` -- the current scope instance.

## Retry Configuration

Configure automatic retries with exponential backoff using the `retry` field.

**What is retried.** A failed attempt is retried while `maxAttempts` leaves attempts, unless it failed with a `PublicMcpError` (or a subclass), which another attempt would only repeat: input that doesn't match the `inputSchema` (`INVALID_INPUT`, with the issues and no stack, before `execute()` runs), a permission denial, a cancel, a shutdown, an admission refusal, or an error the job throws on purpose (`this.fail(new PublicMcpError(...))`). A result that fails `outputSchema` (`INVALID_OUTPUT`) is not retried either. A timeout (`JOB_TIMEOUT`) and any other error are, and so are three public errors that say the server was not ready: `ENTRY_UPDATING`, `SKILL_BUNDLE_NOT_LOADED`, and `LAZY_APP_LOAD_FAILED` with `retryable: true`. Each attempt runs the job again from the top, so what it did before the error is done twice. A failed `this.callTool()` (`CALLED_TOOL_FAILED`) is judged by the error of the innermost tool that failed, through tools calling tools. A workflow step follows the same rules. Up to 1.11.2 bad input failed with `TOOL_EXECUTION_ERROR` and the raw `ZodError` with its stack, and was retried, as was a `PublicMcpError`.

### RetryPolicy Fields

| Field               | Type     | Default | Description                                          |
| ------------------- | -------- | ------- | ---------------------------------------------------- |
| `maxAttempts`       | `number` | `3`     | Total number of attempts (including the initial run) |
| `backoffMs`         | `number` | `1000`  | Initial delay before the first retry in milliseconds |
| `backoffMultiplier` | `number` | `2`     | Multiplier applied to backoff after each retry       |
| `maxBackoffMs`      | `number` | `60000` | Maximum backoff duration in milliseconds             |

### Example with Retry

```typescript
@Job({
  name: 'sync-external-api',
  description: 'Synchronize data from an external API',
  inputSchema: {
    endpoint: z.string().url().describe('API endpoint to sync from'),
    batchSize: z.number().int().min(1).max(1000).default(100),
  },
  outputSchema: {
    synced: z.number().int(),
    errors: z.number().int(),
  },
  timeout: 600000, // 10 minutes
  retry: {
    maxAttempts: 5,
    backoffMs: 2000,
    backoffMultiplier: 2,
    maxBackoffMs: 60000,
  },
})
class SyncExternalApiJob extends JobContext {
  async execute(input: { endpoint: string; batchSize: number }) {
    this.log(`Attempt ${this.attempt}: syncing from ${input.endpoint}`);

    const response = await this.fetch(input.endpoint);
    if (!response.ok) {
      this.fail(new Error(`API returned ${response.status}`));
    }

    const data = await response.json();
    let synced = 0;
    let errors = 0;

    for (let i = 0; i < data.items.length; i += input.batchSize) {
      const batch = data.items.slice(i, i + input.batchSize);
      this.progress(i, data.items.length, `Processing batch ${Math.floor(i / input.batchSize) + 1}`);

      try {
        await this.processBatch(batch);
        synced += batch.length;
      } catch (err) {
        errors += batch.length;
        this.log(`Batch error: ${err}`);
      }
    }

    return { synced, errors };
  }

  private async processBatch(batch: unknown[]) {
    // process batch
  }
}
```

With this configuration (`maxAttempts: 5`), if the job fails:

- Attempt 1: immediate execution
- Attempt 2: retry after 2000ms (2s)
- Attempt 3: retry after 4000ms (4s)
- Attempt 4: retry after 8000ms (8s)
- Attempt 5: retry after 16000ms (16s)

The backoff is capped at `maxBackoffMs` (60000ms), so no delay exceeds 60 seconds.

> **Default:** when you omit `retry`, the job is tried once, and so is a workflow step that runs it (unless the step sets its own `retry`). A `retry` that omits fields uses `maxAttempts: 3`, `backoffMs: 1000`, `backoffMultiplier: 2`, `maxBackoffMs: 60000` -- i.e., the initial run plus two retries (at ~1s and ~2s). Up to 1.11.2 a workflow step whose job had no `retry` was tried 3 times.

## Progress Tracking

Use `this.progress(pct, total?, msg?)` to report job progress. The last report is kept on the run (`progress: { progress, total, message }`), so `job://runs/{runId}` shows it and its subscribers get `notifications/resources/updated`; `get_job_status` returns it too. For a run `execute_job` runs inline, it is also sent to the caller as a `notifications/progress` under the call's `_meta.progressToken` (on the call's own stream for a 2026-07-28 client); a call without a progress token, and a background run, whose call has ended, get no notification. `this.runId` is the run's `runId` (a workflow step's is its workflow run's).

```typescript
@Job({
  name: 'import-csv',
  description: 'Import records from a CSV file',
  inputSchema: {
    fileUrl: z.string().url(),
    tableName: z.string(),
  },
  outputSchema: {
    imported: z.number().int(),
    skipped: z.number().int(),
  },
})
class ImportCsvJob extends JobContext {
  async execute(input: { fileUrl: string; tableName: string }) {
    this.progress(0, 100, 'Downloading file');
    const rows = await this.downloadAndParse(input.fileUrl);

    let imported = 0;
    let skipped = 0;

    for (let i = 0; i < rows.length; i++) {
      this.progress(i + 1, rows.length, `Importing row ${i + 1} of ${rows.length}`);

      try {
        await this.insertRow(input.tableName, rows[i]);
        imported++;
      } catch {
        skipped++;
      }
    }

    this.log(`Import complete: ${imported} imported, ${skipped} skipped`);
    return { imported, skipped };
  }

  private async downloadAndParse(url: string) {
    return [];
  }
  private async insertRow(table: string, row: unknown) {
    /* insert */
  }
}
```

## Timeouts, Cancel and Cleanup

**Timeouts.** Each attempt may run `timeout` ms (the job's own, else `jobs.defaultTimeoutMs`, default `300000`; `0` turns it off). A workflow step takes its own `timeout`, else its job's, else `jobs.defaultTimeoutMs`, with `0` meaning no limit there too. A timeout, a cleanup's `timeoutMs` or `jobs.defaultTimeoutMs` above 2147483647 ms (about 24.8 days, the longest timer Node.js keeps) is refused where it is declared. Past it the attempt is aborted with `JobTimeoutError` (code `JOB_TIMEOUT`): `this.signal` aborts, the job's `cleanup` runs, and the attempt fails. A timeout is retried when `retry` leaves attempts; a run whose last attempt timed out ends as `timed_out`. Up to 1.10 a plain `execute_job` had no timeout at all, although the 5-minute default was documented (only workflow steps applied it): a job that runs longer now sets its own `timeout`, or `0` for none, or the server sets `jobs.defaultTimeoutMs`. The timer starts when `execute()` does, so time spent waiting for [admission](#admission) does not count. It also bounds the check of the result against `outputSchema`, and of an answer a hook gave, which an asynchronous validator can make wait (a check that ends after the timeout fails the attempt too, though a synchronous validator gave its value); a cancel or a shutdown stops those checks with its own reason, and the job's `cleanup` runs once before the attempt fails or is retried. The abort does not stop `execute()`: an attempt that ignores `this.signal` keeps running after its run moved on (a retry can start beside it), its result is dropped, and what it reports with `this.progress()` is no longer kept on the run.

**Cancel.** `cancel_job({ runId })` cancels a job run or a workflow run. It writes the cancel to the job store first, where every process sharing the store reads it, marks the run `cancelled`, and then aborts the run's `this.signal` with `JobCancelledError` (code `JOB_CANCELLED`). A workflow run starts no more steps, and the attempts of its running steps are aborted the same way (see `create-workflow`); up to 1.13 a workflow run could not be cancelled (`JOB_RUN_NOT_CANCELLABLE`). A run in another process is aborted within about a second, when that process next reads the store. A cancelled run is never retried, and an inline `execute_job` that is cancelled fails with `JOB_CANCELLED`. Once a cancel is written, the run stays `cancelled` however its attempt ends after it, in this process or another one. Every write to a run, from its start to its end, is made only while the run is unfinished, in one atomic step of a store that has `updateUnfinishedRun` (the SQLite, Redis and memory stores do): a cancel from another process is never overwritten, a run cancelled as it starts never starts, and when a cancel and an attempt that completes race, the first to land is the run's end and a cancel that lands second is refused with `JOB_RUN_FINISHED`. A job store of your own without `updateUnfinishedRun` is read, then written, so a cancel that lands in between can be lost: implement it, as an atomic compare-and-set that writes only while the run's state is not finished. The caller who started the run may cancel it, and so may a caller who passes the job's `delete` rule (see [Permissions](#permissions)); for anyone else the run reads as unknown. Refusals carry a remedy:

| Code                | When                                         | Remedy                                                       |
| ------------------- | -------------------------------------------- | ------------------------------------------------------------ |
| `JOB_RUN_NOT_FOUND` | Unknown run, or one the caller may not touch | Use a `runId` `execute_job` or `execute_workflow` returned   |
| `JOB_RUN_FINISHED`  | The run already ended                        | `get_job_status` (or `get_workflow_status`) with the `runId` |

**Cleanup.** `@Job({ cleanup })` runs when an attempt is interrupted (`'interrupt'`: the server shut down), times out (`'timeout'`) or is cancelled (`'cancel'`), after `this.signal` aborted, with the attempt's instance. It never runs for an attempt that ends on its own. It has its own time limit (3000 ms, or `{ run, timeoutMs }`), and a cleanup that throws or outlasts it is logged without changing how the run ends. At shutdown every active run is interrupted, runs its cleanup and ends as `interrupted` before the stores close; the shutdown waits for them at most `lifecycle.shutdownHookTimeoutMs` (default 3000 ms), however long a cleanup's own limit is. A run whose answer `finalize` already settled is not interrupted: while a hook after it (an `Around('finalize')` hook after `await next()`) still holds the answer, the shutdown waits for the hook, records the answer it gives (a replacement checked against the `outputSchema` as usual) and starts no retry; when the hook outlasts that limit, the answer `finalize` settled is recorded as `completed` before the stores close, so the caller reads it from the run (`get_job_status`, `job://runs/<runId>`) and the next server does not take the run for interrupted. No cleanup runs for such a run.

```typescript
import { Job, JobContext, z, type JobCleanup } from '@frontmcp/sdk';

declare function removeDirectory(dir: string): Promise<void>;
declare function runBuild(dir: string, options: { signal?: AbortSignal }): Promise<void>;

const removeWorkspace: JobCleanup = async (job, reason) => {
  const { dir } = job.input as { dir: string };
  await removeDirectory(dir); // e.g. kill child processes, delete temp files
  console.warn(`build in ${dir} stopped: ${reason}`);
};

@Job({
  name: 'build-project',
  inputSchema: { dir: z.string() },
  outputSchema: { ok: z.boolean() },
  timeout: 600_000, // 10 minutes per attempt
  cleanup: { run: removeWorkspace, timeoutMs: 10_000 },
})
class BuildProjectJob extends JobContext {
  async execute({ dir }: { dir: string }) {
    await runBuild(dir, { signal: this.signal }); // pass the signal to cancellable work
    return { ok: true };
  }
}
```

## Admission

`@FrontMcp({ jobs: { enabled: true, admission: { concurrency, memoryMb, maxWaitMs, scope } } })` bounds when job attempts (and workflow steps) start, in this process by default: at most `concurrency` run at once, and each claims `memoryMb` of the memory the process may still use (`process.availableMemory()`: the free system memory, or what is left under a container's memory limit), so one starts only once that much is available beyond what the running ones claimed. Waiting attempts start in the order they arrived. One that waits `maxWaitMs` (default `600000`) is refused with `JobAdmissionTimeoutError` (code `JOB_ADMISSION_TIMEOUT`, with a remedy) and not retried: an inline call fails with it, and a background run ends as `failed`. A cancel or shutdown stops the wait. An attempt frees its slot when it ends, however it ends; an attempt aborted by a timeout or a cancel ends at once, so a job that ignores `this.signal` keeps running outside the limits. Admission is the `admit` stage of `jobs:execute-job`, so a hook can observe or replace it.

```typescript
@FrontMcp({
  info: { name: 'ci-server', version: '1.0.0' },
  apps: [CiApp],
  jobs: { enabled: true, admission: { concurrency: 2, memoryMb: 2_048, maxWaitMs: 600_000 } },
})
class CiServer {}
```

**Machine-wide admission.** `scope: 'machine'` (since 1.14; the default is `'process'`, and `'machine'` with a Cloudflare store) counts the attempts of every process on this machine that shares the job store: the servers on it and their [detached](#runners) runners, which each run in a process of their own and otherwise have budgets of their own. Each running attempt holds a lease in the job store, in one list per machine (keyed by its hostname), renewed every 10 s and ending 30 s after its process stopped renewing it, so a process that died frees its slots within 30 s. A process takes a slot by changing that list in one atomic step of the store (a script on one key in Redis), only when the unexpired leases leave room for it: at most `concurrency` attempts run at once on the machine, and one starts only once `memoryMb` is available beyond what the running ones (in every process) claimed. An attempt whose lease is gone, or would end before the next renewal while the renewals fail, is stopped as a cancel stops it, its `cleanup` run with reason `'interrupt'`, and fails with `JobAdmissionLostError` (code `JOB_ADMISSION_LOST`), which is not retried. A process's own attempts wait in the order they arrived; across processes the order is not kept, and a waiting attempt checks the store every 250 ms (every second in a Cloudflare store). The store is the jobs store (`jobs.store.sqlite`, a top-level `sqlite`, or Redis, where the hostname keeps machines apart); with a memory store it bounds only the process, with a startup warning. A store that can't be read, or doesn't answer, keeps an attempt waiting, logged, until `maxWaitMs` or a cancel; a slot its late answer took is freed at once. What the store said goes to the server's log only: an attempt refused after such a wait reads `the job store did not answer`. A stored lease that claims to end later than a lease lasts (30 s after its last renewal, plus a few seconds), or that has no id or end, is not one a process on the machine wrote, and holds no slot. A job store of your own keeps the leases with `readLeases(key)` and `swapLeases(key, expected, next, ttlSeconds)`, which writes `next` only while `key` holds `expected` (`''` for none) in one atomic step.

```typescript
jobs: {
  enabled: true,
  store: { sqlite: { path: '~/.my-server/jobs.db' } },
  runner: 'detached',
  admission: { concurrency: 2, memoryMb: 4_096, scope: 'machine' }, // two builds at once on this machine
}
```

A custom host that builds its own `JobExecutionManager` passes the same limits as a `JobAdmission`, and uses `jobRunUri()` and `mayAccessRun()` to build a run's resource URI and check who may read or cancel it, the way the built-in job tools do. All three are exported from `@frontmcp/sdk`:

```typescript
import { JobAdmission, JobExecutionManager, jobRunUri, mayAccessRun } from '@frontmcp/sdk';

const manager = new JobExecutionManager(store, logger, notify, scope, {
  admission: new JobAdmission({ concurrency: 2, memoryMb: 2_048 }),
});

if (await mayAccessRun(scope, run, 'read', authInfo)) return jobRunUri(run.runId); // 'job://runs/<runId>'
```

## Run Handle and `job://runs/{runId}`

`execute_job` answers with `{ runId, state, uri }` (and `runToken` for an anonymous caller, see below); a background run answers at once with `state: 'pending'` and `uri: 'job://runs/<runId>'`. Reading that resource returns the run as JSON (`runId`, `jobName`, `state`, `attempt`, `maxAttempts`, `startedAt`, `completedAt`, `updatedAt`, `revision`, `progress`, `result`, `error`, `logs`); `resources/subscribe` to it, and every write this process makes to the run (state changes and `this.progress()` reports) sends `notifications/resources/updated`. The same owner and `read` rule as `get_job_status` decide who may read it; a run the caller may not read reads as not found. Run states: `pending`, `running`, `retrying` (it waits for its next attempt, which runs as `running`), then `completed`, `failed`, `cancelled`, `timed_out` or `interrupted`. Each write bumps the record's `revision` and stamps `updatedAt`.

**Run tokens.** An anonymous caller (no signed-in user, or an `anon:` subject) has no stable identity: under protocol 2026-07-28 each request is a new anonymous caller. So `execute_job` and `execute_workflow` answer such a caller with a `runToken` (`frun_` and 43 random base64url characters) besides the `runId`. It is answered once, at start, and never again: keep it secret, as whoever holds it may read and cancel the run. Pass it to `get_job_status`, `get_workflow_status` or `cancel_job` as `runToken` to read or cancel that run. The run keeps only the token's SHA-256, compared in constant time, so the job store never holds the token itself, and `runToken` is a credential name the call recorder redacts. A signed-in caller gets no token: its subject already proves the run is its own. `job://runs/{runId}` takes no token: an anonymous caller reads it only within its own session.

## Runners

`@Job({ runner })`, or `@FrontMcp({ jobs: { enabled: true, runner } })` for the jobs that set none, picks where a job's attempts run. Any other value fails the decorator (`runner must be 'inline', 'worker' or 'detached'`).

| Runner     | Where `execute()` runs                                  | Use for                                                                  |
| ---------- | ------------------------------------------------------- | ------------------------------------------------------------------------ |
| `inline`   | The server's event loop (the default)                   | Jobs that wait on I/O and use providers                                  |
| `worker`   | A worker thread of the server's offload pool            | CPU-heavy jobs that would block the server                               |
| `detached` | A process of its own that outlives the server's process | Work that must finish after a restart, a deploy or a crash of the server |

**`worker`.** The `jobs:execute-job` flow (permissions, admission, timeout, `cleanup`, the run record) stays on the main thread; only `execute()` moves to a worker of the offload pool (see `offload-cpu-work`), which imports the module that declares the job. The same rules as `this.offload()` apply: the worker has no DI container, scope or request context (`this.get()` and `this.scope` throw `ProviderNotAvailableError`), the worker's environment holds only `offload.env`, and the input and output cross by structured clone. `this.log()` lines reach the run as they do inline, and the latest `this.progress()` is kept on the run every 500 ms at most (and before the outcome), however often the worker reports. A timeout, a cancel or a shutdown terminates the worker, so `execute()` really stops; `this.signal` is not available inside the worker, and `cleanup` runs on the main thread. A bundle that inlines `@frontmcp/sdk` (SEA, `mcpb`, `lambda`, `vercel`) has no module to import and refuses the call with `InvalidOffloadCallError`.

**`detached`.** `execute_job` answers at once with `{ runId, state: 'pending', uri }`, whatever `background` says, and the server starts a process for the run with `spawnOwned`: the server's own command again (`process.execPath`, its `execArgv` without `--inspect`, `--inspect-brk` or `--inspect-wait`, its entry and arguments) in a process group of its own, so stopping the server's group spares it. That process boots the server's config with no transport, no `onReady()` and no service channel connection, runs the run through the same `jobs:execute-job` flow, then exits. With `jobs: { detached: { boot: 'app' } }` (since 1.14; the default is `'server'`) it boots only the apps the run needs: the app that declares its job (or a workflow's, and its steps' jobs'), with the server-level providers and plugins. When one of them is on no app declared as a class (an app loaded from a package), it boots the whole config. Hooks and plugins of the apps it leaves out don't apply in the runner. The run lives in the job store:

- The runner writes its pid and keeps a heartbeat key in the store (renewed every second, expiring after 30 s by the store's own TTL, so a job that blocks its runner's event loop for less than that is not taken for gone). The progress it reports is written every 500 ms at most; state changes are written at once.
- The run survives the server: a server killed or restarted mid-run leaves it running, and its result lands in the store. Any server on that store reads it (`get_job_status`, `job://runs/{runId}`) and cancels it with `cancel_job`; the runner reads the cancel within 500 ms, aborts `this.signal` and runs `cleanup` itself. A server watches the detached runs it knows of every second, so its `job://runs/{runId}` subscribers and `job-completion` channels hear about them.
- **Runs whose runner is gone.** A server that boots reads the store for runs left `pending`, `running` or `retrying`, and once more 30 seconds later. Since 2.0 a run is also checked by whoever reads it (`get_job_status`, `get_workflow_status`, `job://runs/{runId}`), on every store. Since 2.0 a run is known only to the server that started it, by its `info.name` (`serverName` in the run record): servers of other names that share the store leave it alone. An earlier version does not read that name, so update all servers on a shared store together. A run an earlier version stored names no server and is settled by whichever server finds it. A run whose runner is gone (its heartbeat expired, 30 seconds after the last one, and its pid does not run on this host, so a runner on this host whose event loop is busy is not taken for gone; for a detached runner that the server started itself, the end of its process is enough) ends `interrupted` (`JOB_INTERRUPTED`, `its runner is gone`) and its job's `cleanup` runs in that server with reason `'interrupt'`; one process settles each run, however many look at once. Up to 1.15 the pid alone decided on the runner's host, which took the runs of a live machine with the same host name for gone. A detached run whose runner never took it over ends `failed` with `JOB_RUNNER_BOOT_FAILED`, as does one whose runner could not boot (it writes the failure itself). The run's owner reads that the runner did not start; why (a spawn error, a boot error) is in the server's log, or printed by the runner, never in the run. A run whose runner is alive is watched until it ends. Inline runs of another live server are left alone. A run another process ended this way keeps that end, however its attempt finishes later, and a runner still alive (a server on another host took it for gone while its event loop was blocked for more than 30 s) aborts its attempt at its next read of the store (every 500 ms; a second for a server's inline run) and runs its `cleanup`.
- **Owed cleanup (2.0).** The server that ends such a run writes the run's end and a `cleanupPending` mark (the process running the cleanup, and since when) in one write, and removes the mark when the cleanup ends, also when it throws, outlasts its limit or cannot run. A server that crashes or is killed during the cleanup leaves the mark in the store: the next server that reconciles finds that process gone (judged as a runner is, above) and runs the cleanup, with `'cancel'` for a cancelled run and `'interrupt'` otherwise, once however many servers reconcile at once. A shutdown that ends before such a cleanup leaves the mark too. With the memory store the mark ends with the process. A server takes a gone process's cleanup over by swapping the stored mark for its own only while the mark still names that process, so a crash before or after the swap leaves the cleanup to the next server, and a mark removed or taken over in the meantime is skipped. A job store of your own does this in one atomic step with `swapCleanupPending(runId, expected, next)`; without it the mark is read, then written, and two servers that reconcile at once can both run the cleanup.
- **What the runner gets.** The server's environment (it boots the same providers), its argv, `FRONTMCP_RUN_JOB_ID` and the owner tag; the run's input from the store. Nothing of the caller: no access token, headers or session, so `this.auth` is empty in a detached attempt. A job with `execute` permissions cannot run detached, since its attempts would check credentials the runner never receives.
- **Limits.** A server holds at most `jobs.detached.maxRuns` detached runs (jobs and workflows) at once, until each ends (default twice the CPUs, at least 4), and `jobs.detached.maxRunsPerCaller` of one caller, by its subject or, without one, its session (default 4); with `jobs.admission.scope: 'machine'` it holds at most the admission's `concurrency`, as more would each wait for a slot in a process of their own. A call past a limit is refused at once with `JobRunnerBusyError` (`JOB_RUNNER_BUSY`, status 429, with a remedy), and nothing of it exists: no run record, no process. Up to 1.13 every call started a process. A runner process that can't be started at all refuses the call with `JOB_RUNNER_BOOT_FAILED`.
- **Requirements.** A Node server started from its entry (`node dist/main.js`, `frontmcp dev`, a stdio server, a socket daemon) whose entry declares the server with `@FrontMcp` or calls `FrontMcpInstance.bootstrap()`, `runStdio()`, `runUnixSocket()` or `runShared()` (the shared local server, and the server a shared session runs in its own process; since 1.14), and a store other processes share (`jobs.store.sqlite`, a top-level `sqlite`, or Redis). The runner runs that entry again, so code the entry runs before it starts the server runs in the runner too. At boot, a detached job on an edge or browser runtime, on a serverless deployment, or with `execute` permissions fails startup with `JobRunnerUnavailableError` (`JOB_RUNNER_UNAVAILABLE`, with a remedy). To keep such a job restricted, turn its `execute` rules into `create` rules: a `create` rule is checked once, with the caller's credentials, when the run is submitted. Dropping the `execute` rules instead leaves the job open to every caller. A server created any other way (`create()`, `createDirect()`, `connect()`, the generated CLI, `createForGraph()`, a handler) or a memory store refuses the run itself with the same code.
- `jobs.admission` bounds the attempts of one process by default, and each detached run is a process of its own: only `admission.scope: 'machine'` bounds how many detached runs run at once on the machine, and it also caps the detached runs a server starts at its `concurrency` (see Limits).
- A workflow runs detached with `@Workflow({ runner: 'detached' })` (see `create-workflow`); `jobs.runner` applies to jobs only.
- Runners carry the `spawnOwned` marker `JOB_WORKER_MARKER` (`'frontmcp-job'`). They are never reaped automatically, since outliving their server is the point; `reapOrphans(JOB_WORKER_MARKER)` from `@frontmcp/utils` stops the ones whose server is gone. SIGTERM interrupts a runner's run, which runs its `cleanup` and ends `interrupted`.

```typescript
import { FrontMcp, Job, JobContext, z } from '@frontmcp/sdk';

declare function exportBucket(
  bucket: string,
  options: { signal?: AbortSignal; onFile: (count: number) => void },
): Promise<number>;
declare function removePartialUpload(bucket: string): Promise<void>;
declare class ExportsApp {}

@Job({
  name: 'export-archive',
  inputSchema: { bucket: z.string() },
  outputSchema: { files: z.number() },
  runner: 'detached',
  timeout: 0,
  permissions: [{ action: 'read' }, { action: 'delete' }],
  cleanup: async (job) => removePartialUpload((job.input as { bucket: string }).bucket),
})
class ExportArchiveJob extends JobContext {
  async execute({ bucket }: { bucket: string }) {
    const files = await exportBucket(bucket, { signal: this.signal, onFile: (n) => this.progress(n) });
    return { files };
  }
}

@FrontMcp({
  info: { name: 'exports', version: '1.0.0' },
  apps: [ExportsApp],
  sqlite: { path: '~/.exports/state.sqlite' }, // the runners read and write runs here
})
class ExportsServer {}
```

## Permissions

Control who can interact with jobs using the `permissions` field. **`permissions` is an array** of rules; each rule grants access to a single `action` and lists the roles, scopes, and/or custom predicate required for that action.

**Requires 1.7.2 or later.** Before 1.7.2 (GHSA-58v2-gpcc-jmqv) the `permissions` array was validated and stored but never evaluated — every job was reachable by every caller who could reach `execute_job`. On older versions do not rely on this field for access control.

Semantics: no rules for an action means allow (the documented default); once any rule targets an action, **all** rules for that action must pass, and `roles`/`scopes` within a single rule are **any-of**. A directly executed job is checked in `JobExecutionManager` when the run is submitted, against its `create` and `execute` rules, before any run record exists (the `execute_job` tool, triggers, background runs); every attempt is then checked again against its `execute` rules by the `checkJobAuthorization` stage of its `jobs:execute-job` flow, and that is where a job reached as a workflow step is checked against its own rules, so authorizing the workflow does not launder the jobs it references. A denial is not retried. `list_jobs` hides entries the caller could not submit, and a denial is indistinguishable from "not found" so restricted job names cannot be enumerated.

### Permission Rule Shape

```typescript
interface JobPermission {
  action: 'create' | 'read' | 'update' | 'delete' | 'execute' | 'list'; // singular!
  roles?: string[]; // caller must have one of these roles
  scopes?: string[]; // token must include one of these scopes
  custom?: (authInfo: Partial<Record<string, unknown>>) => boolean | Promise<boolean>;
}
```

### Permission Actions

| Action    | Description                                                                                                                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `create`  | Submit a new run: `execute_job` / `execute_workflow`, a webhook, an event or a schedule. Checked once, with `execute`, before the run exists; not for a workflow step, which submits no run of its job |
| `execute` | Run the job: when a run is submitted, then each attempt, and each workflow step's job                                                                                                                  |
| `read`    | View another caller's runs (`get_job_status`, `get_workflow_status`, `job://runs/{runId}`); the caller who started a run always may                                                                    |
| `update`  | Modify a workflow registered at runtime (`update_workflow`, with `jobs.allowDynamicRegistration`); one declared in code can't be updated                                                               |
| `delete`  | Cancel another caller's runs (`cancel_job`), or remove a workflow registered at runtime; the caller who started a run may always cancel it                                                             |
| `list`    | See the entry in `list_jobs` / `list_workflows`, which also leave out an entry the caller may not submit (`create` and `execute`)                                                                      |

`create` and `execute` differ for a job that is also a workflow step: `{ action: 'create', roles: ['admin'] }` lets only admins submit a run of it with `execute_job`, while any workflow that lists it still runs it as a step for its own callers, checked against `execute`. Up to 1.11.2, `create` and `update` rules were ignored, though this table described `create` as "Submit a new job" and `update` as "Modify a running job".

### Permission Configuration

```typescript
@Job({
  name: 'data-export',
  description: 'Export data to external storage',
  inputSchema: {
    dataset: z.string(),
    destination: z.string().url(),
  },
  outputSchema: {
    exportedRows: z.number().int(),
    location: z.string().url(),
  },
  permissions: [
    {
      action: 'execute',
      roles: ['admin', 'data-engineer'],
      scopes: ['jobs:write', 'data:export'],
      custom: (authInfo) => (authInfo as { department?: string }).department === 'engineering',
    },
    { action: 'read', roles: ['admin', 'data-engineer', 'auditor'] },
    { action: 'list', roles: ['admin', 'data-engineer', 'auditor'] },
  ],
})
class DataExportJob extends JobContext {
  async execute(input: { dataset: string; destination: string }) {
    // Only users matching one of the permission rules for this action can run this
    this.log(`Exporting dataset: ${input.dataset}`);
    const rows = await this.exportData(input.dataset, input.destination);
    return { exportedRows: rows, location: input.destination };
  }

  private async exportData(dataset: string, destination: string) {
    return 1000;
  }
}
```

### Combining Permission Strategies

Within a single rule, `roles`, `scopes`, and `custom` are additive -- all specified conditions must be met, while the list inside `roles` (or `scopes`) is any-of. Add one entry per action. Adding a SECOND entry for the same action makes the check stricter, not looser -- both rules must pass -- so express alternatives as a longer `roles`/`scopes` list within one rule, never as an extra entry:

```typescript
permissions: [
  {
    action: 'execute',
    roles: ['admin', 'operator'],
    scopes: ['jobs:manage'],
    custom: (authInfo) => {
      const user = (authInfo as { user?: { isActive?: boolean; emailVerified?: boolean } }).user;
      return Boolean(user?.isActive && user?.emailVerified);
    },
  },
  { action: 'read', roles: ['admin', 'operator', 'viewer'] },
  { action: 'list', roles: ['admin', 'operator', 'viewer'] },
];
```

## Hooks

Every attempt of a job runs the hookable `jobs:execute-job` flow -- `execute_job` inline or in the background, each retry, each workflow step, and any in-process call of the job execution manager -- so audit, metrics, quota and authorization attach to job runs like to any other entry. Hook it from a plugin or provider with `JobHook` (`FlowHooksOf('jobs:execute-job')`):

```typescript
import { FlowCtxOf, JobHook, Plugin } from '@frontmcp/sdk';

@Plugin({ name: 'job-audit' })
class JobAuditPlugin {
  @JobHook.Did('updateRunState')
  recorded(flowCtx: FlowCtxOf<'jobs:execute-job'>) {
    const { job, attempt, runId, workflow, flowError } = flowCtx.state;
    audit.record({ job: job?.name, attempt, runId, step: workflow?.stepId, ok: !flowError });
  }
}
```

Stages: `parseInput` -> `checkJobAuthorization` -> `validateInput` -> `admit` -> `createJobContext` -> `execute` -> `validateOutput` -> `updateRunState` -> `finalize`, and the error stage `cleanup`, which runs the job's `cleanup` when the attempt failed after it was aborted. `admit` waits for a slot under `jobs.admission`. `updateRunState` writes the attempt to the run record (`completed`, `retrying` or `failed`) and notifies; a workflow step has no run record of its own (`state.runId` unset, `state.workflow` set). One flow run per attempt: a job with `retry.maxAttempts: 3` can run a hook three times per call. A hook that throws fails the attempt (a `PublicMcpError`, such as `JobNotAuthorizedError`, is not retried); input a hook leaves invalid fails `validateInput` with `INVALID_INPUT`, not retried; a hook that calls `flowCtx.respond({ result, logs })` answers for the job and the run records that result, checked against the job's `outputSchema` like a returned one (undeclared fields are dropped; a mismatch fails the attempt with `INVALID_OUTPUT`, not retried; up to 1.9.4 a hook's result skipped the schema). An answer an `Around('finalize')` hook gives after `await next()`, or in place of `finalize` without calling `next()`, is checked too, by an asynchronous validator as well, before the attempt returns it; the run record keeps the answer `updateRunState` recorded. If a hook keeps `updateRunState` from running, or the run store fails its write, the manager records the attempt itself; a store failure never runs a completed job again (if the manager's write fails too, the call fails with the store's error). The hooks of a plugin installed on an app run for that app's jobs only.

A `@Job` class can declare hooks for `jobs:execute-job` itself, which run only for its attempts: instance methods from `createJobContext` on (`Did('createJobContext')`, `Will('execute')`, ...), `static` methods for the earlier stages (`parseInput`, `checkJobAuthorization`, `validateInput`). A hook for another flow fails startup with `InvalidHookFlowError`. Up to 1.9.3 jobs ran outside any flow and any hook on a job class failed startup.

```typescript
@Job({ name: 'export-report', inputSchema: { tenant: z.string() }, outputSchema: { url: z.string() } })
class ExportReportJob extends JobContext {
  @JobHook.Will('checkJobAuthorization')
  static refuseSuspended(flowCtx: FlowCtxOf<'jobs:execute-job'>) {
    const tenant = (flowCtx.state.input as { tenant?: string } | undefined)?.tenant;
    if (tenant && suspendedTenants.has(tenant)) throw new JobNotAuthorizedError('export-report');
  }

  async execute({ tenant }: { tenant: string }) {
    return { url: await exportFor(tenant) };
  }
}
```

## Function Builder

For simple jobs that do not need a class, use the `job()` function builder. The callback receives `(input, ctx)` where `ctx` is the run's `JobContext`, the object a class job reaches as `this`: `ctx.log()`, `ctx.progress()`, `ctx.get()`, `ctx.tryGet()`, `ctx.attempt`, `ctx.signal` and `ctx.respond()` behave as they do in a class. Up to 1.9.0 `log()` and `progress()` were protected, so only a `JobContext` class could call them.

```typescript
import { job, z } from '@frontmcp/sdk';

const CleanupTempFiles = job({
  name: 'cleanup-temp-files',
  description: 'Remove temporary files older than the specified age',
  inputSchema: {
    directory: z.string().describe('Directory to clean'),
    maxAgeDays: z.number().int().min(1).default(7),
  },
  outputSchema: {
    deleted: z.number().int(),
    freedBytes: z.number().int(),
  },
})(async (input, ctx) => {
  ctx.log(`Cleaning ${input.directory}, max age: ${input.maxAgeDays} days`);
  await ctx.progress(0, 100, 'Scanning');

  // ... scan and delete logic ...

  await ctx.progress(100, 100, 'Done');
  return { deleted: 42, freedBytes: 1024000 };
});
```

Register it the same way as a class job: `jobs: [CleanupTempFiles]`.

## Remote and ESM Loading

`Job.esm()` and `Job.remote()` exist, but startup refuses them with `ExternalEntryNotSupportedError`: per-entry `.esm()` and `.remote()` loading covers tools, resources and prompts only. Do not put them in `jobs`; declare the job locally with `@Job` or `job()`. To run work that lives on another server, proxy the tool that server exposes for it with `Tool.remote(url, name)`.

## Registration and Configuration

### Registering Jobs

Add job classes (or function-style jobs) to the `jobs` array in `@App`.

```typescript
import { App } from '@frontmcp/sdk';

@App({
  name: 'data-app',
  jobs: [GenerateReportJob, SyncExternalApiJob, ImportCsvJob, CleanupTempFiles],
})
class DataApp {}
```

### Enabling the Jobs System

**Auto-enable (issue #408):** declaring any `@App({ jobs: [...] })` (or `workflows: [...]`) is enough — the jobs subsystem comes up and the management tools (`execute_job`, `list_jobs`, `get_job_status`, `cancel_job`) are registered automatically so agents can invoke them. Runs are kept in `jobs.store`, else the server's top-level `redis` (unless it is Upstash), else its top-level `sqlite`, else in memory; `jobs.store: false` keeps them in memory whatever the top-level options say. `register_workflow` and `update_workflow` are added only when `jobs.allowDynamicRegistration` is `true`. No `@FrontMcp({ jobs: { enabled: true } })` is required for the happy path.

**When to configure `@FrontMcp({ jobs })` explicitly:** pick the store (Redis for multi-replica HA, a SQLite file the processes on one machine share, or D1 or a Durable Object on Cloudflare Workers) so job state, progress, logs, and outputs survive retries and server restarts, and set `defaultTimeoutMs` and `admission`.

```typescript
import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [DataApp],
  // A `jobs` block needs `enabled`; `false` opts out and suppresses the tools.
  jobs: {
    enabled: true,
    store: {
      redis: {
        provider: 'redis',
        host: 'localhost',
        port: 6379,
      },
      keyPrefix: 'mcp:jobs:',
    },
  },
})
class MyServer {}
```

For one machine, keep runs in a SQLite file (needs `@frontmcp/storage-sqlite`); a mistake in the block, such as a missing `path`, stops startup instead of falling back to memory, and `store` takes `redis` or `sqlite`, not both:

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [DataApp],
  jobs: {
    enabled: true,
    store: { sqlite: { path: '/var/lib/my-server/jobs.sqlite' } },
    defaultTimeoutMs: 900_000,
  },
})
class MyLocalServer {}
```

On Cloudflare Workers, keep runs in the Worker's D1 database or Durable Object, which every isolate reads:

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [DataApp],
  jobs: {
    enabled: true,
    store: { type: 'cloudflare-d1' }, // or { type: 'cloudflare-durable-object' }
  },
})
class MyWorkerServer {}
```

| `type`                      | Options, all optional                                   | Binding by default |
| --------------------------- | ------------------------------------------------------- | ------------------ |
| `cloudflare-d1`             | `cloudflareD1: { binding, table, keyPrefix, database }` | `FRONTMCP_DB`      |
| `cloudflare-durable-object` | `cloudflareDurableObject: { binding, name, namespace }` | `FRONTMCP_STORE`   |

`deployments[].storage: { d1: {} }` or `{ durableObject: {} }` in `frontmcp.config` writes the binding to `wrangler.toml`. Without it the server does not start, and the error names the binding. Cloudflare KV is refused: it has no compare-and-set. A caller reads and cancels their runs from any isolate.

`jobs.admission` counts in the store there: `scope` is `'machine'` by default, and its `concurrency` is the number for all isolates together, not for each one as it is for each process on Node.js. `scope: 'process'` stops the start, since a request that ends early would keep its place in its isolate, and so does `memoryMb`, since a Worker doesn't tell how much memory is free. Set a short `maxWaitMs`, such as `10_000`: an attempt waits within its request, and looks for a free slot with a query every second.

Inputs, results, logs and the caller's subject are stored as written, as in Redis, and not encrypted: whoever can read the database can read them. A workflow registered with `register_workflow` is not stored: only the isolate that registered it knows it, and it is gone after a restart.

With `background: true`, and when a webhook or an event starts a workflow, a run on a Worker goes on in a Durable Object of its own, for up to 14 minutes. That needs `runs: {}` on the cloudflare entry of `deployments`, `MCP_SESSION_SECRET` and Cloudflare's paid plan: see "Background tasks and jobs" in `deploy-to-cloudflare`. Without `runs` such a run is refused with `JOB_RUNNER_UNAVAILABLE`, and nothing is stored. So is one of a workflow registered with `register_workflow`, which the Durable Object does not have: run it with `background: false`.

A job that its call waits for lives as long as that request:

- When the platform ends that request or its isolate before the job is done, the run stops in the middle, and its heartbeat in the store ends within 30 seconds. Whoever reads the run after that (`get_job_status`, `job://runs/{runId}`, `cancel_job`) ends it as `interrupted`, and its job's `cleanup` runs in the isolate that ended it, in a context of its own without the caller's identity. A caller who got no answer has no run id to read, so an isolate that starts a run also ends the runs that stopped, ten at most and every 30 seconds at most, and the Worker's `clock` does it every minute, also when no run starts. The run is never started again. A workflow run ends the same way, without the `cleanup` of its steps' jobs. Its admission slot is free after 30 seconds at most.
- A run cancelled within those 30 seconds is `cancelled` at once, and its `cleanup` runs with the first read or start after them.
- A `cleanup` must stand a second run. When its isolate stops during it, another one runs it again, three times at most. A run that was taken for stopped and goes on runs its own `cleanup` too.
- A job that computes for more than 30 seconds without waiting for anything renews no heartbeat, so its run can be ended as `interrupted` while it still computes: its result is then not kept.
- A running job reads and writes its store about three times a second, for its heartbeat and a cancel; a background run twice, as it needs no heartbeat. These calls count towards the limits of the request: D1 allows 1,000 queries per request on Cloudflare's Free plan, and 10,000 by default on the paid one ([D1 limits](https://developers.cloudflare.com/d1/platform/limits/), read on 2026-12-28).
- A run is one value in the store, with its input, result and logs. D1 takes a value of up to 2 MB, and a Durable Object one of up to 8 MB ([its limits](https://developers.cloudflare.com/durable-objects/platform/limits/), read on 2026-12-28). A run whose result or logs are too large for that ends as `failed` without them, and its caller gets `JOB_RESULT_NOT_KEPT`: the job did its work. Keep a large result elsewhere, such as in R2, and return where it is.

A server with a top-level `sqlite` (or `redis`) and no `jobs.store` keeps its runs there too. Up to 1.10 jobs ignored both and stayed in memory. On the top-level `redis`, the jobs' keys start with its `keyPrefix` followed by `jobs:` (`mcp:jobs:` by default; `jobs.store.keyPrefix` overrides it), so servers that share one Redis keep their runs apart once each sets its own `redis.keyPrefix`. In Redis, SQLite, D1 and a Durable Object a run record expires 24 hours after the run's last write. In memory a finished run is removed 24 hours after its last write too, and at most 1000 finished runs are kept, the oldest removed first; an unfinished run is kept until it ends. Up to 1.13 the memory store kept every run until the process ended.

`jobs.background: { maxRunsPerCaller }` bounds the background runs of one caller that have not ended, detached ones aside, counted in the job store; past it a call is refused with `JOB_BACKGROUND_LIMIT`. The instances of a server count together, and a server of another `info.name` on the same store counts its own. Callers without an identity share one count, and each webhook, event and schedule has its own. There is no limit by default, except on a Worker with `runs`: 16.

`jobs: { enabled: true, store: false }` keeps runs in this process's memory although the server has a top-level `redis` or `sqlite`, which its other subsystems (sessions, tasks) keep using. `store` takes `false` or an object with `type`, `redis`, `sqlite`, `cloudflareD1`, `cloudflareDurableObject` and `keyPrefix`. Any other value or key stops startup, with an error that names it: `jobs.store has no key "prefix". Its keys are …` (BC2-357). `type: 'redis'` beside `redis`, and `'sqlite'` beside `sqlite`, is accepted. A `runner: 'detached'` job needs a store other processes share, so it cannot use `false`. The generated CLI (`frontmcp build --target cli`, `connect(config, { mode: 'cli' })`) validates `jobs` the same way; up to 1.10 it took an invalid `jobs.store` in a config object for unset and kept the runs in the top-level `redis` or `sqlite`, and accepted a `jobs` block without `enabled`.

`jobs.store.redis` takes a Redis server: an Upstash one (`provider: 'upstash'`) stops startup with `JobStoreNotSupportedError` (`JOB_STORE_NOT_SUPPORTED`), since the job stores connect over the Redis protocol; up to 1.10 they connected to a Redis on localhost instead. A top-level Upstash `redis` is passed over, as above.

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [DataApp],
  sqlite: { path: '/var/lib/my-server/sessions.sqlite' }, // sessions and tasks persist here
  jobs: { enabled: true, store: false }, // job runs stay in memory
})
class MemoryJobsServer {}
```

In the browser build (`create()` in a web page, WebMCP), a job store on Redis or SQLite, named in `jobs.store` or taken from the top-level `redis` or `sqlite`, stops startup with `BrowserStoreUnavailableError` (`BROWSER_STORE_UNAVAILABLE`), which names the option; a browser has no TCP socket and no file. Set `jobs.store: false` there.

`store.redis` takes the same connection fields as the server's `redis` option (`host`, `port`, `password`, `db`, `tls`, or a `url` they fill in; a field that contradicts the `url` stops startup), and the job stores connect with all of them. Up to 1.9.2 they used the `url` alone, or `host` and `port` alone, dropping the separate `password`, `db` and `tls` fields, beside a `url` too; values written in the `url` itself were kept.

Setting `jobs: { enabled: false }` is an explicit opt-out — declared jobs will NOT be activated and the framework logs a warning so the configuration mismatch is loud.

### Calling Jobs from an Agent

Once jobs are registered, the SDK exposes these MCP tools (snake_case per ecosystem convention; hyphen aliases like `execute-job` keep working with a deprecation log line for one release):

| Tool             | Purpose                                                                |
| ---------------- | ---------------------------------------------------------------------- |
| `list_jobs`      | List registered jobs with optional `tags` / `labels` / `query` filters |
| `execute_job`    | Execute a registered job by name (`{ name, input?, background? }`)     |
| `get_job_status` | Get the run state for a `runId` returned by `execute_job`              |
| `cancel_job`     | Cancel a run by `runId`; its `cleanup` runs (see above)                |
| `register_job`   | Refuses a job given as a script; not in `tools/list`, see below        |

Workflows expose a parallel set: `list_workflows`, `execute_workflow`, `get_workflow_status`, `register_workflow`, `update_workflow`, `remove_workflow`. `register_workflow` and `update_workflow` take `startStepsWhenReady` as `@Workflow` does: each step starts as soon as the steps it depends on are done (the default), and `false` runs the ready steps as a batch, as 1.x did (BC2-050).

`register_workflow` registers a workflow whose steps are jobs of the server, and `update_workflow` replaces its fields with the ones given (a workflow declared in code can't be updated; the workflow's `update` rules decide who may, and a caller they deny reads it as unknown). A run already started keeps the definition it started with. A definition has at most 100 steps and 50 tags, takes at most 64 KiB as JSON (static step inputs included), and its names have at most 128 characters, its description 4096. A workflow registered at runtime is known only to the process it was registered in, until that process ends: declare one that every instance needs with `@Workflow`. It belongs to the caller who registered it (their subject and token issuer, and their tenant under `auth.tenant`, or their session when they are anonymous): only that caller changes it with `update_workflow` or removes it with `remove_workflow`, and anyone else reads it as unknown, unless it declares `update` / `delete` rules they pass. Since 2.0 it is also listed for, and run by, that caller only: `list_workflows` leaves it out for anyone else, and `execute_workflow` answers `JOB_NOT_AUTHORIZED`, unless it declares `execute` rules they pass. Without a session to tell anonymous callers apart (a public server on protocol 2026-07-28), what one of them registers is every anonymous caller's. A caller keeps at most 100 workflows registered, all anonymous callers together (`JOB_REGISTRATION_LIMIT`); the oldest workflow of an anonymous caller makes room for a new one once it is an hour old. The two tools are there only when you opt in:

```typescript
@FrontMcp({ jobs: { enabled: true, allowDynamicRegistration: true } })
```

Leave it off unless an agent is genuinely meant to author workflows: with it on, any caller who reaches the tools can put the jobs they may run together and run them on the server.

**A job is never a script.** Declare it with `@Job` or `job()`. `register_job`, there with `allowDynamicRegistration`, answers `SCRIPT_JOB_NOT_SUPPORTED`; `scope.jobs.registerDynamic()` throws the same error, and a script in `jobs` stops the start (BC2-369). For scripts an agent writes, use the CodeCall plugin (see `official-plugins`).

`get_job_status` / `get_workflow_status` (and `job://runs/{runId}`) return runs started by the calling subject, and another caller's runs only when the job or workflow declares a `read` rule the caller passes; a run record carries the job's inputs and results, so any other `runId` reads as "not found". A failed run's `error` is `{ name, message }`; in production the message of an error that is not public (`PublicMcpError`, `this.fail()`) is an error ID, and the server's log has the message under it (BC2-283).

The management tools answer each refusal as an `isError` result with its own `_meta.code` and a message the caller reads in production too:

| Code                     | When                                                                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `JOB_RUN_NOT_FOUND`      | `get_job_status`, `get_workflow_status` or `cancel_job` with an unknown run (`_meta.runId`)                                                             |
| `JOBS_DISABLED`          | A job or workflow tool imported by hand while jobs are off (`JobsDisabledError`)                                                                        |
| `JOB_ALREADY_EXISTS`     | `register_workflow` with a name already taken                                                                                                           |
| `JOB_REGISTRATION_LIMIT` | `register_workflow` by a caller with 100 of them registered, or an anonymous one when all anonymous callers together have 100                           |
| `JOB_NOT_AUTHORIZED`     | A job or workflow that doesn't exist, or that the caller may not touch                                                                                  |
| `INVALID_INPUT`          | `update_workflow` or `remove_workflow` of a workflow declared in code; a definition over its maximum size                                               |
| `JOB_RESULT_NOT_KEPT`    | `execute_job` / `execute_workflow` whose run did its work, but whose result the job store refused, such as one over its size limit; the run is `failed` |

With `jobs.enabled` off the server registers none of these tools, so a call to one is an unknown tool (`-32602`, `TOOL_NOT_FOUND`).

In 1.x an unknown run was `INVALID_INPUT` from `get_job_status` and a masked `SERVER_ERROR` from `get_workflow_status`, and a disabled jobs system, a taken name or removing an entry declared in code were plain errors, masked as `SERVER_ERROR` in production (#1704).

For finer-grained control, opt out of auto-registration by importing the tool classes manually:

```typescript
import { App, ExecuteJobTool, GetJobStatusTool, ListJobsTool } from '@frontmcp/sdk';

@App({
  name: 'data-app',
  jobs: [GenerateReportJob],
  tools: [ExecuteJobTool, ListJobsTool, GetJobStatusTool], // omit register/update/remove
})
class DataApp {}
```

The subpaths `@frontmcp/sdk/job/tools` and `@frontmcp/sdk/workflow/tools` export the same classes: they re-export them from the root entry, so `ExecuteJobTool` from either is the class `@frontmcp/sdk` exports, and a subpath import does not make a bundle smaller. Up to 1.10 the subpaths shipped type declarations only, so loading one failed with `MODULE_NOT_FOUND` under `require` and `ERR_MODULE_NOT_FOUND` under `import`; on those versions import the classes from `@frontmcp/sdk`.

## Nx Generator

Scaffold a new job using the Nx generator:

```bash
nx generate @frontmcp/nx:job
```

This creates the job file, spec file, and updates barrel exports.

## Complete Example: Data Pipeline Job

```typescript
import { App, FrontMcp, Job, job, JobContext, z } from '@frontmcp/sdk';

@Job({
  name: 'etl-pipeline',
  description: 'Extract, transform, and load data from source to warehouse',
  inputSchema: {
    source: z.string().url().describe('Source data URL'),
    destination: z.string().describe('Destination table name'),
    transformations: z
      .array(z.enum(['normalize', 'deduplicate', 'validate', 'enrich']))
      .default(['normalize', 'validate']),
  },
  outputSchema: {
    extracted: z.number().int(),
    transformed: z.number().int(),
    loaded: z.number().int(),
    errors: z.array(
      z.object({
        row: z.number(),
        message: z.string(),
      }),
    ),
    duration: z.number(),
  },
  timeout: 900000, // 15 minutes
  retry: {
    maxAttempts: 3,
    backoffMs: 5000,
    backoffMultiplier: 2,
    maxBackoffMs: 30000,
  },
  tags: ['etl', 'data-pipeline'],
  labels: { team: 'data-engineering', priority: 'high' },
  permissions: [
    { action: 'execute', roles: ['admin', 'data-engineer'], scopes: ['jobs:execute', 'data:write'] },
    { action: 'create', roles: ['admin', 'data-engineer'] },
    { action: 'read', roles: ['admin', 'data-engineer'] },
    { action: 'list', roles: ['admin', 'data-engineer'] },
  ],
})
class EtlPipelineJob extends JobContext {
  async execute(input: {
    source: string;
    destination: string;
    transformations: ('normalize' | 'deduplicate' | 'validate' | 'enrich')[];
  }) {
    const startTime = Date.now();
    const errors: { row: number; message: string }[] = [];

    this.log(`Attempt ${this.attempt}: Starting ETL pipeline`);
    this.log(`Source: ${input.source}, Destination: ${input.destination}`);

    // Extract
    this.progress(0, 100, 'Extracting data');
    this.mark('extract');
    const rawData = await this.extract(input.source);
    this.log(`Extracted ${rawData.length} records`);

    // Transform
    this.progress(33, 100, 'Applying transformations');
    this.mark('transform');
    let transformed = rawData;
    for (const t of input.transformations) {
      transformed = await this.applyTransformation(transformed, t, errors);
    }
    this.log(`Transformed ${transformed.length} records (${errors.length} errors)`);

    // Load
    this.progress(66, 100, 'Loading into warehouse');
    this.mark('load');
    const loaded = await this.load(input.destination, transformed);
    this.log(`Loaded ${loaded} records into ${input.destination}`);

    this.progress(100, 100, 'Pipeline complete');
    const logs = this.getLogs();
    this.log(`Total log entries: ${logs.length}`);

    return {
      extracted: rawData.length,
      transformed: transformed.length,
      loaded,
      errors,
      duration: Date.now() - startTime,
    };
  }

  private async extract(source: string): Promise<unknown[]> {
    return [];
  }
  private async applyTransformation(
    data: unknown[],
    type: string,
    errors: { row: number; message: string }[],
  ): Promise<unknown[]> {
    return data;
  }
  private async load(table: string, data: unknown[]): Promise<number> {
    return data.length;
  }
}

@App({
  name: 'data-app',
  jobs: [EtlPipelineJob],
})
class DataApp {}

@FrontMcp({
  info: { name: 'data-server', version: '1.0.0' },
  apps: [DataApp],
  jobs: {
    enabled: true,
    store: {
      redis: {
        provider: 'redis',
        host: 'localhost',
        port: 6379,
      },
      keyPrefix: 'mcp:jobs:',
    },
  },
})
class DataServer {}
```

## Common Patterns

| Pattern           | Correct                                                                              | Incorrect                                                            | Why                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Progress tracking | `this.progress(50, 100, 'Processing batch 5')`                                       | Not reporting progress                                               | Sent to the caller's session as a progress notification; essential for long-running visibility                                         |
| Retry config      | `retry: { maxAttempts: 3, backoffMs: 2000, backoffMultiplier: 2 }`                   | Implementing retry logic manually in `execute()`                     | Framework handles retry with exponential backoff and attempt tracking                                                                  |
| Attempt awareness | Check `this.attempt` for retry-specific logic                                        | Ignoring attempt number                                              | `this.attempt` is 1-based; use it to log retry context or adjust behavior                                                              |
| Job logging       | `this.log('message')` for persistent, queryable logs                                 | Using `console.log()`                                                | `this.log()` persists with job state; `console.log` is ephemeral                                                                       |
| Stopping work     | Pass `this.signal` to cancellable work and undo leftovers in `cleanup`               | Ignoring `this.signal` in a long `execute()`                         | A timeout or cancel ends the run at once, but `execute()` keeps going unless it reads the signal                                       |
| Watching a run    | `resources/subscribe` to the `uri` `execute_job` returned                            | Polling `get_job_status` in a tight loop                             | Every write to the run sends `notifications/resources/updated` to subscribers                                                          |
| Permissions       | `permissions: [{ action: 'execute', roles: [...] }, ...]` (array, singular `action`) | `permissions: { actions: [...], roles, predicate }` (does not parse) | The schema requires an array of `{ action, roles, scopes, custom }` rules; `actions` plural and top-level `predicate` are not accepted |
| Job hooks         | `@JobHook.Will('execute')` on a plugin, or on the `@Job` class itself                | Hooking `tools:call-tool` for `execute_job`                          | `jobs:execute-job` runs for every attempt, background run and workflow step; the `execute_job` tool's flow sees only the call          |
| CPU-heavy job     | `runner: 'worker'`                                                                   | A tight loop in an inline `execute()`                                | An inline job blocks every other call of the server, `ping` included                                                                   |
| Outliving restart | `runner: 'detached'` with a shared store                                             | A background inline run for work that must survive a deploy          | An inline run ends `interrupted` when its server stops; a detached run keeps going in its own process                                  |

## Verification Checklist

### Configuration

- [ ] Job class extends `JobContext` and implements `execute(input)`
- [ ] `@Job` decorator has `name`, `inputSchema`, and `outputSchema`
- [ ] `retry` policy is configured if the job may fail transiently
- [ ] `timeout` is set appropriately for the expected execution duration (`0` only for work that must never be cut off)
- [ ] A job that starts processes or writes temp files has a `cleanup`, and passes `this.signal` on
- [ ] A `runner: 'worker'` job uses no providers; a `runner: 'detached'` job has no `execute` permissions and a shared store
- [ ] Job is registered in `jobs` array of `@App`

### Runtime

- [ ] Jobs subsystem is active — either implicitly via `@App({ jobs: [...] })`
      (auto-enable, issue #408) or explicitly via `@FrontMcp({ jobs: { enabled: true, store: { ... } } })`
      when overriding the in-memory default
- [ ] Job executes and returns output matching `outputSchema`
- [ ] Progress is reported and queryable during execution
- [ ] Retry fires with correct backoff delays on transient failures
- [ ] Permissions block unauthorized users before execution starts

## Troubleshooting

| Problem                                                 | Cause                                                                                                   | Solution                                                                                                                    |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Job not activated                                       | `@App` doesn't declare `jobs: [...]` AND `@FrontMcp({ jobs: { enabled: true } })` isn't set             | Add the job class to `@App({ jobs: [...] })` (auto-enables) OR set `@FrontMcp({ jobs: { enabled: true, store: { ... } } })` |
| Job fails without retrying                              | No `retry` policy configured, or it failed with a `PublicMcpError` (bad input included), never retried  | Add `retry: { maxAttempts: 3, backoffMs: 2000 }` to `@Job` options; throw a plain `Error` for a failure worth retrying      |
| Progress not visible                                    | Not calling `this.progress()` during execution                                                          | Add `this.progress(pct, total, message)` calls at each stage                                                                |
| Job times out unexpectedly                              | Default 5-minute timeout too short (it applies to `execute_job` since 1.11)                             | Set `timeout` in `@Job` (e.g., `600000`), `jobs.defaultTimeoutMs`, or `0` for no limit                                      |
| Run `interrupted` on Cloudflare Workers                 | The platform ended its request, or its Durable Object, or it took longer than 14 minutes there          | Check what it did, then run it again; cut longer work into several jobs                                                     |
| `JOB_ADMISSION_TIMEOUT`                                 | `jobs.admission` had no slot (or not enough free memory) within `maxWaitMs`                             | Retry later, run in the background, or raise `concurrency` / `maxWaitMs`                                                    |
| `JOB_RUN_FINISHED`                                      | `cancel_job` on a run that already ended                                                                | Read its outcome with `get_job_status`                                                                                      |
| Run stays `running` after a cancel from another process | That process has no shared store, so it never sees the cancel                                           | Use a shared `jobs.store` (`sqlite` on one machine, `redis` across machines)                                                |
| Permission denied error                                 | User lacks required roles or scopes                                                                     | Verify user has one of the `roles` and all `scopes` defined in `permissions`                                                |
| `JOB_RUNNER_UNAVAILABLE` at startup                     | A detached job on an edge, browser or serverless runtime, or with `execute` permissions                 | Set `runner: 'inline'` (or `'worker'`) on the job, or turn its `execute` rules into `create` rules                          |
| `JOB_RUNNER_UNAVAILABLE` from `execute_job`             | A detached job on a server not started from its entry (in process, the generated CLI) or a memory store | Start the server from its entry, and give jobs a shared store (`sqlite` or `redis`)                                         |
| `JOB_RUNNER_UNAVAILABLE` with `background: true`        | A Worker without `runs`, or whose job runs are in memory                                                | Add `runs: {}` to the cloudflare entry of `deployments`, and set `jobs.store`                                               |
| `JOB_BACKGROUND_LIMIT`                                  | The caller has `jobs.background.maxRunsPerCaller` unfinished background runs (16 on a Worker)           | Wait until one ends or cancel one, or raise the number                                                                      |
| `BACKGROUND_RUN_NOT_STARTED`                            | The run could not be handed over to its Durable Object; the log says why                                | Call again                                                                                                                  |
| `JOB_RUNNER_BOOT_FAILED`                                | The detached runner could not boot the server, or exited before it took the run over                    | Check that the entry starts the server; the server's log names the cause                                                    |
| `JOB_RUNNER_BUSY`                                       | The server holds `jobs.detached.maxRuns` detached runs, or the caller `maxRunsPerCaller`                | Retry once a detached run has ended, or raise `jobs.detached.maxRuns` / `maxRunsPerCaller`                                  |
| Run `interrupted`: `its runner is gone`                 | Its process died (killed, out of memory, machine restart), and a server read the run or reconciled      | Its `cleanup` ran in that server; run the job again                                                                         |

## Examples

| Example                                                                  | Level        | Description                                                                                                        |
| ------------------------------------------------------------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------ |
| [`basic-report-job`](../examples/create-job/basic-report-job.md)         | Basic        | A minimal job that generates a report with progress tracking and structured output.                                |
| [`job-with-permissions`](../examples/create-job/job-with-permissions.md) | Advanced     | A data export job with declarative permission controls, plus a function-style job for simple tasks.                |
| [`job-with-retry`](../examples/create-job/job-with-retry.md)             | Intermediate | A job that syncs data from an external API with automatic retry, exponential backoff, and batch progress tracking. |
| [`durable-build-job`](../examples/create-job/durable-build-job.md)       | Advanced     | A build job on a SQLite store with a timeout, a cleanup, admission limits, cancel and a subscribed run handle.     |
| [`detached-export-job`](../examples/create-job/detached-export-job.md)   | Advanced     | An export job that runs in a process of its own, survives a server restart and is cancelled from any server.       |

> See all examples in [`examples/create-job/`](../examples/create-job/)

## Reference

- [Jobs Documentation](https://frontmcp.dev/reference/sdk/job)
- Related skills: `create-tool`, `create-provider`, `create-agent`, `create-workflow`
