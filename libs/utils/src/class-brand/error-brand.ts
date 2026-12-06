/**
 * The brand every FrontMCP error carries, shared by every copy of every FrontMCP package in a process.
 *
 * An error made by another copy of the SDK (its ES-module and CommonJS builds loaded together, or two
 * installed versions) is not an `instanceof` this copy's classes. The answer it gets must not depend on
 * which copy made it, so the SDK recognises a FrontMCP error by this brand and its string `code`, and reads
 * what it answers (`code`, `statusCode`, `mcpErrorCode`, `outcome`, `publicData()`) from the error itself.
 */

/** The key a FrontMCP error class's prototype carries the brand under: `Symbol.for('frontmcp.error')`. */
export const FRONTMCP_ERROR_BRAND: unique symbol = Symbol.for('frontmcp.error') as never;

/** A FrontMCP error: it carries the brand and a string `code`. */
export interface FrontMcpErrorLike extends Error {
  readonly [FRONTMCP_ERROR_BRAND]: true;
  readonly code: string;
}

/** Brand an error class: every instance of it, and of its subclasses, is a FrontMCP error. */
export function brandFrontMcpError(klass: { prototype: object }): void {
  Object.defineProperty(klass.prototype, FRONTMCP_ERROR_BRAND, {
    value: true,
    enumerable: false,
    writable: false,
    configurable: false,
  });
}

/** Whether `value` is a FrontMCP error, from this copy of a package or another one. */
export function isFrontMcpError(value: unknown): value is FrontMcpErrorLike {
  if (typeof value !== 'object' || value === null) return false;
  return (
    (value as Record<symbol, unknown>)[FRONTMCP_ERROR_BRAND] === true &&
    typeof (value as { code?: unknown }).code === 'string'
  );
}

/** The key a JSON-RPC error FrontMCP built carries: `Symbol.for('frontmcp.protocol-error')`. */
export const FRAMEWORK_PROTOCOL_ERROR_MARK: unique symbol = Symbol.for('frontmcp.protocol-error') as never;

/** Mark a JSON-RPC error FrontMCP itself built, so it is answered with its own message and data. */
export function markFrameworkProtocolError<T extends Error>(error: T): T {
  Object.defineProperty(error, FRAMEWORK_PROTOCOL_ERROR_MARK, { value: true });
  return error;
}

/** Whether `value` carries the mark of a JSON-RPC error FrontMCP built, from this copy of a package or another one. */
export function isFrameworkProtocolError(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<symbol, unknown>)[FRAMEWORK_PROTOCOL_ERROR_MARK] === true
  );
}
