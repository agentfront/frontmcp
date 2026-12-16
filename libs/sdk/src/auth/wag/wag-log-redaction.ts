import { FrontMcpLogger } from '../../common/interfaces/logger.interface';

const REDACTED = '[REDACTED]';

/** Fields of a token request or response that carry a credential. */
const REDACTED_FIELDS: ReadonlySet<string> = new Set([
  'assertion',
  'access_token',
  'refresh_token',
  'id_token',
  'subject_token',
  'actor_token',
  'client_secret',
  'client_assertion',
  'code',
  'code_verifier',
]);

const MAX_DEPTH = 4;

function isTokenCharacter(code: number): boolean {
  const isDigit = code >= 48 && code <= 57;
  const isUpper = code >= 65 && code <= 90;
  const isLower = code >= 97 && code <= 122;
  return isDigit || isUpper || isLower || code === 45 || code === 46 || code === 95;
}

/** Whether a run of base64url characters and dots has the shape of a JWS or JWE compact serialization. */
function isJwtShaped(run: string): boolean {
  if (!run.startsWith('eyJ')) return false;
  const parts = run.split('.');
  return (parts.length === 3 || parts.length === 5) && parts[0].length > 3 && parts[1].length > 0;
}

/**
 * `text` with every JWT-shaped run replaced, in one pass over its characters.
 * @experimental
 */
export function redactJwtShapedText(text: string): string {
  let result = '';
  let runStart = 0;
  for (let index = 0; index < text.length; index++) {
    if (isTokenCharacter(text.charCodeAt(index))) {
      continue;
    }
    result += redactRun(text.slice(runStart, index));
    result += text[index];
    runStart = index + 1;
  }
  result += redactRun(text.slice(runStart));
  return result;
}

/** `run` itself, or the redaction marker when it has the shape of a JWT. */
function redactRun(run: string): string {
  return isJwtShaped(run) ? REDACTED : run;
}

/**
 * A log argument without credentials: credential fields and JWT-shaped strings replaced.
 * @experimental
 */
export function redactLogValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactJwtShapedText(value);
  if (value instanceof Error) return redactJwtShapedText(value.message);
  if (value === null || typeof value !== 'object' || depth >= MAX_DEPTH) return value;
  if (Array.isArray(value)) return value.map((item) => redactLogValue(item, depth + 1));
  const copy: Record<string, unknown> = {};
  for (const [name, member] of Object.entries(value)) {
    copy[name] = REDACTED_FIELDS.has(name) ? REDACTED : redactLogValue(member, depth + 1);
  }
  return copy;
}

class RedactingLogger extends FrontMcpLogger {
  constructor(private readonly inner: FrontMcpLogger) {
    super();
  }

  child(prefix: string): FrontMcpLogger {
    return new RedactingLogger(this.inner.child(prefix));
  }

  get verbose(): (...args: unknown[]) => void {
    return this.redacting(this.inner.verbose);
  }

  get debug(): (...args: unknown[]) => void {
    return this.redacting(this.inner.debug);
  }

  get info(): (...args: unknown[]) => void {
    return this.redacting(this.inner.info);
  }

  get warn(): (...args: unknown[]) => void {
    return this.redacting(this.inner.warn);
  }

  get error(): (...args: unknown[]) => void {
    return this.redacting(this.inner.error);
  }

  private redacting(log: (...args: unknown[]) => void): (...args: unknown[]) => void {
    return (...args) => log(...args.map((arg) => redactLogValue(arg)));
  }
}

/**
 * A logger that writes no credential: the token flow's redaction list and every JWT-shaped string.
 * @experimental
 */
export function redactingLogger(logger: FrontMcpLogger): FrontMcpLogger {
  return new RedactingLogger(logger);
}
