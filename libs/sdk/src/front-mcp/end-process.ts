/** How long a process whose server failed may take to end by itself. */
export const FAILED_PROCESS_END_MS = 2_000;

/** How long a process that is done may take: a stdio client waits two seconds before it kills one it told to stop. */
export const FINISHED_PROCESS_END_MS = 500;

export interface EndableProcess {
  exitCode?: number | string | null;
  exit(code: number): unknown;
}

/**
 * Ends the process with `code` once nothing holds it open, and forces it after `graceMs`. Node 24 can hang in
 * `process.exit()` (nodejs/node#64274), so that call is only the fallback.
 */
export function endProcess(code: number, graceMs: number, target: EndableProcess = process): void {
  target.exitCode = code;
  setTimeout(() => target.exit(code), graceMs).unref();
}
