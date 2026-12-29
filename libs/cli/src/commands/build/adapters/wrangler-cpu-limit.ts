// file: libs/cli/src/commands/build/adapters/wrangler-cpu-limit.ts
// Write the CPU limit of `deployments[].runs.cpuMs` into a wrangler.toml that sets no limits.

import { readTables, withoutTrailingLineBreaks } from './wrangler-durable-objects';

/** Adds `[limits] cpu_ms`, unless the file declares its limits itself: those are the host's. */
export function addCpuLimit(content: string, cpuMs: number | undefined): string {
  if (cpuMs === undefined) return content;
  const { preambleKeys, tables } = readTables(content);
  const declaresLimits =
    preambleKeys.some((key) => key === 'limits' || key.startsWith('limits.')) ||
    tables.some((table) => table.name === 'limits');
  if (declaresLimits) return content;
  const lineEnding = content.includes('\r\n') ? '\r\n' : '\n';
  const body = withoutTrailingLineBreaks(content);
  return [body, '', '[limits]', `cpu_ms = ${cpuMs}`, ''].join(lineEnding);
}
