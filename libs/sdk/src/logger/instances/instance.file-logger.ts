import { ensureDirSync, ensureOwnerOnlyDirSync, escapeControlCharacters } from '@frontmcp/utils';

import { LogLevel, LogTransport, LogTransportInterface, type LogRecord } from '../../common';

// `fs`, `os` and `path` are lazy-`require`d (not statically imported) so this module doesn't pull
// Node built-ins into worker/browser bundles — workerd has no fs module and a static
// import would fail the whole bundle at load. File logging is a Node-only
// feature; on other runtimes these loaders throw and every call site below is
// already wrapped in try/catch and degrades silently.
let _fs: typeof import('fs') | undefined;
function getFs(): typeof import('fs') {
  return (_fs ??= require('fs'));
}

let _os: typeof import('os') | undefined;
function getOs(): typeof import('os') {
  return (_os ??= require('os'));
}

let _path: typeof import('path') | undefined;
function getPath(): typeof import('path') {
  return (_path ??= require('path'));
}

const LOG_LEVEL_LABELS: Record<LogLevel, string> = {
  [LogLevel.Off]: 'OFF',
  [LogLevel.Debug]: 'DEBUG',
  [LogLevel.Verbose]: 'VERBOSE',
  [LogLevel.Info]: 'INFO',
  [LogLevel.Warn]: 'WARN',
  [LogLevel.Error]: 'ERROR',
};

/** Strip ANSI escape codes from a string (colors, bold, etc.). */
const ESC = String.fromCharCode(0x1b);
function stripAnsi(str: string): string {
  return str
    .split(ESC)
    .map((s) => s.replace(/\[[0-9;]*m/, ''))
    .join('');
}

/** Maximum number of log files to keep per app (npm-style count-based rotation). */
const DEFAULT_LOGS_MAX = 25;

/**
 * File-based log transport for CLI mode.
 *
 * Follows the npm/pip pattern: always captures full verbosity to file
 * regardless of the console log level, so users can inspect server
 * activity after the fact without console noise.
 *
 * **Log location:** `~/.frontmcp/logs/{appName}-{ISO-timestamp}.log`
 * (configurable via `FRONTMCP_LOG_DIR` or `FRONTMCP_HOME`). Only the user the server runs as can read the `logs`
 * folder; a folder `FRONTMCP_LOG_DIR` names keeps the access you gave it.
 *
 * **Format:** Plain text, no ANSI colors, one record per line (line breaks and other control characters in a
 * message are written as visible escapes):
 * ```
 * [2026-04-06T12:34:56.789Z] INFO [FrontMcp.MultiAppScope] Scope ready — 3 apps
 * ```
 *
 * **Rotation:** Count-based — keeps the most recent 25 log files
 * (configurable via `FRONTMCP_LOGS_MAX`; set to 0 to disable file logging).
 */
@LogTransport({
  name: 'FileLogger',
  description: 'Writes logs to a file for CLI mode diagnostics',
})
export class FileLogTransportInstance extends LogTransportInterface {
  private fd: number | undefined;
  private readonly logDir: string;
  private readonly appName: string;

  constructor() {
    super();
    // Sanitize app name to prevent path traversal (e.g., "../" in env var)
    const rawAppName = process.env['FRONTMCP_APP_NAME'] || 'frontmcp';
    const sanitized = rawAppName.replace(/[^a-zA-Z0-9._-]/g, '_');
    this.appName = sanitized.length > 0 ? sanitized : 'frontmcp';
    let logDir = '';
    try {
      logDir =
        process.env['FRONTMCP_LOG_DIR'] ||
        getPath().join(process.env['FRONTMCP_HOME'] || getPath().join(getOs().homedir(), '.frontmcp'), 'logs');
    } catch {
      // A browser or a Worker has no home directory: no file log
    }
    this.logDir = logDir;

    const logsMax = parseInt(process.env['FRONTMCP_LOGS_MAX'] || '', 10);
    if (logsMax === 0 || !logDir) {
      // File logging explicitly disabled, or no directory to log to
      this.fd = undefined;
      return;
    }

    try {
      if (process.env['FRONTMCP_LOG_DIR']) ensureDirSync(this.logDir);
      else ensureOwnerOnlyDirSync(this.logDir);

      // npm-style timestamped filename: appName-2026-04-06T12_34_56_789Z.log
      const ts = new Date().toISOString().replace(/:/g, '_');
      const filePath = getPath().join(this.logDir, `${this.appName}-${ts}.log`);
      this.fd = getFs().openSync(filePath, 'a');

      // Rotate old log files
      this.rotate(isNaN(logsMax) ? DEFAULT_LOGS_MAX : logsMax);
    } catch {
      // If we can't open the log file, degrade silently
      this.fd = undefined;
    }
  }

  /** Close the file descriptor. Call during shutdown to prevent handle leaks. */
  close(): void {
    if (this.fd !== undefined) {
      try {
        getFs().closeSync(this.fd);
      } catch {
        /* ignore */
      }
      this.fd = undefined;
    }
  }

  log(rec: LogRecord): void {
    if (this.fd === undefined) return;

    const ts = rec.timestamp.toISOString();
    const level = LOG_LEVEL_LABELS[rec.level] ?? 'INFO';
    const prefix = rec.prefix ? ` [${escapeControlCharacters(rec.prefix)}]` : '';
    const message = escapeControlCharacters(stripAnsi(String(rec.message)));
    const line = `[${ts}] ${level}${prefix} ${message}\n`;

    try {
      getFs().writeSync(this.fd, line);
    } catch {
      // Silently ignore write errors (disk full, file removed, etc.)
    }
  }

  /** Remove oldest log files when count exceeds max (npm-style rotation). */
  private rotate(maxFiles: number): void {
    try {
      const prefix = `${this.appName}-`;
      const files = getFs()
        .readdirSync(this.logDir)
        .filter((f) => f.startsWith(prefix) && f.endsWith('.log'))
        .sort(); // ISO timestamps sort chronologically

      const excess = files.length - maxFiles;
      if (excess <= 0) return;

      for (let i = 0; i < excess; i++) {
        try {
          getFs().unlinkSync(getPath().join(this.logDir, files[i]));
        } catch {
          // Ignore individual file deletion failures
        }
      }
    } catch {
      // Ignore rotation failures
    }
  }
}
