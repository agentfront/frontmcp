// The host's one-time notices, buffered until the SDK's logger is set.

/** What the notices are written to: the SDK's logger, or the console for a host used on its own. */
export interface HostNoticeLog {
  warn(message: string): void;
  info(message: string): void;
}

const CONSOLE_LOG: HostNoticeLog = {
  warn: (message) => console.warn(`[frontmcp] ${message}`),
  info: (message) => console.info(`[frontmcp] ${message}`),
};

export class HostNotices {
  private readonly given = new Set<string>();
  private pending?: Array<[level: keyof HostNoticeLog, message: string]>;
  private log?: HostNoticeLog;

  /** `buffered` keeps the notices until `attach()` gives the logger; otherwise they go to the console. */
  constructor(buffered = false) {
    if (buffered) this.pending = [];
    else this.log = CONSOLE_LOG;
  }

  attach(log: HostNoticeLog): void {
    this.log = log;
    const pending = this.pending ?? [];
    this.pending = undefined;
    for (const [level, message] of pending) log[level](message);
  }

  info(key: string, message: string): void {
    this.once(key, 'info', message);
  }

  warn(key: string, message: string): void {
    this.once(key, 'warn', message);
  }

  private once(key: string, level: keyof HostNoticeLog, message: string): void {
    if (this.given.has(key)) return;
    this.given.add(key);
    if (this.log) this.log[level](message);
    else this.pending?.push([level, message]);
  }
}
