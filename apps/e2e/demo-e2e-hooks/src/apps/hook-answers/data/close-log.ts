/** What ran during an export_tickets request, in order: the tool's steps and the http:request closing hook. */
const entries: string[] = [];

export const closeLog = {
  record(entry: string): void {
    entries.push(entry);
  },
  take(): string[] {
    return entries.splice(0);
  },
};
