// Each 1.x host behaviour that 2.0 changes says so once, naming the `future` flag that switches now (#1539).

/** What the notices are written to: the SDK's logger, or the console for a host used on its own. */
export interface HostNoticeLog {
  warn(message: string): void;
  info(message: string): void;
}

const CONSOLE_LOG: HostNoticeLog = {
  warn: (message) => console.warn(`[frontmcp] ${message}`),
  info: (message) => console.info(`[frontmcp] ${message}`),
};

const SWITCH_NOW = 'Set future: { builtInHost: true } in @FrontMcp to switch now.';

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

  /** A 1.x behaviour that 2.0 changes, said once per `key`. */
  deprecated(key: string, message: string): void {
    this.once(key, 'warn', `${message} ${SWITCH_NOW}`);
  }

  info(key: string, message: string): void {
    this.once(key, 'info', message);
  }

  private once(key: string, level: keyof HostNoticeLog, message: string): void {
    if (this.given.has(key)) return;
    this.given.add(key);
    if (this.log) this.log[level](message);
    else this.pending?.push([level, message]);
  }
}

/** The 2.0 answer to a route or middleware served by Express in 1.x. */
export const EXPRESS_ROUTES_IN_2 =
  'In 2.0 the built-in host serves it, and an Express-only request or response member (res.sendFile(), req.ip, ...) ' +
  'throws unless @frontmcp/host-express is installed.';
