/** How many times each tool ran, so a test can tell a refused call from one that ran. */
const runs = new Map<string, number>();

export function recordRun(tool: string): number {
  const count = (runs.get(tool) ?? 0) + 1;
  runs.set(tool, count);
  return count;
}

export function runsOf(tool: string): number {
  return runs.get(tool) ?? 0;
}
